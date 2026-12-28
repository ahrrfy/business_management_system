import { randomUUID } from "node:crypto";
import { scanAfter } from "../decisions/scan";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
  commissionRunApprovalRequests,
  commissionRunLines,
  commissionRuns,
  payrollRuns,
  users,
} from "../../../drizzle/schema";
import { isDupEntry } from "@shared/errorMap.ar";
import type { Tx } from "../../db";
import { extractAffectedRows, extractInsertId } from "../../lib/insertId";
import { logAuditTx } from "../auditService";
import { resolveSelfDealingActorTx } from "../hr/selfDealingGuard";
import { idempotencyHash, payloadHashMatches } from "../idempotency";
import { requireDb, type Actor, withTx } from "../tx";
import { approveRunInTx, type ApproveResult } from "./runs";

export interface RequestCommissionRunApprovalInput {
  requestKey: string;
  runId: number;
  reason: string;
  /** null = طلب اعتماد الشركة؛ رقم = طلب اعتماد شريحة الفرع فقط. */
  scopeBranchId: number | null;
}

export interface CommissionRunDecisionInput {
  id: number;
  expectedVersion: number;
  decisionKey: string;
  reviewNote?: string | null;
}

function normalizedText(value: string, label: string, min = 3, max = 500): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length < min || normalized.length > max) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `${label} مطلوب (${min}-${max} محرف)` });
  }
  return normalized;
}

function normalizedKey(value: string, label: string): string {
  return normalizedText(value, label, 8, 120);
}

function scopeKey(runId: number, branchId: number | null): string {
  return `RUN:${runId}:${branchId == null ? "COMPANY" : `BRANCH:${branchId}`}`;
}

function assertRequestedScope(inputScope: number | null, authorizedScope: number | null): void {
  if (authorizedScope == null) return;
  if (inputScope !== authorizedScope) {
    throw new TRPCError({ code: "FORBIDDEN", message: "طلب اعتماد العمولة لا يخص فرعك" });
  }
}

function exactRequestReplay(
  row: typeof commissionRunApprovalRequests.$inferSelect,
  payloadHash: string,
  actor: Actor,
): boolean {
  return payloadHashMatches(payloadHash, row.payloadHash) && Number(row.requestedBy) === actor.userId;
}

function exactRequestIntentReplay(
  row: typeof commissionRunApprovalRequests.$inferSelect,
  input: RequestCommissionRunApprovalInput,
  reason: string,
  actor: Actor,
): boolean {
  return Number(row.runId) === input.runId
    && (row.scopeBranchId == null ? null : Number(row.scopeBranchId)) === input.scopeBranchId
    && row.reason === reason
    && Number(row.requestedBy) === actor.userId
    && idempotencyHash(row.payload) === row.payloadHash;
}

async function loadRequestByKey(tx: Tx, requestKey: string) {
  return (
    await tx.select().from(commissionRunApprovalRequests)
      .where(eq(commissionRunApprovalRequests.requestKey, requestKey))
      .limit(1)
  )[0];
}

/**
 * Locking read intentionally bypasses MySQL REPEATABLE READ's old consistent snapshot.
 * It is used only after the run row has serialized same-run commands, keeping the lock
 * order run -> request-key and making a waiter observe the winner's committed request.
 */
async function loadRequestByKeyCurrentTx(tx: Tx, requestKey: string) {
  return (
    await tx.select().from(commissionRunApprovalRequests)
      .where(eq(commissionRunApprovalRequests.requestKey, requestKey))
      .for("update")
      .limit(1)
  )[0];
}

function decisionHash(input: CommissionRunDecisionInput, decision: "APPROVE" | "REJECT", note: string | null) {
  return idempotencyHash({
    requestId: input.id,
    expectedVersion: input.expectedVersion,
    decision,
    reviewNote: note,
  });
}

function exactDecisionReplay(
  row: typeof commissionRunApprovalRequests.$inferSelect,
  input: CommissionRunDecisionInput,
  hash: string,
  actor: Actor,
  status: "APPROVED" | "REJECTED",
): boolean {
  return row.status === status
    && row.decisionKey === input.decisionKey
    && row.decisionHash === hash
    && Number(row.reviewedBy) === actor.userId;
}

async function loadScopeTotals(
  tx: Tx,
  runId: number,
  scopeBranchId: number | null,
) {
  const row = (
    await tx.select({
      employeeCount: sql<number>`COUNT(*)`,
      totalBaseSales: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.baseSales}), 0) AS CHAR)`,
      totalBaseReturns: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.baseReturns}), 0) AS CHAR)`,
      totalCommission: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.commissionAmount}), 0) AS CHAR)`,
    }).from(commissionRunLines).where(and(
      eq(commissionRunLines.runId, runId),
      scopeBranchId == null ? undefined : eq(commissionRunLines.branchId, scopeBranchId),
    ))
  )[0];
  return {
    employeeCount: Number(row?.employeeCount ?? 0),
    totalBaseSales: row?.totalBaseSales ?? "0",
    totalBaseReturns: row?.totalBaseReturns ?? "0",
    totalCommission: row?.totalCommission ?? "0",
  };
}

/** الطلب يثبت لقطة التشغيل/الفرع فقط ولا يغيّر status أو payroll أو الأسطر؛ وعند المالك النشط يُنفَّذ ذرّياً داخل معاملة واحدة. */
export async function requestCommissionRunApproval(
  input: RequestCommissionRunApprovalInput,
  actor: Actor,
  authorizedScope: number | null,
) {
  const requestKey = normalizedKey(input.requestKey, "مفتاح الطلب");
  const reason = normalizedText(input.reason, "سبب طلب الاعتماد");
  assertRequestedScope(input.scopeBranchId, authorizedScope);

  // نتحقق مسبقاً من احتمال كون الفاعل مالكاً نشطاً لاختيار بوابة المعاملة المناسبة،
  // ثم نعيد التحقق الحاسم داخل المعاملة نفسها بحيث يكون الإدراج والاعتماد ذرّياً بالكامل بلا أي صف PENDING يتيم عند الفشل.
  const [ownerHint] = await requireDb()
    .select({ isOwner: users.isOwner, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, actor.userId))
    .limit(1);
  const needsFinancialGate =
    Boolean(ownerHint?.isActive && ownerHint?.isOwner) &&
    input.scopeBranchId == null;

  return withTx(
    async (tx) => {
      const replay = await loadRequestByKey(tx, requestKey);
      if (replay) {
        if (!exactRequestIntentReplay(replay, input, reason, actor)) {
          throw new TRPCError({ code: "CONFLICT", message: "مفتاح الطلب مستخدم بحمولة مختلفة" });
        }
        return {
          ...replay,
          replayed: true as const,
          runApproval: await resolveReplayRunApprovalTx(tx, replay),
        };
      }

      const [ownerRow] = await tx
        .select({
          id: users.id,
          branchId: users.branchId,
          isOwner: users.isOwner,
          isActive: users.isActive,
        })
        .from(users)
        .where(eq(users.id, actor.userId))
        .limit(1);
      const isActiveOwner = Boolean(ownerRow?.isActive && ownerRow?.isOwner);

      if (isActiveOwner) {
        return autoApproveOwnerCommissionRequestInTx(tx, {
          input,
          requestKey,
          reason,
          actor: {
            ...actor,
            branchId: ownerRow.branchId != null ? Number(ownerRow.branchId) : actor.branchId,
            role: "admin",
            isOwner: true,
          },
        });
      }

      const run = (
        await tx.select().from(commissionRuns)
          .where(eq(commissionRuns.id, input.runId)).for("update").limit(1)
      )[0];
      if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "تشغيلة العمولات غير موجودة" });
      const replayAfterRunLock = await loadRequestByKeyCurrentTx(tx, requestKey);
      if (replayAfterRunLock) {
        if (!exactRequestIntentReplay(replayAfterRunLock, input, reason, actor)) {
          throw new TRPCError({ code: "CONFLICT", message: "مفتاح الطلب مستخدم بحمولة مختلفة" });
        }
        return {
          ...replayAfterRunLock,
          replayed: true as const,
          runApproval: null as ApproveResult | null,
        };
      }
      if (run.status !== "draft") {
        throw new TRPCError({ code: "CONFLICT", message: "التشغيلة ليست مسودة قابلة لطلب الاعتماد" });
      }
      const totals = await loadScopeTotals(tx, input.runId, input.scopeBranchId);
      if (input.scopeBranchId != null && totals.employeeCount === 0) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لا توجد أسطر عمولة في هذا الفرع ضمن التشغيلة" });
      }
      const payload = {
        runId: input.runId,
        scopeBranchId: input.scopeBranchId,
        period: run.period,
        baseRunVersion: Number(run.version),
        ...totals,
      };
      const payloadHash = idempotencyHash(payload);
      try {
        const inserted = await tx.insert(commissionRunApprovalRequests).values({
          requestKey,
          runId: input.runId,
          scopeBranchId: input.scopeBranchId,
          status: "PENDING",
          baseRunVersion: Number(run.version),
          payload,
          payloadHash,
          reason,
          requestedBy: actor.userId,
          pendingGuard: scopeKey(input.runId, input.scopeBranchId),
        });
        return {
          id: extractInsertId(inserted),
          requestKey,
          runId: input.runId,
          scopeBranchId: input.scopeBranchId,
          status: "PENDING" as const,
          baseRunVersion: Number(run.version),
          payloadHash,
          replayed: false as const,
          runApproval: null as ApproveResult | null,
        };
      } catch (error) {
        if (!isDupEntry(error)) throw error;
        const raced = await loadRequestByKeyCurrentTx(tx, requestKey);
        if (raced && exactRequestReplay(raced, payloadHash, actor)) {
          return {
            ...raced,
            replayed: true as const,
            runApproval: null as ApproveResult | null,
          };
        }
        throw new TRPCError({ code: "CONFLICT", message: "يوجد طلب اعتماد معلّق لهذا النطاق أو استُهلك المفتاح" });
      }
    },
    { gate: needsFinancialGate ? "FINANCIAL_WRITER" : "NONE" },
  );
}

class StaleCommissionRunApproval extends Error {}

async function resolveReplayRunApprovalTx(
  tx: Tx,
  replay: typeof commissionRunApprovalRequests.$inferSelect,
): Promise<ApproveResult | null> {
  if (replay.status !== "APPROVED" || replay.scopeBranchId != null) return null;
  const [runRow] = await tx
    .select({ id: commissionRuns.id, period: commissionRuns.period, status: commissionRuns.status })
    .from(commissionRuns)
    .where(eq(commissionRuns.id, replay.runId))
    .limit(1);
  if (!runRow || runRow.status !== "approved") return null;
  const [draftPayroll] = await tx
    .select({ id: payrollRuns.id })
    .from(payrollRuns)
    .where(and(eq(payrollRuns.period, runRow.period), eq(payrollRuns.status, "draft")))
    .limit(1);
  return {
    id: Number(runRow.id),
    period: runRow.period,
    status: "approved",
    requiresPayrollRegeneration: Boolean(draftPayroll),
  };
}

/**
 * اعتماد المالك المباشر ذرّياً داخل معاملة واحدة (بدل إنشاء PENDING في معاملة أولى ثم اعتماده في ثانية):
 * إذا فشل أي حارس (إقفال فترة / digitalPayoutHold / مسيّر رواتب معتمد) تتراجع المعاملة بالكامل
 * دون ترك أي صف PENDING يتيم يقفل pendingGuard.
 */
async function autoApproveOwnerCommissionRequestInTx(
  tx: Tx,
  params: {
    input: RequestCommissionRunApprovalInput;
    requestKey: string;
    reason: string;
    actor: Actor;
  },
) {
  const { input, requestKey, reason, actor } = params;
  const decisionKey = `owner-auto-${randomUUID()}`;
  const reviewedAt = new Date();

  if (input.scopeBranchId == null) {
    let insertedId = 0;
    let payloadHash = "";
    let baseRunVersion = 1;
    let replayedRow: typeof commissionRunApprovalRequests.$inferSelect | null = null;

    const runApproval = await approveRunInTx(tx, input.runId, actor, null, {
      beforeApply: async (run) => {
        const raced = await loadRequestByKeyCurrentTx(tx, requestKey);
        if (raced) {
          if (!exactRequestIntentReplay(raced, input, reason, actor)) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "تعذّر إرسال طلب اعتماد العمولات",
                why: "مفتاح التكرار (requestKey) استُخدم مسبقاً مع بيانات طلب مختلفة",
                doThis: "حدّث الصفحة وأعد إرسال طلب الاعتماد بمفتاح جديد",
              }),
            });
          }
          replayedRow = raced;
          return;
        }
        const [existingPending] = await tx
          .select({ id: commissionRunApprovalRequests.id })
          .from(commissionRunApprovalRequests)
          .where(
            and(
              eq(commissionRunApprovalRequests.runId, input.runId),
              eq(commissionRunApprovalRequests.status, "PENDING"),
              eq(commissionRunApprovalRequests.pendingGuard, scopeKey(input.runId, null)),
            ),
          )
          .for("update")
          .limit(1);
        if (existingPending) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر اعتماد تشغيلة العمولات مباشرة",
              why: `يوجد طلب اعتماد معلّق بالفعل (#${existingPending.id}) على نطاق الشركة لهذه التشغيلة`,
              doThis: "اعتمد الطلب المعلّق أو ألغه من صندوق طلبات الاعتماد ثم تابع",
            }),
          });
        }
        const totals = await loadScopeTotals(tx, input.runId, null);
        baseRunVersion = Number(run.version);
        const payload = {
          runId: input.runId,
          scopeBranchId: null,
          period: run.period,
          baseRunVersion,
          ...totals,
        };
        payloadHash = idempotencyHash(payload);
        const dHash = idempotencyHash({
          requestKey,
          expectedVersion: baseRunVersion,
          decision: "APPROVE",
          reviewNote: reason,
        });
        const inserted = await tx.insert(commissionRunApprovalRequests).values({
          requestKey,
          runId: input.runId,
          scopeBranchId: null,
          status: "APPROVED",
          baseRunVersion,
          payload,
          payloadHash,
          reason,
          requestedBy: actor.userId,
          reviewedBy: actor.userId,
          reviewedAt,
          reviewNote: reason,
          decisionKey,
          decisionHash: dHash,
          appliedAt: reviewedAt,
          pendingGuard: null,
        });
        insertedId = extractInsertId(inserted);
      },
    });

    if (replayedRow) {
      const row = replayedRow as typeof commissionRunApprovalRequests.$inferSelect;
      return {
        ...row,
        replayed: true as const,
        runApproval,
      };
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId },
      {
        action: "commissions.runApprovalAutoOwner",
        entityType: "commissionRunApprovalRequest",
        entityId: insertedId,
        newValue: {
          runId: input.runId,
          scopeBranchId: null,
          baseRunVersion,
          reason,
          decisionKey,
        },
      },
    );

    return {
      id: insertedId,
      requestKey,
      runId: input.runId,
      scopeBranchId: null,
      status: "APPROVED" as const,
      baseRunVersion,
      payloadHash,
      replayed: false as const,
      runApproval,
    };
  }

  // اعتماد شريحة فرع مباشرة بصلاحية المالك داخل نفس المعاملة
  const run = (
    await tx
      .select()
      .from(commissionRuns)
      .where(eq(commissionRuns.id, input.runId))
      .for("update")
      .limit(1)
  )[0];
  if (!run) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تشغيلة العمولات غير موجودة",
        why: `لم يُعثر على تشغيلة عمولات بالمعرّف #${input.runId}`,
        doThis: "حدّث قائمة تشغيلات العمولات واختر تشغيلة قائمة",
      }),
    });
  }
  const raced = await loadRequestByKeyCurrentTx(tx, requestKey);
  if (raced) {
    if (!exactRequestIntentReplay(raced, input, reason, actor)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر اعتماد شريحة الفرع",
          why: "مفتاح التكرار (requestKey) استُخدم مسبقاً بحمولة مختلفة",
          doThis: "حدّث الصفحة وأعد المحاولة بمفتاح طلب جديد",
        }),
      });
    }
    return { ...raced, replayed: true as const, runApproval: null as ApproveResult | null };
  }
  if (run.status !== "draft") {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "لا يمكن إرسال أو اعتماد طلب فرع على هذه التشغيلة",
        why: `التشغيلة لشهر ${run.period} ليست في حالة مسودة (الحالة الحالية: ${run.status})`,
        doThis: "حدّث الصفحة لمراجعة الحالة الحالية للتشغيلة أو أعد فتحها إذا لزم",
      }),
    });
  }
  const totals = await loadScopeTotals(tx, input.runId, input.scopeBranchId);
  if (totals.employeeCount === 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر اعتماد شريحة الفرع في تشغيلة العمولات",
        why: "لا توجد أي أسطر عمولة مسجّلة لهذا الفرع ضمن التشغيلة المختارة",
        doThis: "أعد احتساب تشغيلة الشهر أو تحقق من إسناد خطط الموظفين في الفرع",
      }),
    });
  }
  const [existingPending] = await tx
    .select({ id: commissionRunApprovalRequests.id })
    .from(commissionRunApprovalRequests)
    .where(
      and(
        eq(commissionRunApprovalRequests.runId, input.runId),
        eq(commissionRunApprovalRequests.status, "PENDING"),
        eq(commissionRunApprovalRequests.pendingGuard, scopeKey(input.runId, input.scopeBranchId)),
      ),
    )
    .for("update")
    .limit(1);
  if (existingPending) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر اعتماد شريحة الفرع مباشرة",
        why: `يوجد طلب اعتماد معلّق بالفعل (#${existingPending.id}) لهذا الفرع ضمن التشغيلة`,
        doThis: "اعتمد الطلب المعلّق أو ألغه أولاً من قائمة طلبات الاعتماد",
      }),
    });
  }
  const baseRunVersion = Number(run.version);
  const payload = {
    runId: input.runId,
    scopeBranchId: input.scopeBranchId,
    period: run.period,
    baseRunVersion,
    ...totals,
  };
  const payloadHash = idempotencyHash(payload);
  const dHash = idempotencyHash({
    requestKey,
    expectedVersion: baseRunVersion,
    decision: "APPROVE",
    reviewNote: reason,
  });
  const inserted = await tx.insert(commissionRunApprovalRequests).values({
    requestKey,
    runId: input.runId,
    scopeBranchId: input.scopeBranchId,
    status: "APPROVED",
    baseRunVersion,
    payload,
    payloadHash,
    reason,
    requestedBy: actor.userId,
    reviewedBy: actor.userId,
    reviewedAt,
    reviewNote: reason,
    decisionKey,
    decisionHash: dHash,
    appliedAt: reviewedAt,
    pendingGuard: null,
  });
  const insertedId = extractInsertId(inserted);
  return {
    id: insertedId,
    requestKey,
    runId: input.runId,
    scopeBranchId: input.scopeBranchId,
    status: "APPROVED" as const,
    baseRunVersion,
    payloadHash,
    replayed: false as const,
    runApproval: null as ApproveResult | null,
  };
}

async function persistStaleDecision(
  input: CommissionRunDecisionInput,
  actor: Actor,
  decisionKey: string,
  decisionHashValue: string,
) {
  await withTx(async (tx) => {
    const request = (
      await tx.select().from(commissionRunApprovalRequests)
        .where(eq(commissionRunApprovalRequests.id, input.id)).for("update").limit(1)
    )[0];
    if (!request || request.status !== "PENDING") return;
    const reviewedAt = new Date();
    await tx.update(commissionRunApprovalRequests).set({
      status: "STALE",
      pendingGuard: null,
      reviewedBy: actor.userId,
      reviewedAt,
      reviewNote: "تغيّرت تشغيلة العمولات بعد إنشاء الطلب",
      decisionKey,
      decisionHash: decisionHashValue,
    }).where(and(
      eq(commissionRunApprovalRequests.id, input.id),
      eq(commissionRunApprovalRequests.status, "PENDING"),
    ));
  }, { gate: "NONE" });
}

async function assertIndependentReviewerTx(
  tx: Tx,
  request: typeof commissionRunApprovalRequests.$inferSelect,
  run: typeof commissionRuns.$inferSelect,
  actor: Actor,
) {
  if (actor.isOwner) return;
  if (Number(request.requestedBy) === actor.userId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "لا يراجع منشئ طلب الاعتماد طلبه بنفسه" });
  }
  if (run.createdBy != null && Number(run.createdBy) === actor.userId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "محتسب التشغيلة لا يراجع اعتمادها" });
  }
  const lineMakers = await tx
    .select({ detail: commissionRunLines.detail })
    .from(commissionRunLines)
    .where(
      and(
        eq(commissionRunLines.runId, Number(run.id)),
        request.scopeBranchId == null
          ? undefined
          : eq(commissionRunLines.branchId, Number(request.scopeBranchId)),
      ),
    );
  const actorComputedSlice = lineMakers.some((row) => {
    const det = row.detail as { computedByUserId?: unknown } | null;
    return det?.computedByUserId != null && Number(det.computedByUserId) === actor.userId;
  });
  if (actorComputedSlice) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "محتسب التشغيلة لا يراجع اعتمادها",
        why: "حسابك شارك في احتساب اسطر هذه التشغيلة او شريحة الفرع المشمولة بالطلب",
        doThis: "اطلب من مراجع مستقل لم يشارك في الاحتساب اعتماد طلب العمولات",
      }),
    });
  }
}

export async function approveCommissionRunRequest(
  input: CommissionRunDecisionInput,
  actor: Actor,
  reviewerScope: number | null,
) {
  if (reviewerScope != null) {
    throw new TRPCError({ code: "FORBIDDEN", message: "مراجعة اعتماد العمولات تتطلب سلطة الشركة" });
  }
  const decisionKey = normalizedKey(input.decisionKey, "مفتاح القرار");
  const note = input.reviewNote?.trim() || null;
  if (note && note.length > 500) throw new TRPCError({ code: "BAD_REQUEST", message: "ملاحظة القرار أطول من 500 محرف" });
  const normalizedInput = { ...input, decisionKey };
  const hash = decisionHash(normalizedInput, "APPROVE", note);

  const previewDb = requireDb();
  const preview = (
    await previewDb.select().from(commissionRunApprovalRequests)
      .where(eq(commissionRunApprovalRequests.id, input.id)).limit(1)
  )[0];
  if (!preview) throw new TRPCError({ code: "NOT_FOUND", message: "طلب اعتماد العمولات غير موجود" });
  if (exactDecisionReplay(preview, normalizedInput, hash, actor, "APPROVED")) {
    return { request: preview, replayed: true as const, runApproval: null as ApproveResult | null };
  }
  if (preview.status !== "PENDING") {
    throw new TRPCError({ code: "CONFLICT", message: `طلب الاعتماد محسوم بالحالة ${preview.status}` });
  }

  try {
    const result = await withTx(async (tx) => {
      let lockedRequest: typeof preview | null = null;
      let runApproval: ApproveResult | null = null;
      if (preview.scopeBranchId == null) {
        runApproval = await approveRunInTx(tx, Number(preview.runId), actor, null, {
          beforeApply: async (run) => {
            const request = (
              await tx.select().from(commissionRunApprovalRequests)
                .where(eq(commissionRunApprovalRequests.id, input.id)).for("update").limit(1)
            )[0];
            if (!request) throw new TRPCError({ code: "NOT_FOUND", message: "طلب اعتماد العمولات غير موجود" });
            if (request.status !== "PENDING") {
              throw new TRPCError({ code: "CONFLICT", message: `طلب الاعتماد محسوم بالحالة ${request.status}` });
            }
            await assertIndependentReviewerTx(tx, request, run, actor);
            if (Number(request.baseRunVersion) !== input.expectedVersion) {
              throw new TRPCError({ code: "CONFLICT", message: "نسخة الطلب المتوقعة لا تطابق النسخة المحفوظة" });
            }
            if (idempotencyHash(request.payload) !== request.payloadHash) {
              throw new TRPCError({ code: "CONFLICT", message: "حمولة طلب الاعتماد لا تطابق بصمتها" });
            }
            if (Number(run.version) !== Number(request.baseRunVersion)) {
              throw new StaleCommissionRunApproval();
            }
            lockedRequest = request;
          },
        });
      } else {
        const run = (
          await tx.select().from(commissionRuns)
            .where(eq(commissionRuns.id, Number(preview.runId))).for("update").limit(1)
        )[0];
        if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "تشغيلة العمولات غير موجودة" });
        const request = (
          await tx.select().from(commissionRunApprovalRequests)
            .where(eq(commissionRunApprovalRequests.id, input.id)).for("update").limit(1)
        )[0];
        if (!request || request.status !== "PENDING") {
          throw new TRPCError({ code: "CONFLICT", message: "تغيّرت حالة طلب اعتماد الفرع أثناء المراجعة" });
        }
        await assertIndependentReviewerTx(tx, request, run, actor);
        if (Number(request.baseRunVersion) !== input.expectedVersion) {
          throw new TRPCError({ code: "CONFLICT", message: "نسخة الطلب المتوقعة لا تطابق النسخة المحفوظة" });
        }
        if (idempotencyHash(request.payload) !== request.payloadHash) {
          throw new TRPCError({ code: "CONFLICT", message: "حمولة طلب الاعتماد لا تطابق بصمتها" });
        }
        if (Number(run.version) !== Number(request.baseRunVersion) || run.status !== "draft") {
          const reviewedAt = new Date();
          await tx.update(commissionRunApprovalRequests).set({
            status: "STALE",
            pendingGuard: null,
            reviewedBy: actor.userId,
            reviewedAt,
            reviewNote: "تغيّرت تشغيلة العمولات بعد إنشاء الطلب",
            decisionKey,
            decisionHash: hash,
          }).where(eq(commissionRunApprovalRequests.id, input.id));
          return { stale: true as const };
        }
        lockedRequest = request;
      }

      if (!lockedRequest) throw new TRPCError({ code: "CONFLICT", message: "تعذر قفل طلب اعتماد العمولات" });
      const reviewedAt = new Date();
      const updated = await tx.update(commissionRunApprovalRequests).set({
        status: "APPROVED",
        pendingGuard: null,
        reviewedBy: actor.userId,
        reviewedAt,
        reviewNote: note,
        decisionKey,
        decisionHash: hash,
        appliedAt: reviewedAt,
      }).where(and(
        eq(commissionRunApprovalRequests.id, input.id),
        eq(commissionRunApprovalRequests.status, "PENDING"),
      ));
      if (extractAffectedRows(updated) !== 1) {
        throw new TRPCError({ code: "CONFLICT", message: "تغيّرت حالة طلب الاعتماد أثناء المراجعة" });
      }
      return { request: { ...lockedRequest, status: "APPROVED" as const }, replayed: false as const, runApproval };
    });
    if ("stale" in result) {
      throw new TRPCError({ code: "CONFLICT", message: "تغيّرت التشغيلة منذ إنشاء الطلب؛ افتح طلباً جديداً" });
    }
    return result;
  } catch (error) {
    if (error instanceof StaleCommissionRunApproval) {
      await persistStaleDecision(input, actor, decisionKey, hash);
      throw new TRPCError({ code: "CONFLICT", message: "تغيّرت التشغيلة منذ إنشاء الطلب؛ افتح طلباً جديداً" });
    }
    // إعادة قرار متزامنة قد ترى التشغيل معتمداً قبل أن تبلغ قفل الطلب؛ نعيد النتيجة
    // فقط إذا تطابق القرار المكتمل حرفياً، وإلا نبقي الخطأ الأصلي.
    const replayDb = requireDb();
    const replay = (
      await replayDb.select().from(commissionRunApprovalRequests)
        .where(eq(commissionRunApprovalRequests.id, input.id)).limit(1)
    )[0];
    if (replay && exactDecisionReplay(replay, normalizedInput, hash, actor, "APPROVED")) {
      return { request: replay, replayed: true as const, runApproval: null as ApproveResult | null };
    }
    throw error;
  }
}

export async function rejectCommissionRunRequest(
  input: CommissionRunDecisionInput & { reason: string },
  actor: Actor,
  reviewerScope: number | null,
) {
  if (reviewerScope != null) {
    throw new TRPCError({ code: "FORBIDDEN", message: "مراجعة اعتماد العمولات تتطلب سلطة الشركة" });
  }
  const decisionKey = normalizedKey(input.decisionKey, "مفتاح القرار");
  const note = normalizedText(input.reason, "سبب الرفض");
  const normalizedInput = { ...input, decisionKey };
  const hash = decisionHash(normalizedInput, "REJECT", note);
  const result = await withTx(async (tx) => {
    const preview = (
      await tx.select().from(commissionRunApprovalRequests)
        .where(eq(commissionRunApprovalRequests.id, input.id)).limit(1)
    )[0];
    if (!preview) throw new TRPCError({ code: "NOT_FOUND", message: "طلب اعتماد العمولات غير موجود" });
    const run = (
      await tx.select().from(commissionRuns)
        .where(eq(commissionRuns.id, Number(preview.runId))).for("update").limit(1)
    )[0];
    if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "تشغيلة العمولات غير موجودة" });
    const request = (
      await tx.select().from(commissionRunApprovalRequests)
        .where(eq(commissionRunApprovalRequests.id, input.id)).for("update").limit(1)
    )[0];
    if (!request) throw new TRPCError({ code: "NOT_FOUND", message: "طلب اعتماد العمولات غير موجود" });
    if (exactDecisionReplay(request, normalizedInput, hash, actor, "REJECTED")) {
      return { request, replayed: true as const };
    }
    if (request.status !== "PENDING") {
      throw new TRPCError({ code: "CONFLICT", message: `طلب الاعتماد محسوم بالحالة ${request.status}` });
    }
    await assertIndependentReviewerTx(tx, request, run, actor);
    if (Number(request.baseRunVersion) !== input.expectedVersion) {
      throw new TRPCError({ code: "CONFLICT", message: "نسخة الطلب المتوقعة لا تطابق النسخة المحفوظة" });
    }
    if (idempotencyHash(request.payload) !== request.payloadHash) {
      throw new TRPCError({ code: "CONFLICT", message: "حمولة طلب الاعتماد لا تطابق بصمتها" });
    }
    const reviewedAt = new Date();
    if (Number(run.version) !== Number(request.baseRunVersion) || run.status !== "draft") {
      const stale = await tx.update(commissionRunApprovalRequests).set({
        status: "STALE",
        pendingGuard: null,
        reviewedBy: actor.userId,
        reviewedAt,
        reviewNote: "تغيّرت تشغيلة العمولات بعد إنشاء الطلب",
        decisionKey,
        decisionHash: hash,
      }).where(and(
        eq(commissionRunApprovalRequests.id, input.id),
        eq(commissionRunApprovalRequests.status, "PENDING"),
      ));
      if (extractAffectedRows(stale) !== 1) {
        throw new TRPCError({ code: "CONFLICT", message: "تغيّرت حالة طلب الاعتماد أثناء الرفض" });
      }
      return { stale: true as const };
    }
    const rejected = await tx.update(commissionRunApprovalRequests).set({
      status: "REJECTED",
      pendingGuard: null,
      reviewedBy: actor.userId,
      reviewedAt,
      reviewNote: note,
      decisionKey,
      decisionHash: hash,
    }).where(and(
      eq(commissionRunApprovalRequests.id, input.id),
      eq(commissionRunApprovalRequests.status, "PENDING"),
    ));
    if (extractAffectedRows(rejected) !== 1) {
      throw new TRPCError({ code: "CONFLICT", message: "تغيّرت حالة طلب الاعتماد أثناء الرفض" });
    }
    return { request: { ...request, status: "REJECTED" as const }, replayed: false as const };
  }, { gate: "NONE" });
  if ("stale" in result) {
    throw new TRPCError({ code: "CONFLICT", message: "تغيّرت التشغيلة منذ إنشاء الطلب؛ افتح طلباً جديداً" });
  }
  return result;
}

/**
 * إلغاء طلب اعتماد عمولات معلّق بواسطة مقدّم الطلب نفسه أو مالك النظام النشط:
 * يُغلق الطلب بالحالة STALE ويفكّ pendingGuard حتى لا تتجمّد المسودة أو يتعذر حذفها أو تعديلها.
 */
export async function cancelPendingCommissionRunRequest(
  input: { id: number; reason?: string | null },
  actor: Actor,
  authorizedScope: number | null,
) {
  const cleanNote = input.reason?.trim()
    ? `أُلغي الطلب: ${input.reason.trim()}`.slice(0, 500)
    : "أُلغي طلب الاعتماد قبل المراجعة";
  return withTx(
    async (tx) => {
      const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
      const [request] = await tx
        .select()
        .from(commissionRunApprovalRequests)
        .where(eq(commissionRunApprovalRequests.id, input.id))
        .for("update")
        .limit(1);
      if (!request) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "طلب اعتماد العمولات غير موجود",
            why: `لم يُعثر على طلب اعتماد عمولات بالمعرّف #${input.id}`,
            doThis: "حدّث قائمة طلبات الاعتماد وتحقق من رقم الطلب",
          }),
        });
      }
      if (request.status !== "PENDING") {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "لا يمكن إلغاء طلب اعتماد العمولات",
            why: `الطلب #${input.id} لم يعد معلّقاً (الحالة الحالية: ${request.status})`,
            doThis: "حدّث الشاشة للاطلاع على القرار النهائي المسجّل للطلب",
          }),
        });
      }
      const isRequester = Number(request.requestedBy) === actor.userId;
      if (!verifiedActor.isOwner && !isRequester) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "غير مصرّح بإلغاء طلب الاعتماد المعلّق",
            why: "إلغاء الطلب المعلّق محصور بمقدّم الطلب نفسه أو مالك النظام النشط",
            doThis: "اطلب من مقدّم الطلب أو مالك النظام إلغاءه أو استخدم قرار الرفض من المراجع المستقل",
          }),
        });
      }
      if (
        !verifiedActor.isOwner &&
        authorizedScope != null &&
        (request.scopeBranchId == null || Number(request.scopeBranchId) !== authorizedScope)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "غير مصرّح بإلغاء طلب اعتماد خارج نطاق فرعك",
            why: "الطلب المختار يخص نطاق الشركة أو فرعاً آخر غير فرعك المسند",
            doThis: "اطلب من مالك النظام أو مدير الفرع المختص معالجة هذا الطلب",
          }),
        });
      }

      const reviewedAt = new Date();
      const decisionKey = `cancel-${request.id}-${actor.userId}-${randomUUID().slice(0, 8)}`;
      const decisionHashVal = idempotencyHash({
        action: "CANCEL",
        requestId: Number(request.id),
        cancelledBy: actor.userId,
        note: cleanNote,
      });

      const updated = await tx
        .update(commissionRunApprovalRequests)
        .set({
          status: "STALE",
          pendingGuard: null,
          reviewedBy: actor.userId,
          reviewedAt,
          reviewNote: cleanNote,
          decisionKey,
          decisionHash: decisionHashVal,
        })
        .where(
          and(
            eq(commissionRunApprovalRequests.id, input.id),
            eq(commissionRunApprovalRequests.status, "PENDING"),
          ),
        );
      if (extractAffectedRows(updated) !== 1) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إتمام إلغاء طلب الاعتماد",
            why: "تغيّرت حالة الطلب بالتزامن مع محاولة الإلغاء",
            doThis: "حدّث الشاشة وتحقق من الحالة الحالية للطلب",
          }),
        });
      }

      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: actor.branchId },
        {
          action: "commissions.runApprovalCancel",
          entityType: "commissionRunApprovalRequest",
          entityId: Number(request.id),
          oldValue: {
            runId: Number(request.runId),
            scopeBranchId: request.scopeBranchId,
            status: "PENDING",
          },
          newValue: {
            status: "STALE",
            reviewNote: cleanNote,
          },
        },
      );

      return {
        id: Number(request.id),
        runId: Number(request.runId),
        status: "STALE" as const,
      };
    },
    { gate: "NONE" },
  );
}

export async function listCommissionRunApprovalRequests(
  actor: Actor,
  readableScope: number | null,
  /** `order: "ASC"` = الأقدم أوّلاً لصندوق القرارات — القصّ (300) بالأحدث يُسقط أكثر الطلبات تأخّراً. */
  options?: { status?: "PENDING" | "APPROVED" | "REJECTED" | "STALE"; runId?: number; order?: "ASC" | "DESC"; scan?: import("../decisions/scan").ScanPosition | null },
) {
  void actor;
  const db = requireDb();
  return db.select({
    id: commissionRunApprovalRequests.id,
    requestKey: commissionRunApprovalRequests.requestKey,
    runId: commissionRunApprovalRequests.runId,
    period: commissionRuns.period,
    scopeBranchId: commissionRunApprovalRequests.scopeBranchId,
    status: commissionRunApprovalRequests.status,
    baseRunVersion: commissionRunApprovalRequests.baseRunVersion,
    reason: commissionRunApprovalRequests.reason,
    payload: commissionRunApprovalRequests.payload,
    requestedBy: commissionRunApprovalRequests.requestedBy,
    requesterName: users.name,
    reviewedBy: commissionRunApprovalRequests.reviewedBy,
    reviewedAt: commissionRunApprovalRequests.reviewedAt,
    reviewNote: commissionRunApprovalRequests.reviewNote,
    appliedAt: commissionRunApprovalRequests.appliedAt,
    createdAt: commissionRunApprovalRequests.createdAt,
  }).from(commissionRunApprovalRequests)
    .innerJoin(commissionRuns, eq(commissionRuns.id, commissionRunApprovalRequests.runId))
    .innerJoin(users, eq(users.id, commissionRunApprovalRequests.requestedBy))
    .where(and(
      options?.status ? eq(commissionRunApprovalRequests.status, options.status) : undefined,
      scanAfter(commissionRunApprovalRequests.id, options?.scan),
      options?.runId ? eq(commissionRunApprovalRequests.runId, options.runId) : undefined,
      readableScope == null
        ? undefined
        : eq(commissionRunApprovalRequests.scopeBranchId, readableScope),
    ))
    .orderBy(options?.order === "ASC" ? asc(commissionRunApprovalRequests.id) : desc(commissionRunApprovalRequests.id))
    .limit(300);
}
