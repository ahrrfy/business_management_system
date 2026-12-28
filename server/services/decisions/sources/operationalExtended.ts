/**
 * مصادرُ القرار التشغيلية الإضافية الموصولة بصندوق «مطلوب مني الآن» (MyWork):
 * - استثناء العدّ اليومي الفائت للخزينة (حسم مباشر APPROVE / REJECT)
 * - دورات الرواتب بوضع المسودة للمالك
 * - جلسات الجرد بوضع المراجعة والاعتماد
 * - طلبات ردّ خسارة البطاقات الرقمية المعلّقة (رفض مباشر + فتح الفاتورة للاعتماد)
 * - قرارات العقوبات وعقود الموظفين بوضع المسودة (اعتماد / إلغاء المسودة مباشرة)
 */
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { PENALTY_TYPE_LABELS } from "@shared/hr";
import { STOCKTAKE_SCOPE_LABEL } from "@shared/inventoryTerms";
import {
  auditLogs,
  branches,
  cashMissedDailyCountExceptions,
  digitalSaleDetails,
  employeeContracts,
  employeePenalties,
  employees,
  financialPeriods,
  invoices,
  payrollRuns,
  stocktakeAssignments,
  stocktakeSessions,
} from "../../../../drizzle/schema";
import { decideMissedDailyCountException } from "../../cash/missedDailyCountException";
import { rejectLossRefund } from "../../digitalCards/reversalService";
import {
  approveEmployeeContract,
  cancelDraftEmployeeContract,
} from "../../employeeContractService";
import {
  approveEmployeePenalty,
  cancelEmployeePenalty,
  isValidHistoricalPenaltyAttestationAudit,
} from "../../employeePenaltyService";
import { HISTORICAL_PENALTY_ATTESTATION } from "../../payroll/historicalPenaltyAttestation";
import { requireDb, withTx } from "../../tx";
import { serviceActor } from "../gate";
import { buildRow, decided, decisionKeyFor, defaultMessage, outcomeFor, statusOf } from "../rows";
import type { DecisionSource } from "../types";
import { reportScan, scanAfter, scanPosition } from "../scan";
import { branchNames, freshnessFrom, ids, scopeBranch, sodHidden, userNames } from "./common";

const CONTRACT_TYPE_LABELS: Readonly<Record<string, string>> = {
  FIXED_TERM: "محدد المدة",
  INDEFINITE: "غير محدد المدة",
  PROBATION: "فترة تجربة",
  SEASONAL: "عمل موسمي",
  FULL_TIME: "دوام كامل",
  PART_TIME: "دوام جزئي",
};

function periodsBetweenInclusive(fromYmd: string, toYmd: string): string[] {
  const startYm = fromYmd.slice(0, 7);
  const endYm = toYmd.slice(0, 7);
  if (endYm < startYm) return [];
  const out: string[] = [];
  let [y, m] = startYm.split("-").map(Number);
  const [ey, em] = endYm.split("-").map(Number);
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

// ───────────────────── ١) استثناء العدّ اليومي الفائت للنقد ─────────────────────

export const missedDailyCountSource: DecisionSource = {
  key: "cash.missedDailyCount",
  kinds: ["cash.missedDailyCount.decide"],
  gate: { type: "MODULE", moduleKey: "treasury", roles: ["manager", "accountant"] },
  supportedActions: ["APPROVE", "REJECT"],
  async list(actor, scope) {
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 200;
    const rawRows = await db
      .select()
      .from(cashMissedDailyCountExceptions)
      .where(
        and(
          eq(cashMissedDailyCountExceptions.status, "PENDING"),
          branchId == null ? undefined : eq(cashMissedDailyCountExceptions.branchId, branchId),
          scanAfter(cashMissedDailyCountExceptions.id, scanPosition(scope)),
        ),
      )
      .orderBy(asc(cashMissedDailyCountExceptions.id))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.id) })), LIMIT, { hasMore });
    if (!rows.length) return [];
    const bNames = await branchNames(db, ids(rows.map((r) => r.branchId)));
    const uNames = await userNames(db, ids(rows.map((r) => r.requestedByUserId)));
    return rows
      .filter((r) => !sodHidden({ blocked: [r.requestedByUserId], actor, trigger: "ERASE_EFFECT" }))
      .map((r) =>
        buildRow(
          {
            kind: "cash.missedDailyCount.decide",
            id: Number(r.id),
            title: `استثناء عد يومي فائت · ${r.businessDate}`,
            branchId: Number(r.branchId),
            branchName: bNames.get(Number(r.branchId)) ?? null,
            requestedBy: Number(r.requestedByUserId),
            requestedByName: uNames.get(Number(r.requestedByUserId)) ?? null,
            requestedAt: r.requestedAt,
            reason: r.reason,
            expectedVersion: Number(r.version),
            summaryItems: [
              { label: `تاريخ العمل الفائت: ${r.businessDate}` },
              { label: `تاريخ مطابقة الترحيل: ${r.carryForwardBusinessDate}` },
            ],
            trigger: "ERASE_EFFECT",
          },
          scope.now,
        ),
      );
  },
  freshness: (id) =>
    freshnessFrom(
      async () =>
        (
          await requireDb()
            .select({ status: cashMissedDailyCountExceptions.status })
            .from(cashMissedDailyCountExceptions)
            .where(eq(cashMissedDailyCountExceptions.id, id))
            .limit(1)
        )[0]?.status,
      ["PENDING"],
    ),
  async decide(input, actor) {
    const subject = `استثناء العد اليومي الفائت رقم ${input.id}`;
    const rawNote = (input.reason ?? "").trim();
    const note =
      rawNote.length >= 10
        ? rawNote
        : input.action === "REJECT"
          ? `رفض استثناء العد اليومي الفائت: ${rawNote || "قرار مراجعة"}`
          : `اعتماد استثناء العد اليومي الفائت من صندوق القرار${rawNote ? `: ${rawNote}` : ""}`;
    const res = await decideMissedDailyCountException(
      {
        exceptionId: input.id,
        expectedVersion: input.expectedVersion ?? 1,
        decision: input.action === "REJECT" ? "REJECTED" : "APPROVED",
        note: note.slice(0, 500),
        clientRequestId: decisionKeyFor(input.clientRequestId),
      },
      serviceActor(actor),
      {
        userId: actor.userId,
        branchId: actor.branchId,
        screenPath: "/my-work",
      },
    );
    const outcome = outcomeFor(input.action, statusOf(res));
    return decided(input, outcome, defaultMessage(outcome, subject));
  },
};

// ───────────────────── ٢) دورات الرواتب بانتظار اعتماد المالك ─────────────────────

export const payrollRunOpenSource: DecisionSource = {
  key: "payroll.run",
  kinds: ["payroll.run.approve"],
  gate: { type: "OWNER", moduleKey: "hr" },
  supportedActions: [],
  async list(actor, scope) {
    if (!actor.isOwner) return [];
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 100;
    const rawRows = await db
      .select()
      .from(payrollRuns)
      .where(
        and(
          eq(payrollRuns.status, "draft"),
          branchId == null ? undefined : eq(payrollRuns.branchId, branchId),
          scanAfter(payrollRuns.id, scanPosition(scope)),
        ),
      )
      .orderBy(asc(payrollRuns.id))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.id) })), LIMIT, { hasMore });
    if (!rows.length) return [];
    const bNames = await branchNames(db, ids(rows.map((r) => r.branchId)));
    return rows.map((r) =>
      buildRow(
        {
          kind: "payroll.run.approve",
          id: Number(r.id),
          title: `دورة رواتب مسودة · ${r.period}`,
          amount: r.totalNet,
          branchId: r.branchId == null ? null : Number(r.branchId),
          branchName: r.branchId == null ? "كل الفروع" : (bNames.get(Number(r.branchId)) ?? null),
          requestedBy: null,
          requestedByName: null,
          requestedAt: r.createdAt,
          allowedActions: [],
          rejectReason: "NOT_SUPPORTED",
          openActionLabel: "مراجعة واعتماد مسير الرواتب",
          summaryItems: [
            { label: `الشهر: ${r.period}` },
            { label: `عدد الموظفين: ${r.employeeCount}` },
            { label: "صافي الرواتب", unitPrice: r.totalNet },
          ],
        },
        scope.now,
      ),
    );
  },
  freshness: (id) =>
    freshnessFrom(
      async () =>
        (
          await requireDb()
            .select({ status: payrollRuns.status })
            .from(payrollRuns)
            .where(eq(payrollRuns.id, id))
            .limit(1)
        )[0]?.status,
      ["draft"],
    ),
  async decide() {
    throw new Error("OPEN_ONLY source");
  },
};

// ───────────────────── ٣) جلسات الجرد بوضع المراجعة والاعتماد ─────────────────────

export const stocktakeSessionOpenSource: DecisionSource = {
  key: "stocktake.session",
  kinds: ["stocktake.session.approve"],
  gate: { type: "MODULE", moduleKey: "inventory", roles: ["manager"] },
  supportedActions: [],
  async list(actor, scope) {
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 100;
    const rawRows = await db
      .select()
      .from(stocktakeSessions)
      .where(
        and(
          eq(stocktakeSessions.status, "REVIEW"),
          branchId == null ? undefined : eq(stocktakeSessions.branchId, branchId),
          scanAfter(stocktakeSessions.id, scanPosition(scope)),
        ),
      )
      .orderBy(asc(stocktakeSessions.id))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.id) })), LIMIT, { hasMore });
    if (!rows.length) return [];
    const bNames = await branchNames(db, ids(rows.map((r) => r.branchId)));
    const uNames = await userNames(db, ids(rows.map((r) => r.createdBy)));
    // مرآة finalize.ts:138-153: من كُلّف بالعدّ (method = USER) لا يعتمد الجلسة ما لم يكن مالكاً أو أدمن
    const isElevated = actor.isOwner === true || actor.role === "admin";
    const assignedSessionIds = isElevated
      ? new Set<number>()
      : new Set(
          (
            await db
              .select({ sessionId: stocktakeAssignments.sessionId })
              .from(stocktakeAssignments)
              .where(
                and(
                  inArray(stocktakeAssignments.sessionId, ids(rows.map((r) => r.id))),
                  eq(stocktakeAssignments.method, "USER"),
                  eq(stocktakeAssignments.userId, actor.userId),
                ),
              )
          ).map((a) => Number(a.sessionId)),
        );
    return rows
      .filter(
        (r) =>
          !assignedSessionIds.has(Number(r.id)) &&
          !sodHidden({
            blocked: [r.createdBy, r.firstSignBy],
            actor,
            adminExempt: true,
            ownerExempt: true,
            trigger: "ERASE_EFFECT",
          }),
      )
      .map((r) => {
        const scopeLabel = STOCKTAKE_SCOPE_LABEL[r.scopeType] ?? r.scopeType;
        return buildRow(
          {
            kind: "stocktake.session.approve",
            id: Number(r.id),
            title: `اعتماد جلسة جرد · ${r.code} (${r.name})`,
            subkind: scopeLabel,
            branchId: Number(r.branchId),
            branchName: bNames.get(Number(r.branchId)) ?? null,
            requestedBy: r.createdBy == null ? null : Number(r.createdBy),
            requestedByName: r.createdBy == null ? null : (uNames.get(Number(r.createdBy)) ?? null),
            requestedAt: r.submittedAt ?? r.createdAt,
            allowedActions: [],
            rejectReason: "NOT_SUPPORTED",
            openActionLabel: "فتح شاشة مراجعة الجرد والاعتماد",
            summaryItems: [
              { label: `رمز الجلسة: ${r.code}` },
              { label: `نطاق الجرد: ${scopeLabel}` },
            ],
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () =>
        (
          await requireDb()
            .select({ status: stocktakeSessions.status })
            .from(stocktakeSessions)
            .where(eq(stocktakeSessions.id, id))
            .limit(1)
        )[0]?.status,
      ["REVIEW"],
    ),
  async decide() {
    throw new Error("OPEN_ONLY source");
  },
};

// ───────────────────── ٤) طلبات ردّ خسارة البطاقات الرقمية المعلّقة ─────────────────────

export const digitalCardLossRefundOpenSource: DecisionSource = {
  key: "digitalCards.lossRefund",
  kinds: ["digitalCards.lossRefund.approve", "digitalCards.lossRefund.reject"],
  gate: { type: "MODULE", moduleKey: "digital_cards", roles: ["manager"] },
  supportedActions: ["REJECT"],
  async list(actor, scope) {
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 100;
    const rawRows = await db
      .select({
        invoiceId: digitalSaleDetails.invoiceId,
        invoiceNumber: invoices.invoiceNumber,
        branchId: invoices.branchId,
        requestedBy: sql<number | null>`MIN(${digitalSaleDetails.lossRefundRequestedBy})`,
        requestedAt: sql<Date | null>`MIN(${digitalSaleDetails.lossRefundRequestedAt})`,
        reason: sql<string | null>`MAX(${digitalSaleDetails.lossRefundReason})`,
        totalLoss: sql<string>`COALESCE(SUM(${digitalSaleDetails.sellPriceSnapshot}), 0)`,
        cardCount: sql<number>`COUNT(*)`,
      })
      .from(digitalSaleDetails)
      .innerJoin(invoices, eq(invoices.id, digitalSaleDetails.invoiceId))
      .where(
        and(
          eq(digitalSaleDetails.fulfillmentStatus, "LOSS_REFUND_PENDING"),
          branchId == null ? undefined : eq(invoices.branchId, branchId),
          scanAfter(digitalSaleDetails.invoiceId, scanPosition(scope)),
        ),
      )
      .groupBy(digitalSaleDetails.invoiceId, invoices.invoiceNumber, invoices.branchId)
      .orderBy(asc(digitalSaleDetails.invoiceId))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.invoiceId) })), LIMIT, { hasMore });
    if (!rows.length) return [];
    const invoiceIds = ids(rows.map((r) => r.invoiceId));
    const [bNames, detailRequesters] = await Promise.all([
      branchNames(db, ids(rows.map((r) => r.branchId))),
      db
        .select({
          invoiceId: digitalSaleDetails.invoiceId,
          requestedBy: digitalSaleDetails.lossRefundRequestedBy,
        })
        .from(digitalSaleDetails)
        .where(
          and(
            inArray(digitalSaleDetails.invoiceId, invoiceIds),
            eq(digitalSaleDetails.fulfillmentStatus, "LOSS_REFUND_PENDING"),
          ),
        ),
    ]);
    const requestersByInvoice = new Map<number, number[]>();
    for (const d of detailRequesters) {
      if (d.requestedBy == null) continue;
      const invId = Number(d.invoiceId);
      const list = requestersByInvoice.get(invId) ?? [];
      if (!list.includes(Number(d.requestedBy))) list.push(Number(d.requestedBy));
      requestersByInvoice.set(invId, list);
    }
    const uNames = await userNames(
      db,
      ids([
        ...rows.map((r) => r.requestedBy),
        ...detailRequesters.map((d) => d.requestedBy),
      ]),
    );
    return rows
      .filter((r) => {
        const allRequesters = requestersByInvoice.get(Number(r.invoiceId)) ?? (r.requestedBy != null ? [Number(r.requestedBy)] : []);
        return !sodHidden({ blocked: allRequesters, actor, trigger: "MONEY_OUT" });
      })
      .map((r) =>
        buildRow(
          {
            kind: "digitalCards.lossRefund.approve",
            id: Number(r.invoiceId),
            title: `رد خسارة بطاقة رقمية · فاتورة ${r.invoiceNumber}`,
            amount: r.totalLoss,
            branchId: Number(r.branchId),
            branchName: bNames.get(Number(r.branchId)) ?? null,
            requestedBy: r.requestedBy == null ? null : Number(r.requestedBy),
            requestedByName: r.requestedBy == null ? null : (uNames.get(Number(r.requestedBy)) ?? null),
            requestedAt: r.requestedAt ?? scope.now,
            reason: r.reason ?? undefined,
            allowedActions: ["REJECT"],
            rejectReason: "REQUIRED",
            reasonMinLength: 3,
            approveBlockedReason:
              "اعتماد رد الخسارة يتطلب تحديد البطاقات وقناة الرد من شاشة الفاتورة؛ يمكنك رفض الطلب مباشرة من هنا.",
            openActionLabel: "فتح الفاتورة واعتماد رد الخسارة",
            summaryItems: [
              { label: `عدد البطاقات المعلقة: ${r.cardCount}` },
              { label: "اجمالي مبلغ الرد", unitPrice: r.totalLoss },
            ],
            trigger: "MONEY_OUT",
          },
          scope.now,
        ),
      );
  },
  freshness: (invoiceId) =>
    freshnessFrom(
      async () => {
        const [pending] = await requireDb()
          .select({ id: digitalSaleDetails.id })
          .from(digitalSaleDetails)
          .where(
            and(
              eq(digitalSaleDetails.invoiceId, invoiceId),
              eq(digitalSaleDetails.fulfillmentStatus, "LOSS_REFUND_PENDING"),
            ),
          )
          .limit(1);
        return pending ? "PENDING" : "DECIDED";
      },
      ["PENDING"],
    ),
  async decide(input, actor) {
    const subject = `طلب رد خسارة البطاقة الرقمية للفاتورة رقم ${input.id}`;
    if (input.action !== "REJECT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `تعذّر اعتماد ${subject}`,
          why: "اعتماد رد الخسارة يتطلب تحديد البطاقات وقناة الرد من شاشة الفاتورة",
          doThis: `افتح الفاتورة (/invoices/${input.id}) لاعتماد رد الخسارة منها`,
        }),
      });
    }
    const res = await withTx(async (tx) => {
      const pending = await tx
        .select({ id: digitalSaleDetails.id })
        .from(digitalSaleDetails)
        .where(
          and(
            eq(digitalSaleDetails.invoiceId, input.id),
            eq(digitalSaleDetails.fulfillmentStatus, "LOSS_REFUND_PENDING"),
          ),
        )
        .orderBy(asc(digitalSaleDetails.id));
      if (!pending.length) return null;
      return rejectLossRefund(
        tx,
        {
          invoiceId: input.id,
          detailIds: pending.map((d) => Number(d.id)),
          reason: input.reason ?? null,
        },
        serviceActor(actor),
      );
    });
    if (!res) {
      return decided(input, "STALE", defaultMessage("STALE", subject));
    }
    return decided(
      input,
      "REJECTED",
      `${subject}: رُفض وأُعيدت ${res.rejected} بطاقة إلى حالتها الصادرة بلا أثر مالي.`,
    );
  },
};

// ───────────────────── ٥) عقوبات وعقود الموظفين بانتظار الاعتماد ─────────────────────

export const hrPenaltyOpenSource: DecisionSource = {
  key: "hrEnterprise.penalty",
  kinds: ["hrEnterprise.penalty.approve"],
  gate: { type: "MODULE_MAP", moduleKey: "hr", branchScoped: true },
  supportedActions: ["APPROVE", "REJECT"],
  async list(actor, scope) {
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 100;
    const rawRows = await db
      .select({
        penalty: employeePenalties,
        firstName: employees.firstName,
        lastName: employees.lastName,
        employeeUserId: employees.userId,
        employmentStatus: employees.employmentStatus,
        branchName: branches.name,
      })
      .from(employeePenalties)
      .innerJoin(employees, eq(employees.id, employeePenalties.employeeId))
      .leftJoin(branches, eq(branches.id, employeePenalties.branchId))
      .where(
        and(
          eq(employeePenalties.status, "DRAFT"),
          branchId == null ? undefined : eq(employeePenalties.branchId, branchId),
          scanAfter(employeePenalties.id, scanPosition(scope)),
        ),
      )
      .orderBy(asc(employeePenalties.id))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.penalty.id) })), LIMIT, { hasMore });
    if (!rows.length) return [];

    const employeeIds = ids(rows.map((r) => r.penalty.employeeId));
    const penaltyIds = ids(rows.map((r) => r.penalty.id));
    const affectedPeriodsSet = new Set<string>();
    for (const { penalty } of rows) {
      if (
        penalty.penaltyType === "SUSPENSION" &&
        penalty.suspensionFrom &&
        penalty.suspensionTo
      ) {
        for (const p of periodsBetweenInclusive(
          String(penalty.suspensionFrom).slice(0, 10),
          String(penalty.suspensionTo).slice(0, 10),
        )) {
          affectedPeriodsSet.add(p);
        }
      } else if (Number(penalty.deductionAmount ?? 0) > 0) {
        affectedPeriodsSet.add(String(penalty.decisionDate).slice(0, 7));
      }
    }
    const allAffectedPeriods = Array.from(affectedPeriodsSet);

    const [uNames, attestationEntries, activeLockRows, finalizedRuns] =
      await Promise.all([
        userNames(db, ids(rows.map((r) => r.penalty.createdById))),
        db
          .select({
            entityId: auditLogs.entityId,
            branchId: auditLogs.branchId,
            value: auditLogs.newValue,
            operation: auditLogs.operation,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.action, HISTORICAL_PENALTY_ATTESTATION),
              eq(auditLogs.entityType, "payrollHistoricalPenalty"),
              or(
                inArray(
                  auditLogs.entityId,
                  employeeIds.map((id) => String(id)),
                ),
                inArray(
                  sql<string>`JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.newValue}, '$.penaltyId'))`,
                  penaltyIds.map((id) => String(id)),
                ),
              ),
            ),
          ),
        db
          .select({ cutoffDate: financialPeriods.cutoffDate })
          .from(financialPeriods)
          .where(eq(financialPeriods.status, "LOCKED"))
          .orderBy(desc(financialPeriods.cutoffDate), desc(financialPeriods.id))
          .limit(1),
        allAffectedPeriods.length
          ? db
              .select({
                period: payrollRuns.period,
                status: payrollRuns.status,
              })
              .from(payrollRuns)
              .where(
                and(
                  inArray(payrollRuns.period, allAffectedPeriods),
                  inArray(payrollRuns.status, ["approved", "paid"]),
                ),
              )
          : Promise.resolve([]),
      ]);

    const attestedPenaltyIds = new Set<number>();
    for (const { penalty } of rows) {
      const hasValidAttestation = attestationEntries.some((entry) =>
        isValidHistoricalPenaltyAttestationAudit(
          entry,
          penalty,
          Number(penalty.employeeId),
        ),
      );
      if (hasValidAttestation) attestedPenaltyIds.add(Number(penalty.id));
    }

    const lockedCutoffDate = activeLockRows[0]?.cutoffDate ?? null;
    const finalizedPeriodStatus = new Map<string, string>();
    for (const run of finalizedRuns) {
      if (!finalizedPeriodStatus.has(run.period) || run.status === "paid") {
        finalizedPeriodStatus.set(run.period, run.status);
      }
    }

    return rows
      .filter(({ penalty, employeeUserId }) => {
        if (attestedPenaltyIds.has(Number(penalty.id))) return false;
        return !sodHidden({
          blocked: [penalty.createdById, employeeUserId],
          actor,
          ownerExempt: true,
          trigger: "ERASE_EFFECT",
        });
      })
      .map(({ penalty, firstName, lastName, employmentStatus, branchName }) => {
        const empName = [firstName, lastName].filter(Boolean).join(" ");
        const typeLabel =
          PENALTY_TYPE_LABELS[penalty.penaltyType] ?? penalty.penaltyType;
        const decisionYmd = String(penalty.decisionDate).slice(0, 10);
        const isTerminated = employmentStatus === "terminated";
        const isPeriodClosed =
          lockedCutoffDate != null && decisionYmd <= lockedCutoffDate;
        const periods =
          penalty.penaltyType === "SUSPENSION" &&
          penalty.suspensionFrom &&
          penalty.suspensionTo
            ? periodsBetweenInclusive(
                String(penalty.suspensionFrom).slice(0, 10),
                String(penalty.suspensionTo).slice(0, 10),
              )
            : Number(penalty.deductionAmount ?? 0) > 0
              ? [decisionYmd.slice(0, 7)]
              : [];
        const finalizedPeriod = periods.find((ym) =>
          finalizedPeriodStatus.has(ym),
        );

        const blockers: string[] = [];
        if (isTerminated) {
          blockers.push("موظف منتهي الخدمة — لا يمكن اعتماد مسودة عقوبة جديدة له");
        }
        if (isPeriodClosed) {
          blockers.push(`الفترة المالية مقفلة حتى ${lockedCutoffDate}`);
        }
        if (finalizedPeriod) {
          const stLabel =
            finalizedPeriodStatus.get(finalizedPeriod) === "paid"
              ? "مدفوع"
              : "معتمد";
          blockers.push(`مسيّر رواتب شهر ${finalizedPeriod} ${stLabel} بالفعل`);
        }
        const approveBlockedReason = blockers.length
          ? `${blockers.join(" · ")} — يمكنك إلغاء المسودة مباشرة بالرفض.`
          : null;

        const operationalContext =
          isTerminated || isPeriodClosed || finalizedPeriod
            ? {
                badgeLabel: isTerminated
                  ? "موظف منتهي الخدمة"
                  : "مسودة من فترة مغلقة / مثبّتة",
                facts: [
                  ...(isTerminated
                    ? [
                        {
                          label: "حالة التوظيف",
                          value: "موظف منتهي الخدمة",
                          badge: "موظف منتهي الخدمة",
                          tone: "danger" as const,
                        },
                      ]
                    : []),
                  ...(isPeriodClosed
                    ? [
                        {
                          label: "الفترة المحاسبية",
                          value: `مقفلة حتى ${lockedCutoffDate}`,
                          tone: "warn" as const,
                        },
                      ]
                    : []),
                  ...(finalizedPeriod
                    ? [
                        {
                          label: "مسيّر الرواتب",
                          value: `شهر ${finalizedPeriod} (${finalizedPeriodStatus.get(finalizedPeriod) === "paid" ? "مدفوع" : "معتمد"})`,
                          tone: "warn" as const,
                        },
                      ]
                    : []),
                ],
                smartNotice: {
                  tone: "warn" as const,
                  text: "اعتماد هذه المسودة متوقّف لحماية سلامة الرواتب والفترات المغلقة؛ يمكنك إلغاء المسودة مباشرة عبر زر «رفض» لتنظيف الطابور دون أي أثر مالي.",
                },
              }
            : null;

        return buildRow(
          {
            kind: "hrEnterprise.penalty.approve",
            id: Number(penalty.id),
            hrefId: Number(penalty.employeeId),
            title: `اعتماد عقوبة ادارية · ${empName}`,
            subkind: isTerminated
              ? `${typeLabel} · موظف منتهي الخدمة`
              : typeLabel,
            party: empName,
            amount: penalty.deductionAmount,
            branchId: penalty.branchId == null ? null : Number(penalty.branchId),
            branchName: branchName ?? null,
            requestedBy: Number(penalty.createdById),
            requestedByName: uNames.get(Number(penalty.createdById)) ?? null,
            requestedAt: penalty.createdAt,
            reason: penalty.reason,
            allowedActions: ["APPROVE", "REJECT"],
            rejectReason: "REQUIRED",
            reasonMinLength: 3,
            approveBlockedReason,
            openActionLabel: "فتح ملف الموظف",
            summaryItems: [
              { label: `نوع العقوبة: ${typeLabel}` },
              { label: `رقم القرار: ${penalty.decisionNumber}` },
              { label: `تاريخ القرار: ${decisionYmd}` },
              ...(isTerminated
                ? [{ label: "حالة الموظف: موظف منتهي الخدمة" }]
                : []),
              ...(Number(penalty.deductionAmount ?? 0) > 0
                ? [{ label: "مبلغ الاستقطاع", unitPrice: penalty.deductionAmount }]
                : []),
            ],
            trigger: "ERASE_EFFECT",
            operationalContext,
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () =>
        (
          await requireDb()
            .select({ status: employeePenalties.status })
            .from(employeePenalties)
            .where(eq(employeePenalties.id, id))
            .limit(1)
        )[0]?.status,
      ["DRAFT"],
    ),
  async decide(input, actor) {
    const subject = `قرار العقوبة رقم ${input.id}`;
    if (input.action === "REJECT") {
      await cancelEmployeePenalty(
        serviceActor(actor),
        input.id,
        input.reason ?? "",
      );
      return decided(
        input,
        "REJECTED",
        `${subject}: أُلغيت المسودة وسُجّل السبب.`,
      );
    }
    const [row] = await requireDb()
      .select({
        employmentStatus: employees.employmentStatus,
      })
      .from(employeePenalties)
      .innerJoin(employees, eq(employees.id, employeePenalties.employeeId))
      .where(eq(employeePenalties.id, input.id))
      .limit(1);
    if (row?.employmentStatus === "terminated") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر اعتماد ${subject}`,
          why: "الموظف منتهي الخدمة ولا يمكن اعتماد مسودة عقوبة جديدة له",
          doThis: "استخدم إجراء الرفض لإلغاء المسودة وتنظيف الطابور",
        }),
      });
    }
    await approveEmployeePenalty(serviceActor(actor), input.id);
    return decided(input, "EXECUTED", `${subject}: اعتُمد القرار الانضباطي.`);
  },
};

export const hrContractOpenSource: DecisionSource = {
  key: "hrEnterprise.contract",
  kinds: ["hrEnterprise.contract.approve"],
  gate: { type: "MODULE_MAP", moduleKey: "hr", branchScoped: true },
  supportedActions: ["APPROVE", "REJECT"],
  async list(actor, scope) {
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 100;
    const rawRows = await db
      .select({
        contract: employeeContracts,
        firstName: employees.firstName,
        lastName: employees.lastName,
        employeeUserId: employees.userId,
        branchName: branches.name,
      })
      .from(employeeContracts)
      .innerJoin(employees, eq(employees.id, employeeContracts.employeeId))
      .leftJoin(branches, eq(branches.id, employeeContracts.branchId))
      .where(
        and(
          eq(employeeContracts.status, "DRAFT"),
          isNull(employeeContracts.approvedAt),
          branchId == null ? undefined : eq(employeeContracts.branchId, branchId),
          scanAfter(employeeContracts.id, scanPosition(scope)),
        ),
      )
      .orderBy(asc(employeeContracts.id))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.contract.id) })), LIMIT, { hasMore });
    if (!rows.length) return [];
    const uNames = await userNames(db, ids(rows.map((r) => r.contract.createdById)));
    return rows
      .filter(
        ({ contract, employeeUserId }) =>
          !sodHidden({
            blocked: [contract.createdById, employeeUserId],
            actor,
            ownerExempt: true,
            trigger: "ERASE_EFFECT",
          }),
      )
      .map(({ contract, firstName, lastName, branchName }) => {
        const empName = [firstName, lastName].filter(Boolean).join(" ");
        const typeLabel =
          CONTRACT_TYPE_LABELS[contract.contractType] ?? contract.contractType;
        return buildRow(
          {
            kind: "hrEnterprise.contract.approve",
            id: Number(contract.id),
            hrefId: Number(contract.employeeId),
            title: `اعتماد عقد عمل · ${empName}`,
            subkind: typeLabel,
            party: empName,
            amount: contract.basicSalary ?? "0.00",
            branchId: contract.branchId == null ? null : Number(contract.branchId),
            branchName: branchName ?? null,
            requestedBy: Number(contract.createdById),
            requestedByName: uNames.get(Number(contract.createdById)) ?? null,
            requestedAt: contract.createdAt,
            allowedActions: ["APPROVE", "REJECT"],
            rejectReason: "REQUIRED",
            reasonMinLength: 3,
            openActionLabel: "فتح ملف الموظف",
            summaryItems: [
              { label: `نوع العقد: ${typeLabel}` },
              { label: `تاريخ المباشرة: ${contract.startDate}` },
              ...(contract.endDate
                ? [{ label: `تاريخ الانتهاء: ${contract.endDate}` }]
                : []),
              ...(contract.jobTitle
                ? [{ label: `المسمى الوظيفي: ${contract.jobTitle}` }]
                : []),
            ],
            trigger: "ERASE_EFFECT",
          },
          scope.now,
        );
      });
  },
  async freshness(id) {
    const [row] = await requireDb()
      .select({
        status: employeeContracts.status,
        approvedAt: employeeContracts.approvedAt,
      })
      .from(employeeContracts)
      .where(eq(employeeContracts.id, id))
      .limit(1);
    if (!row) return "GONE";
    return row.status === "DRAFT" && row.approvedAt == null
      ? "PENDING"
      : "DECIDED";
  },
  async decide(input, actor) {
    const subject = `مسودة عقد العمل رقم ${input.id}`;
    if (input.action === "REJECT") {
      await cancelDraftEmployeeContract(
        serviceActor(actor),
        input.id,
        input.reason ?? "",
      );
      return decided(
        input,
        "REJECTED",
        `${subject}: أُلغيت المسودة وسُجّل السبب.`,
      );
    }
    const res = await approveEmployeeContract(serviceActor(actor), input.id);
    return decided(
      input,
      "EXECUTED",
      res.status === "SCHEDULED"
        ? `${subject}: اعتُمد العقد ويبدأ سريانه عند حلول تاريخ المباشرة.`
        : `${subject}: اعتُمد وفُعّل العقد.`,
    );
  },
};

export const EXTENDED_OPERATIONAL_SOURCES: readonly DecisionSource[] = [
  missedDailyCountSource,
  payrollRunOpenSource,
  stocktakeSessionOpenSource,
  digitalCardLossRefundOpenSource,
  hrPenaltyOpenSource,
  hrContractOpenSource,
];
