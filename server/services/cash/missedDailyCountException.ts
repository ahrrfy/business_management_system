import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { assertOperationAuthorityTx, canonicalOperationAllowed, loadOperationUserTx } from "../authorization/operationAuthority";
import { and, desc, eq, gt, gte, lt, or } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  cashDailyReconciliations,
  cashMissedDailyCountExceptionEvents,
  cashMissedDailyCountExceptions,
  receipts,
  users,
} from "../../../drizzle/schema";
import {
  MISSED_DAILY_COUNT_EVIDENCE_MAX,
  MISSED_DAILY_COUNT_EVIDENCE_MIN,
  MISSED_DAILY_COUNT_REASON_MAX,
  MISSED_DAILY_COUNT_REASON_MIN,
  type MissedDailyCountExceptionStatus,
} from "../../../shared/missedDailyCountException";
import { hasCashVariance } from "../../../shared/cashDailyReconciliation";
import type { Tx } from "../../db";
import { canCrossBranches } from "../../lib/branchAuthority";
import { extractInsertId } from "../../lib/insertId";
import { logAuditTx, type AuditMetadata } from "../auditService";
import { todayUtcDate, utcDayRange } from "../businessDay";
import { assertPeriodOpen } from "../periodLockService";
import { cashEventAtSql } from "./cashEventAt";
import { buildDailyCashEvidenceTx } from "../cashDailyReconciliationService";
import { idempotencyHash, payloadHashMatches } from "../idempotency";
import { money, toDbMoney } from "../money";
import { canonicalCloseJson, closeSha256 } from "../reports/monthCloseSequence";
import { withTx, type Actor } from "../tx";
import { resolveApprovalActor } from "../approval/ownerGate";

export interface RequestMissedDailyCountExceptionInput {
  branchId: number;
  businessDate: string;
  carryForwardReconciliationId: number;
  reason: string;
  evidenceReference: string;
  clientRequestId: string;
}

export interface DecideMissedDailyCountExceptionInput {
  exceptionId: number;
  expectedVersion: number;
  decision: Extract<MissedDailyCountExceptionStatus, "APPROVED" | "REJECTED">;
  note: string;
  clientRequestId: string;
}

export interface WithdrawMissedDailyCountExceptionInput {
  exceptionId: number;
  expectedVersion: number;
  note: string;
  clientRequestId: string;
}

export interface RevokeMissedDailyCountExceptionInput {
  exceptionId: number;
  expectedVersion: number;
  note: string;
  clientRequestId: string;
}

export interface MissingDailyCashEvidence {
  branchId: number;
  businessDate: string;
  required: boolean;
  dayCashReceiptCount: number;
  shiftCount: number;
  endOfDayTreasuryCash: string;
  evidenceHash: string;
}

const requesterUser = alias(users, "missedDailyCountRequester");
const reviewerUser = alias(users, "missedDailyCountReviewer");

function assertBranchScope(actor: Actor, branchId: number): void {
  if (!canCrossBranches(actor) && Number(actor.branchId) !== Number(branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "لا يمكنك إدارة استثناء جرد لفرع آخر",
    });
  }
}

function normalizeText(
  value: string,
  label: string,
  minimum: number,
  maximum: number,
): string {
  const normalized = value.trim();
  if (normalized.length < minimum || normalized.length > maximum) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${label} مطلوب بطول من ${minimum} إلى ${maximum} محرفاً`,
    });
  }
  return normalized;
}

function exactSecond(value: Date): Date {
  return new Date(Math.floor(value.getTime() / 1_000) * 1_000);
}

function activeBusinessDateKey(branchId: number, businessDate: string): string {
  return `${branchId}:${businessDate}`;
}

function assertHistoricalDay(businessDate: string): void {
  if (businessDate >= todayUtcDate()) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "الاستثناء متاح ليوم تاريخي فائت فقط؛ جرد اليوم يُسجّل فعلياً من شاشة الإقفال",
    });
  }
}

export async function buildMissingDailyCashEvidenceTx(
  tx: Tx,
  branchId: number,
  businessDate: string,
): Promise<MissingDailyCashEvidence> {
  const { start, endExclusive } = utcDayRange(businessDate, businessDate);
  const cashEventAt = cashEventAtSql({
    executedAt: receipts.executedAt,
    approvedBy: receipts.approvedBy,
    createdBy: receipts.createdBy,
    approvedAt: receipts.approvedAt,
    createdAt: receipts.createdAt,
  });
  const dayCashReceipts = await tx
    .select({
      id: receipts.id,
      direction: receipts.direction,
      amount: receipts.amount,
      cashBucket: receipts.cashBucket,
      status: receipts.status,
      approvalStatus: receipts.approvalStatus,
      referenceNumber: receipts.referenceNumber,
    })
    .from(receipts)
    .where(
      and(
        eq(receipts.branchId, branchId),
        eq(receipts.paymentMethod, "CASH"),
        eq(receipts.approvalStatus, "APPROVED"),
        or(eq(receipts.status, "COMPLETED"), eq(receipts.status, "REVERSED")),
        gte(cashEventAt, start),
        lt(cashEventAt, endExclusive),
      ),
    )
    .orderBy(receipts.id);
  const daily = await buildDailyCashEvidenceTx(tx, branchId, businessDate);
  const required =
    dayCashReceipts.length > 0 ||
    daily.shiftCount > 0 ||
    hasCashVariance(daily.expectedTreasuryCash);
  const canonical = canonicalCloseJson({
    version: "missed-daily-count-evidence/v1",
    branchId,
    businessDate,
    dayCashReceipts: dayCashReceipts.map((row) => ({
      id: Number(row.id),
      direction: row.direction,
      amount: toDbMoney(row.amount),
      cashBucket: row.cashBucket,
      status: row.status,
      approvalStatus: row.approvalStatus,
      referenceNumber: row.referenceNumber,
    })),
    dailyEvidenceHash: daily.evidenceHash,
    shiftCount: daily.shiftCount,
    endOfDayTreasuryCash: daily.expectedTreasuryCash,
    required,
  });
  return {
    branchId,
    businessDate,
    required,
    dayCashReceiptCount: dayCashReceipts.length,
    shiftCount: daily.shiftCount,
    endOfDayTreasuryCash: daily.expectedTreasuryCash,
    evidenceHash: closeSha256(canonical),
  };
}

async function assertNoClosedHistoricalReconciliationTx(
  tx: Tx,
  branchId: number,
  businessDate: string,
): Promise<void> {
  const [existing] = await tx
    .select({
      id: cashDailyReconciliations.id,
      status: cashDailyReconciliations.status,
    })
    .from(cashDailyReconciliations)
    .where(
      and(
        eq(cashDailyReconciliations.branchId, branchId),
        eq(cashDailyReconciliations.businessDate, businessDate),
      ),
    )
    .for("update")
    .limit(1);
  if (existing?.status === "CLOSED") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "اليوم يملك مطابقة نقدية مغلقة بالفعل",
        why: `توجد شهادة مطابقة يومية مغلقة (#${existing.id}) لهذا التاريخ ولا يجوز استبدالها باستثناء جرد مفقود`,
        doThis: "راجع شهادة الإقفال اليومي لهذا التاريخ؛ لا حاجة لإنشاء استثناء ليوم مغلق",
      }),
    });
  }
}

async function loadCarryForwardByIdTx(
  tx: Tx,
  branchId: number,
  businessDate: string,
  reconciliationId: number,
  lock: boolean,
) {
  const query = tx
    .select()
    .from(cashDailyReconciliations)
    .where(
      and(
        eq(cashDailyReconciliations.id, reconciliationId),
        eq(cashDailyReconciliations.branchId, branchId),
        gt(cashDailyReconciliations.businessDate, businessDate),
        lt(cashDailyReconciliations.businessDate, todayUtcDate()),
        eq(cashDailyReconciliations.status, "CLOSED"),
      ),
    )
    .limit(1);
  const rows = lock ? await query.for("update") : await query;
  return rows[0] ?? null;
}

async function loadCurrentCarryForwardTx(
  tx: Tx,
  branchId: number,
  businessDate: string,
  lock: boolean,
) {
  const query = tx
    .select()
    .from(cashDailyReconciliations)
    .where(
      and(
        eq(cashDailyReconciliations.branchId, branchId),
        gt(cashDailyReconciliations.businessDate, businessDate),
        // جرد اليوم المغلق قابل لإعادة الفتح حتى نهاية اليوم. لا يصلح دليلاً immutable
        // لاستثناءٍ معتمد؛ نختار آخر مطابقة لاحقة أصبحت تاريخيةً وغير قابلة لإعادة الفتح.
        lt(cashDailyReconciliations.businessDate, todayUtcDate()),
        eq(cashDailyReconciliations.status, "CLOSED"),
      ),
    )
    .orderBy(
      desc(cashDailyReconciliations.businessDate),
      desc(cashDailyReconciliations.id),
    )
    .limit(1);
  const rows = lock ? await query.for("update") : await query;
  return rows[0] ?? null;
}

async function listExceptionRowsTx(
  tx: Tx,
  branchId: number,
  businessDate: string,
) {
  return tx
    .select({
      id: cashMissedDailyCountExceptions.id,
      branchId: cashMissedDailyCountExceptions.branchId,
      businessDate: cashMissedDailyCountExceptions.businessDate,
      carryForwardReconciliationId:
        cashMissedDailyCountExceptions.carryForwardReconciliationId,
      carryForwardBusinessDate:
        cashMissedDailyCountExceptions.carryForwardBusinessDate,
      carryForwardVersion: cashMissedDailyCountExceptions.carryForwardVersion,
      carryForwardEvidenceHash:
        cashMissedDailyCountExceptions.carryForwardEvidenceHash,
      missingDayEvidenceHash:
        cashMissedDailyCountExceptions.missingDayEvidenceHash,
      reason: cashMissedDailyCountExceptions.reason,
      evidenceReference: cashMissedDailyCountExceptions.evidenceReference,
      status: cashMissedDailyCountExceptions.status,
      immutableEvidenceHash:
        cashMissedDailyCountExceptions.immutableEvidenceHash,
      requestedByUserId: cashMissedDailyCountExceptions.requestedByUserId,
      requestedByName: requesterUser.name,
      requestedAt: cashMissedDailyCountExceptions.requestedAt,
      version: cashMissedDailyCountExceptions.version,
      reviewedByUserId: cashMissedDailyCountExceptions.reviewedByUserId,
      reviewedByName: reviewerUser.name,
      reviewedAt: cashMissedDailyCountExceptions.reviewedAt,
      decisionNote: cashMissedDailyCountExceptions.decisionNote,
      decisionHash: cashMissedDailyCountExceptions.decisionHash,
    })
    .from(cashMissedDailyCountExceptions)
    .leftJoin(
      requesterUser,
      eq(requesterUser.id, cashMissedDailyCountExceptions.requestedByUserId),
    )
    .leftJoin(
      reviewerUser,
      eq(reviewerUser.id, cashMissedDailyCountExceptions.reviewedByUserId),
    )
    .where(
      and(
        eq(cashMissedDailyCountExceptions.branchId, branchId),
        eq(cashMissedDailyCountExceptions.businessDate, businessDate),
      ),
    )
    .orderBy(desc(cashMissedDailyCountExceptions.id));
}

export async function getMissedDailyCountExceptionContext(
  input: { branchId: number; businessDate: string },
  actor: Actor,
) {
  assertBranchScope(actor, input.branchId);
  return withTx(
    async (tx) => {
      const currentUser = await loadOperationUserTx(tx, actor.userId);
      const legacyAllowed = ["admin", "manager", "accountant"].includes(actor.role ?? "");
      const [existingReconciliation] = await tx
        .select({
          id: cashDailyReconciliations.id,
          status: cashDailyReconciliations.status,
          version: cashDailyReconciliations.version,
        })
        .from(cashDailyReconciliations)
        .where(
          and(
            eq(cashDailyReconciliations.branchId, input.branchId),
            eq(cashDailyReconciliations.businessDate, input.businessDate),
          ),
        )
        .limit(1);
      const evidence = await buildMissingDailyCashEvidenceTx(
        tx,
        input.branchId,
        input.businessDate,
      );
      const carryForward = await loadCurrentCarryForwardTx(
        tx,
        input.branchId,
        input.businessDate,
        false,
      );
      const requests = await listExceptionRowsTx(
        tx,
        input.branchId,
        input.businessDate,
      );
      const active = requests.find(
        (row) => row.status === "PENDING" || row.status === "APPROVED",
      );
      const approvedCarry =
        active?.status === "APPROVED"
          ? (
              await tx
                .select({ id: cashDailyReconciliations.id })
                .from(cashDailyReconciliations)
                .where(
                  and(
                    eq(
                      cashDailyReconciliations.id,
                      Number(active.carryForwardReconciliationId),
                    ),
                    eq(cashDailyReconciliations.branchId, input.branchId),
                    eq(
                      cashDailyReconciliations.businessDate,
                      active.carryForwardBusinessDate,
                    ),
                    eq(cashDailyReconciliations.status, "CLOSED"),
                    eq(
                      cashDailyReconciliations.version,
                      Number(active.carryForwardVersion),
                    ),
                    eq(
                      cashDailyReconciliations.evidenceHash,
                      active.carryForwardEvidenceHash,
                    ),
                  ),
                )
                .limit(1)
            )[0]
          : null;
      const approvedExemptionValid =
        active?.status === "APPROVED"
          ? approvedCarry != null &&
            active.missingDayEvidenceHash === evidence.evidenceHash
          : null;
      const historical = input.businessDate < todayUtcDate();
      const hasClosedReconciliation = existingReconciliation?.status === "CLOSED";
      const hasBlockingActiveRequest =
        active?.status === "PENDING" ||
        (active?.status === "APPROVED" && approvedExemptionValid === true);
      return {
        evidence,
        carryForward,
        requests,
        existingUnclosedReconciliation:
          existingReconciliation && existingReconciliation.status !== "CLOSED"
            ? {
                id: Number(existingReconciliation.id),
                status: existingReconciliation.status,
                version: Number(existingReconciliation.version),
              }
            : null,
        approvedExemptionValid,
        actions: {
          canRequest:
            historical &&
            !hasClosedReconciliation &&
            evidence.required &&
            carryForward != null &&
            !hasBlockingActiveRequest &&
            (canonicalOperationAllowed(currentUser, "treasury.missedDailyCount.request") ?? legacyAllowed),
          canDecide:
            active?.status === "PENDING" &&
            (actor.isOwner === true ||
              Number(active.requestedByUserId) !== actor.userId) &&
            (canonicalOperationAllowed(currentUser, "treasury.missedDailyCount.decide") ?? legacyAllowed),
          canWithdraw:
            active?.status === "PENDING" &&
            (Number(active.requestedByUserId) === actor.userId ||
              actor.isOwner === true) &&
            (canonicalOperationAllowed(currentUser, "treasury.missedDailyCount.withdraw") ?? legacyAllowed),
        },
      };
    },
    { gate: "NONE" },
  );
}

export async function requestMissedDailyCountException(
  input: RequestMissedDailyCountExceptionInput,
  actor: Actor,
  auditCtx: AuditMetadata,
) {
  assertBranchScope(actor, input.branchId);
  assertHistoricalDay(input.businessDate);
  const reason = normalizeText(
    input.reason,
    "سبب فقدان الجرد",
    MISSED_DAILY_COUNT_REASON_MIN,
    MISSED_DAILY_COUNT_REASON_MAX,
  );
  const evidenceReference = normalizeText(
    input.evidenceReference,
    "مرجع الدليل",
    MISSED_DAILY_COUNT_EVIDENCE_MIN,
    MISSED_DAILY_COUNT_EVIDENCE_MAX,
  );
  const requestHash = idempotencyHash({
    operation: "MISSED_DAILY_COUNT_REQUEST",
    actorUserId: actor.userId,
    branchId: input.branchId,
    businessDate: input.businessDate,
    carryForwardReconciliationId: input.carryForwardReconciliationId,
    reason,
    evidenceReference,
  });

  return withTx(async (tx) => {
    await assertOperationAuthorityTx(tx, actor, "treasury.missedDailyCount.request", ["admin", "manager", "accountant"].includes(actor.role ?? ""));
    const [replay] = await tx
      .select()
      .from(cashMissedDailyCountExceptions)
      .where(
        eq(
          cashMissedDailyCountExceptions.requestClientRequestId,
          input.clientRequestId,
        ),
      )
      .limit(1);
    if (replay) {
      if (!payloadHashMatches(requestHash, replay.requestHash)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "مفتاح الطلب مستعمل لاستثناء جرد مختلف",
        });
      }
      return { ...replay, idempotent: true };
    }

    await assertNoClosedHistoricalReconciliationTx(
      tx,
      input.branchId,
      input.businessDate,
    );
    const missingEvidence = await buildMissingDailyCashEvidenceTx(
      tx,
      input.branchId,
      input.businessDate,
    );
    if (!missingEvidence.required) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يلزم إنشاء استثناء جرد لهذا اليوم",
          why: "اليوم لا يملك نشاطاً نقدياً ولا رصيد خزينة مرحّلاً يتطلب استثناءً",
          doThis: "راجع تاريخ اليوم المحدد؛ الأيام الخالية من النشاط والرصيد لا تحجب إقفال الشهر",
        }),
      });
    }
    const activeKey = activeBusinessDateKey(input.branchId, input.businessDate);
    const [existingActive] = await tx
      .select()
      .from(cashMissedDailyCountExceptions)
      .where(eq(cashMissedDailyCountExceptions.activeBusinessDateKey, activeKey))
      .for("update")
      .limit(1);
    if (existingActive) {
      if (existingActive.status === "PENDING") {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "يوجد طلب استثناء جرد معلّق بالفعل لهذا اليوم",
            why: `الطلب #${existingActive.id} ما زال بانتظار المراجعة على التاريخ ${input.businessDate}`,
            doThis: "انتظر اعتماد الطلب الحالي أو اسحبه/ارفضه قبل إنشاء طلب جديد",
          }),
        });
      }
      if (existingActive.status === "APPROVED") {
        const existingCarry = await loadCarryForwardByIdTx(
          tx,
          input.branchId,
          input.businessDate,
          Number(existingActive.carryForwardReconciliationId),
          false,
        );
        const stillValid =
          existingCarry != null &&
          existingCarry.businessDate === existingActive.carryForwardBusinessDate &&
          Number(existingCarry.version) ===
            Number(existingActive.carryForwardVersion) &&
          existingCarry.evidenceHash ===
            existingActive.carryForwardEvidenceHash &&
          existingActive.missingDayEvidenceHash === missingEvidence.evidenceHash;
        if (stillValid) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "يوجد استثناء معتمد وصالح بالفعل لهذا اليوم",
              why: `الاستثناء #${existingActive.id} ما زال مطابقاً لبصمة اليوم ومطابقة الترحيل المغلقة`,
              doThis: "لا حاجة لإنشاء استثناء إضافي؛ الاستثناء الحالي يرفع حاجز إقفال الشهر",
            }),
          });
        }
        // تحرير مفتاح النشاط للاستثناء المبطل فقط (مع حفظ حالته وقراره لأثر التدقيق غير القابل للمحو)
        // حتى يُسمح بإنشاء استثناء بديل بدليل ترحيل حالي مغلق.
        await tx
          .update(cashMissedDailyCountExceptions)
          .set({ activeBusinessDateKey: null })
          .where(eq(cashMissedDailyCountExceptions.id, Number(existingActive.id)));
        await logAuditTx(tx, auditCtx, {
          action: "treasury.missedDailyCount.supersedeInvalidated",
          entityType: "cashMissedDailyCountException",
          entityId: Number(existingActive.id),
          branchId: input.branchId,
          oldValue: {
            id: Number(existingActive.id),
            activeBusinessDateKey: activeKey,
            carryForwardReconciliationId: Number(
              existingActive.carryForwardReconciliationId,
            ),
          },
          newValue: {
            supersededByClientRequestId: input.clientRequestId,
            activeBusinessDateKey: null,
            zeroFinancialEffect: true,
          },
        });
      }
    }
    const carryForward = await loadCurrentCarryForwardTx(
      tx,
      input.branchId,
      input.businessDate,
      true,
    );
    if (
      !carryForward ||
      Number(carryForward.id) !== input.carryForwardReconciliationId
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تغيّرت أحدث مطابقة مرحّلة مغلقة؛ حدّث الشاشة ثم أعد الطلب",
      });
    }
    const requestedAt = exactSecond(new Date());
    const immutablePayload = {
      version: "missed-daily-count-request/v1",
      branchId: input.branchId,
      businessDate: input.businessDate,
      carryForwardReconciliationId: Number(carryForward.id),
      carryForwardBusinessDate: carryForward.businessDate,
      carryForwardVersion: Number(carryForward.version),
      carryForwardEvidenceHash: carryForward.evidenceHash,
      missingDayEvidenceHash: missingEvidence.evidenceHash,
      missingDayEvidence: missingEvidence,
      reason,
      evidenceReference,
      requestClientRequestId: input.clientRequestId,
      requestHash,
      requestedByUserId: actor.userId,
      requestedAt: requestedAt.toISOString(),
    };
    const payloadCanonical = canonicalCloseJson(immutablePayload);
    const immutableEvidenceHash = closeSha256(payloadCanonical);
    const inserted = await tx.insert(cashMissedDailyCountExceptions).values({
      branchId: input.branchId,
      businessDate: input.businessDate,
      carryForwardReconciliationId: Number(carryForward.id),
      carryForwardBusinessDate: carryForward.businessDate,
      carryForwardVersion: Number(carryForward.version),
      carryForwardEvidenceHash: carryForward.evidenceHash,
      missingDayEvidenceHash: missingEvidence.evidenceHash,
      reason,
      evidenceReference,
      status: "PENDING",
      activeBusinessDateKey: activeBusinessDateKey(
        input.branchId,
        input.businessDate,
      ),
      requestClientRequestId: input.clientRequestId,
      requestHash,
      immutableEvidenceHash,
      requestedByUserId: actor.userId,
      requestedAt,
      version: 1,
    });
    const id = extractInsertId(inserted);
    await tx.insert(cashMissedDailyCountExceptionEvents).values({
      exceptionId: id,
      version: 1,
      eventType: "PROPOSED",
      clientRequestId: input.clientRequestId,
      requestHash,
      actorUserId: actor.userId,
      payloadCanonical,
      payloadHash: immutableEvidenceHash,
      createdAt: requestedAt,
    });
    await logAuditTx(tx, auditCtx, {
      action: "treasury.missedDailyCount.request",
      entityType: "cashMissedDailyCountException",
      entityId: id,
      branchId: input.branchId,
      newValue: {
        id,
        ...immutablePayload,
        immutableEvidenceHash,
        zeroFinancialEffect: true,
      },
    });
    const resolvedActor = await resolveApprovalActor(tx, actor);
    if (resolvedActor.isOwner) {
      const ownerAutoRequestId = `owner-auto:${closeSha256(input.clientRequestId).slice(0, 48)}`;
      return decideMissedDailyCountExceptionInTx(
        tx,
        {
          exceptionId: id,
          expectedVersion: 1,
          decision: "APPROVED",
          note: "اعتماد تلقائي لأن منفذ العملية هو المالك",
          clientRequestId: ownerAutoRequestId,
        },
        resolvedActor,
        auditCtx,
      );
    }
    return {
      id,
      ...immutablePayload,
      status: "PENDING" as const,
      immutableEvidenceHash,
      version: 1,
      idempotent: false,
    };
  });
}

async function decideMissedDailyCountExceptionInTx(
  tx: Tx,
  input: DecideMissedDailyCountExceptionInput,
  actor: Actor,
  auditCtx: AuditMetadata,
) {
  const note = normalizeText(input.note, "ملاحظة القرار", 10, 500);
  const requestHash = idempotencyHash({
    operation: "MISSED_DAILY_COUNT_DECISION",
    actorUserId: actor.userId,
    exceptionId: input.exceptionId,
    expectedVersion: input.expectedVersion,
    decision: input.decision,
    note,
  });
  await assertOperationAuthorityTx(tx, actor, "treasury.missedDailyCount.decide", ["admin", "manager", "accountant"].includes(actor.role ?? ""));
  const [candidate] = await tx
    .select({ branchId: cashMissedDailyCountExceptions.branchId })
    .from(cashMissedDailyCountExceptions)
    .where(eq(cashMissedDailyCountExceptions.id, input.exceptionId))
    .limit(1);
  if (!candidate) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "طلب الاستثناء غير موجود",
    });
  }
  assertBranchScope(actor, Number(candidate.branchId));
  const [replayEvent] = await tx
    .select()
    .from(cashMissedDailyCountExceptionEvents)
    .where(
      eq(
        cashMissedDailyCountExceptionEvents.clientRequestId,
        input.clientRequestId,
      ),
    )
    .limit(1);
  if (replayEvent) {
    if (
      !payloadHashMatches(requestHash, replayEvent.requestHash) ||
      replayEvent.eventType !== input.decision
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "مفتاح القرار مستعمل لقرار مختلف",
      });
    }
    const [replay] = await tx
      .select()
      .from(cashMissedDailyCountExceptions)
      .where(eq(cashMissedDailyCountExceptions.id, input.exceptionId))
      .limit(1);
    return { ...replay, idempotent: true };
  }

  const [row] = await tx
    .select()
    .from(cashMissedDailyCountExceptions)
    .where(eq(cashMissedDailyCountExceptions.id, input.exceptionId))
    .for("update")
    .limit(1);
  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "طلب الاستثناء غير موجود",
    });
  }
  const resolvedActor =
    Number(row.requestedByUserId) === actor.userId
      ? await resolveApprovalActor(tx, actor)
      : { ...actor, isOwner: actor.isOwner === true };
  if (!resolvedActor.isOwner && Number(row.requestedByUserId) === actor.userId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "طالب الاستثناء لا يمكنه اعتماد طلبه أو رفضه، بلا استثناء للدور",
    });
  }
  if (row.status !== "PENDING") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "طلب الاستثناء محسوم مسبقاً",
    });
  }
  if (Number(row.version) !== input.expectedVersion) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "تغيّر طلب الاستثناء؛ حدّث الشاشة ثم أعد القرار",
    });
  }

  if (input.decision === "APPROVED") {
    assertHistoricalDay(row.businessDate);
    await assertNoClosedHistoricalReconciliationTx(
      tx,
      Number(row.branchId),
      row.businessDate,
    );
    const currentEvidence = await buildMissingDailyCashEvidenceTx(
      tx,
      Number(row.branchId),
      row.businessDate,
    );
    if (
      !currentEvidence.required ||
      currentEvidence.evidenceHash !== row.missingDayEvidenceHash
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر دليل اليوم المفقود منذ تقديم الطلب",
          why: "بصمة الحركات النقدية لليوم المفقود لم تعد تطابق البصمة المختومة عند إنشاء الطلب",
          doThis: "ارفض أو اسحب الطلب الحالي ثم أنشئ طلباً جديداً من اللقطة الحالية",
        }),
      });
    }
    const currentCarry = await loadCarryForwardByIdTx(
      tx,
      Number(row.branchId),
      row.businessDate,
      Number(row.carryForwardReconciliationId),
      true,
    );
    if (
      !currentCarry ||
      Number(currentCarry.id) !== Number(row.carryForwardReconciliationId) ||
      currentCarry.status !== "CLOSED" ||
      currentCarry.businessDate !== row.carryForwardBusinessDate ||
      Number(currentCarry.version) !== Number(row.carryForwardVersion) ||
      currentCarry.evidenceHash !== row.carryForwardEvidenceHash
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "مطابقة الترحيل المرجعية لم تعد مغلقة أو تغيّر إصدارها",
          why: `المطابقة #${row.carryForwardReconciliationId} أُعيد فتحها أو تغيّرت بصمتها بعد تقديم الطلب`,
          doThis: "ارفض أو اسحب الطلب الحالي ثم أنشئ طلباً جديداً مرتبطاً بمطابقة مغلقة حديثة",
        }),
      });
    }
  }

  const reviewedAt = exactSecond(new Date());
  const decisionPayload = {
    version: "missed-daily-count-decision/v1",
    exceptionId: Number(row.id),
    exceptionImmutableEvidenceHash: row.immutableEvidenceHash,
    branchId: Number(row.branchId),
    businessDate: row.businessDate,
    carryForwardReconciliationId: Number(row.carryForwardReconciliationId),
    carryForwardVersion: Number(row.carryForwardVersion),
    carryForwardEvidenceHash: row.carryForwardEvidenceHash,
    missingDayEvidenceHash: row.missingDayEvidenceHash,
    decision: input.decision,
    note,
    decisionClientRequestId: input.clientRequestId,
    requestHash,
    reviewedByUserId: resolvedActor.userId,
    reviewedAt: reviewedAt.toISOString(),
    zeroFinancialEffect: true,
  };
  const payloadCanonical = canonicalCloseJson(decisionPayload);
  const decisionHash = closeSha256(payloadCanonical);
  await tx
    .update(cashMissedDailyCountExceptions)
    .set({
      status: input.decision,
      activeBusinessDateKey:
        input.decision === "APPROVED"
          ? activeBusinessDateKey(Number(row.branchId), row.businessDate)
          : null,
      version: 2,
      decisionClientRequestId: input.clientRequestId,
      decisionHash,
      reviewedByUserId: resolvedActor.userId,
      reviewedAt,
      decisionNote: note,
    })
    .where(
      and(
        eq(cashMissedDailyCountExceptions.id, input.exceptionId),
        eq(cashMissedDailyCountExceptions.version, input.expectedVersion),
        eq(cashMissedDailyCountExceptions.status, "PENDING"),
      ),
    );
  await tx.insert(cashMissedDailyCountExceptionEvents).values({
    exceptionId: input.exceptionId,
    version: 2,
    eventType: input.decision,
    clientRequestId: input.clientRequestId,
    requestHash,
    actorUserId: resolvedActor.userId,
    payloadCanonical,
    payloadHash: decisionHash,
    createdAt: reviewedAt,
  });
  await logAuditTx(tx, auditCtx, {
    action:
      input.decision === "APPROVED"
        ? "treasury.missedDailyCount.approve"
        : "treasury.missedDailyCount.reject",
    entityType: "cashMissedDailyCountException",
    entityId: input.exceptionId,
    branchId: Number(row.branchId),
    oldValue: row,
    newValue: { ...decisionPayload, decisionHash },
  });
  return {
    ...row,
    status: input.decision,
    version: 2,
    reviewedByUserId: resolvedActor.userId,
    reviewedAt,
    decisionNote: note,
    decisionHash,
    idempotent: false,
  };
}

export async function decideMissedDailyCountException(
  input: DecideMissedDailyCountExceptionInput,
  actor: Actor,
  auditCtx: AuditMetadata,
) {
  return withTx((tx) => decideMissedDailyCountExceptionInTx(tx, input, actor, auditCtx));
}

export async function revokeMissedDailyCountException(
  input: RevokeMissedDailyCountExceptionInput,
  actor: Actor,
  auditCtx: AuditMetadata,
) {
  const note = normalizeText(input.note, "سبب إلغاء الاعتماد", 5, 480);
  const storedNote = `[إلغاء اعتماد] ${note}`.slice(0, 500);
  const requestHash = idempotencyHash({
    operation: "MISSED_DAILY_COUNT_REVOKE",
    actorUserId: actor.userId,
    exceptionId: input.exceptionId,
    expectedVersion: input.expectedVersion,
    note,
  });

  return withTx(async (tx) => {
    await assertOperationAuthorityTx(
      tx,
      actor,
      "treasury.missedDailyCount.decide",
      ["admin", "manager", "accountant"].includes(actor.role ?? ""),
    );
    const resolvedActor = await resolveApprovalActor(tx, actor);
    if (!resolvedActor.isOwner && resolvedActor.role !== "admin") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "إلغاء اعتماد استثناء الجرد محصور بالمالك أو المدير العام",
          why: "الاستثناء معتمد بالفعل وإلغاؤه يعيد تفعيل حاجز الجرد اليومي لهذا التاريخ.",
          doThis: "اطلب من مالك النظام أو المدير العام تنفيذ إلغاء الاعتماد.",
        }),
      });
    }

    const [replayEvent] = await tx
      .select()
      .from(cashMissedDailyCountExceptionEvents)
      .where(
        eq(
          cashMissedDailyCountExceptionEvents.clientRequestId,
          input.clientRequestId,
        ),
      )
      .limit(1);
    if (replayEvent) {
      if (!payloadHashMatches(requestHash, replayEvent.requestHash)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "مفتاح إلغاء الاعتماد مستعمل لعملية مختلفة",
            why: "تعارض مفتاح عدم التكرار مع حدث سابق على استثناءات الجرد.",
            doThis: "حدّث الشاشة لتوليد مفتاح جديد ثم أعد المحاولة.",
          }),
        });
      }
      const [replay] = await tx
        .select()
        .from(cashMissedDailyCountExceptions)
        .where(eq(cashMissedDailyCountExceptions.id, input.exceptionId))
        .limit(1);
      return { ...replay, idempotent: true };
    }

    const [row] = await tx
      .select()
      .from(cashMissedDailyCountExceptions)
      .where(eq(cashMissedDailyCountExceptions.id, input.exceptionId))
      .for("update")
      .limit(1);
    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "طلب الاستثناء غير موجود",
          why: `لم يُعثر على استثناء الجرد #${input.exceptionId}.`,
          doThis: "حدّث الشاشة وتحقق من رقم الاستثناء.",
        }),
      });
    }
    assertBranchScope(resolvedActor, Number(row.branchId));
    if (row.status !== "APPROVED") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إلغاء اعتماد استثناء غير معتمد",
          why: `حالة الاستثناء #${row.id} الحالية هي (${row.status}) وليست معتمدة.`,
          doThis: "استخدم إجراء السحب أو الرفض للطلبات المعلّقة فقط.",
        }),
      });
    }
    if (Number(row.version) !== input.expectedVersion) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر إصدار الاستثناء أثناء إلغاء الاعتماد",
          why: "حدث تحديث متزامن على الاستثناء قبل تنفيذ الإلغاء.",
          doThis: "حدّث الشاشة وتحقق من آخر إصدار قبل المحاولة مجدداً.",
        }),
      });
    }

    await assertPeriodOpen(tx, new Date(`${row.businessDate}T12:00:00.000Z`));

    const revokedAt = exactSecond(new Date());
    const nextVersion = Number(row.version) + 1;
    const revokePayload = {
      version: "missed-daily-count-revoke/v1",
      exceptionId: Number(row.id),
      exceptionImmutableEvidenceHash: row.immutableEvidenceHash,
      branchId: Number(row.branchId),
      businessDate: row.businessDate,
      decision: "REJECTED" as const,
      revokedApproval: true,
      note: storedNote,
      decisionClientRequestId: input.clientRequestId,
      requestHash,
      reviewedByUserId: resolvedActor.userId,
      reviewedAt: revokedAt.toISOString(),
      zeroFinancialEffect: true,
    };
    const payloadCanonical = canonicalCloseJson(revokePayload);
    const decisionHash = closeSha256(payloadCanonical);

    await tx
      .update(cashMissedDailyCountExceptions)
      .set({
        status: "REJECTED",
        activeBusinessDateKey: null,
        version: nextVersion,
        decisionClientRequestId: input.clientRequestId,
        decisionHash,
        reviewedByUserId: resolvedActor.userId,
        reviewedAt: revokedAt,
        decisionNote: storedNote,
      })
      .where(
        and(
          eq(cashMissedDailyCountExceptions.id, input.exceptionId),
          eq(cashMissedDailyCountExceptions.version, input.expectedVersion),
          eq(cashMissedDailyCountExceptions.status, "APPROVED"),
        ),
      );
    await tx.insert(cashMissedDailyCountExceptionEvents).values({
      exceptionId: input.exceptionId,
      version: nextVersion,
      eventType: "REJECTED",
      clientRequestId: input.clientRequestId,
      requestHash,
      actorUserId: resolvedActor.userId,
      payloadCanonical,
      payloadHash: decisionHash,
      createdAt: revokedAt,
    });
    await logAuditTx(tx, auditCtx, {
      action: "treasury.missedDailyCount.revoke",
      entityType: "cashMissedDailyCountException",
      entityId: input.exceptionId,
      branchId: Number(row.branchId),
      oldValue: row,
      newValue: { ...revokePayload, decisionHash },
    });
    return {
      ...row,
      status: "REJECTED" as const,
      activeBusinessDateKey: null,
      version: nextVersion,
      reviewedByUserId: resolvedActor.userId,
      reviewedAt: revokedAt,
      decisionNote: storedNote,
      decisionHash,
      idempotent: false,
    };
  });
}

export async function withdrawMissedDailyCountException(
  input: WithdrawMissedDailyCountExceptionInput,
  actor: Actor,
  auditCtx: AuditMetadata,
) {
  const note = normalizeText(input.note, "سبب سحب الطلب", 5, 480);
  const storedNote = `[سحب من المُنشئ] ${note}`.slice(0, 500);
  const requestHash = idempotencyHash({
    operation: "MISSED_DAILY_COUNT_WITHDRAW",
    actorUserId: actor.userId,
    exceptionId: input.exceptionId,
    expectedVersion: input.expectedVersion,
    note,
  });

  return withTx(async (tx) => {
    await assertOperationAuthorityTx(
      tx,
      actor,
      "treasury.missedDailyCount.withdraw",
      ["admin", "manager", "accountant"].includes(actor.role ?? ""),
    );
    const [candidate] = await tx
      .select({ branchId: cashMissedDailyCountExceptions.branchId })
      .from(cashMissedDailyCountExceptions)
      .where(eq(cashMissedDailyCountExceptions.id, input.exceptionId))
      .limit(1);
    if (!candidate) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "طلب الاستثناء غير موجود",
          why: `لم يُعثر على طلب استثناء الجرد #${input.exceptionId}`,
          doThis: "حدّث الشاشة وتحقق من رقم الطلب قبل إعادة المحاولة",
        }),
      });
    }
    assertBranchScope(actor, Number(candidate.branchId));

    const [replayEvent] = await tx
      .select()
      .from(cashMissedDailyCountExceptionEvents)
      .where(
        eq(
          cashMissedDailyCountExceptionEvents.clientRequestId,
          input.clientRequestId,
        ),
      )
      .limit(1);
    if (replayEvent) {
      if (
        !payloadHashMatches(requestHash, replayEvent.requestHash) ||
        replayEvent.eventType !== "REJECTED"
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "مفتاح سحب الطلب مستعمل لعملية مختلفة",
            why: "تعارض مفتاح عدم التكرار مع حدث سابق على استثناءات الجرد",
            doThis: "حدّث الشاشة لتوليد مفتاح جديد ثم أعد المحاولة",
          }),
        });
      }
      const [replay] = await tx
        .select()
        .from(cashMissedDailyCountExceptions)
        .where(eq(cashMissedDailyCountExceptions.id, input.exceptionId))
        .limit(1);
      return { ...replay, idempotent: true };
    }

    const resolvedActor = await resolveApprovalActor(tx, actor);
    const [row] = await tx
      .select()
      .from(cashMissedDailyCountExceptions)
      .where(eq(cashMissedDailyCountExceptions.id, input.exceptionId))
      .for("update")
      .limit(1);
    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "طلب الاستثناء غير موجود",
          why: `لم يُعثر على طلب استثناء الجرد #${input.exceptionId}`,
          doThis: "حدّث الشاشة وتحقق من قائمة الطلبات",
        }),
      });
    }
    if (
      Number(row.requestedByUserId) !== actor.userId &&
      !resolvedActor.isOwner
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا يمكنك سحب طلب استثناء أنشأه مستخدم آخر",
          why: "سحب الطلب المعلّق محصور بصاحب الطلب الأصلي أو بمالك النظام النشط",
          doThis: "استخدم إجراء رفض الطلب من المراجعة أو اطلب من صاحب الطلب سحبه",
        }),
      });
    }
    if (row.status !== "PENDING") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن سحب طلب استثناء محسوم مسبقاً",
          why: "الطلب لم يعد في حالة بانتظار المراجعة",
          doThis: "حدّث الشاشة لمراجعة الحالة النهائية للطلب",
        }),
      });
    }
    if (Number(row.version) !== input.expectedVersion) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر إصدار طلب الاستثناء أثناء السحب",
          why: "حدث تعديل متزامن على الطلب قبل إتمام السحب",
          doThis: "حدّث الشاشة ثم أعد محاولة السحب إذا ظل الطلب معلّقاً",
        }),
      });
    }

    const withdrawnAt = exactSecond(new Date());
    const withdrawPayload = {
      version: "missed-daily-count-withdraw/v1",
      exceptionId: Number(row.id),
      exceptionImmutableEvidenceHash: row.immutableEvidenceHash,
      branchId: Number(row.branchId),
      businessDate: row.businessDate,
      carryForwardReconciliationId: Number(row.carryForwardReconciliationId),
      carryForwardVersion: Number(row.carryForwardVersion),
      carryForwardEvidenceHash: row.carryForwardEvidenceHash,
      missingDayEvidenceHash: row.missingDayEvidenceHash,
      decision: "REJECTED" as const,
      withdrawnByRequester: true,
      note: storedNote,
      decisionClientRequestId: input.clientRequestId,
      requestHash,
      reviewedByUserId: actor.userId,
      reviewedAt: withdrawnAt.toISOString(),
      zeroFinancialEffect: true,
    };
    const payloadCanonical = canonicalCloseJson(withdrawPayload);
    const decisionHash = closeSha256(payloadCanonical);

    await tx
      .update(cashMissedDailyCountExceptions)
      .set({
        status: "REJECTED",
        activeBusinessDateKey: null,
        version: 2,
        decisionClientRequestId: input.clientRequestId,
        decisionHash,
        reviewedByUserId: actor.userId,
        reviewedAt: withdrawnAt,
        decisionNote: storedNote,
      })
      .where(
        and(
          eq(cashMissedDailyCountExceptions.id, input.exceptionId),
          eq(cashMissedDailyCountExceptions.version, input.expectedVersion),
          eq(cashMissedDailyCountExceptions.status, "PENDING"),
        ),
      );
    await tx.insert(cashMissedDailyCountExceptionEvents).values({
      exceptionId: input.exceptionId,
      version: 2,
      eventType: "REJECTED",
      clientRequestId: input.clientRequestId,
      requestHash,
      actorUserId: actor.userId,
      payloadCanonical,
      payloadHash: decisionHash,
      createdAt: withdrawnAt,
    });
    await logAuditTx(tx, auditCtx, {
      action: "treasury.missedDailyCount.withdraw",
      entityType: "cashMissedDailyCountException",
      entityId: input.exceptionId,
      branchId: Number(row.branchId),
      oldValue: row,
      newValue: { ...withdrawPayload, decisionHash },
    });
    return {
      ...row,
      status: "REJECTED" as const,
      version: 2,
      reviewedByUserId: actor.userId,
      reviewedAt: withdrawnAt,
      decisionNote: storedNote,
      decisionHash,
      idempotent: false,
    };
  });
}
