import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import Decimal from "decimal.js";
import {
  employeeAdvances,
  employees,
  employeeSpotBonuses,
  payrollAccountingEvents,
  payrollItems,
  payrollObligations,
  payrollPenaltyAllocations,
  payrollRuns,
  receipts,
  shifts,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { resolveApprovalActor } from "../approval/ownerGate";
import { logAuditTx, noteIdempotentAuditReplay } from "../auditService";
import { baghdadToday } from "../businessDay";
import { lockMaterializedCashReceiptSourceForWrite } from "../cash/cashAvailability";
import { lockBranchMonthCloseGate } from "../reports/monthCloseGate";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { money, round2, toDbMoney } from "../money";
import { assertPeriodOpen } from "../periodLockService";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  type AccountRole,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import { type Actor, withTx } from "../tx";
import {
  payrollAccrualPosting,
  postPayrollAccountingEvent,
  type InterbranchAdvanceSplit,
} from "./accounting";
import { payrollBreakdown, recomputeRunTotals } from "./helpers";
import {
  buildPayrollItemSnapshotHash,
  readItemInterbranchAccrualEventsTx,
  refreshPayrollRunApprovalSnapshotTx,
  reverseAdvanceSettlementsTx,
  reverseItemInterbranchAccrualEventsTx,
  verifyApprovalSnapshotIfPresentTx,
} from "./obligations";
import {
  assertRunPenaltyAllocationsTx,
  assertZeroNetEvidenceIfPaymentExistsTx,
  refreshPenaltyStatesTx,
} from "./penaltyAllocations";
import { restorePayrollItemLeaveEncashmentsTx } from "../hr/leaveEncashmentCancel";
import {
  assertPayrollActiveOwnerChecker,
  returnSalaryPaymentTx,
} from "./settlement";

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9._:-]+$/;
const PAYROLL_ITEM_REVERSE_OP = "payroll.item.reverse";

export type PaidPayrollItemReversalMode =
  | "CASH_RETURNED"
  | "CONVERT_TO_RECEIVABLE";

export interface ReversePayrollItemInput {
  runId: number;
  itemId: number;
  mode: PaidPayrollItemReversalMode;
  reason: string;
  returnedAt?: string;
  cashBucket?: "TREASURY" | "DRAWER";
  shiftId?: number | null;
  referenceNumber?: string | null;
  clientRequestId: string;
}

export interface ReversePayrollItemResult {
  runId: number;
  itemId: number;
  employeeId: number;
  period: string;
  mode: PaidPayrollItemReversalMode | "UNPAID_ACCRUAL_REVERSAL";
  accrualReversalEventId: number | null;
  salaryReturnEventId: number | null;
  returnReceiptId: number | null;
  receivableAdvanceId: number | null;
  preservedCommissionItemId?: number | null;
  restoredSpotBonusIds?: number[];
  reversedAmount: string;
  runStatusAfter: "draft" | "approved" | "paid" | "cancelled";
  replayed: boolean;
}

export interface CashSourceLockSpec {
  branchId: number;
  cashBucket: "TREASURY" | "DRAWER";
  shiftId: number | null;
}

function validateReason(raw: string): string {
  const reason = raw.trim();
  if (reason.length < 5 || reason.length > 255) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب عكس بند الراتب غير صالح",
        why: "يجب إدخال سبب واضح يتراوح طوله بين 5 و255 حرفاً",
        doThis: "أدخل سبباً توثيقياً واضحاً للمعالجة ثم أعد المحاولة",
      }),
    });
  }
  return reason;
}

function validateClientRequestId(raw: string): string {
  const key = raw.trim();
  if (
    key.length < 8 ||
    key.length > 80 ||
    !CLIENT_REQUEST_ID_RE.test(key)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرف طلب العملية غير صالح",
        why: "يجب أن يكون معرف الطلب بين 8 و80 حرفاً بأحرف وأرقام ورموز قياسية فقط",
        doThis: "أعد إرسال الطلب من الواجهة بمعرف طلب جديد",
      }),
    });
  }
  return key;
}

function validateActualYmd(
  value: string | null | undefined,
  label: string,
): string {
  const ymd = value?.trim() || baghdadToday();
  const parsed = Date.parse(`${ymd}T00:00:00Z`);
  if (
    !YMD_RE.test(ymd) ||
    Number.isNaN(parsed) ||
    new Date(parsed).toISOString().slice(0, 10) !== ymd
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: `${label} غير صالح`,
        why: "صيغة التاريخ المطلوبة هي YYYY-MM-DD",
        doThis: "أدخل تاريخاً صحيحاً وأعد المحاولة",
      }),
    });
  }
  if (ymd > baghdadToday()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: `${label} لا يجوز أن يكون مستقبلياً`,
        why: "الحركات المالية والرقابية تُقيد بتاريخ اليوم أو بتاريخ سابق فقط",
        doThis: "اختر تاريخ اليوم أو تاريخاً سابقاً وأعد المحاولة",
      }),
    });
  }
  return ymd;
}

export async function resolveCashReturnLockSpecTx(
  tx: Tx,
  input: {
    branchId: number;
    originalPaymentMethod: string | null;
    originalAmount: string | number | null;
    originalCashBucket: string | null;
    originalShiftId: number | null;
    requestedCashBucket?: "TREASURY" | "DRAWER";
    requestedShiftId?: number | null;
  },
): Promise<CashSourceLockSpec | null> {
  if (
    input.originalPaymentMethod !== "CASH" ||
    !money(input.originalAmount ?? 0).gt(0)
  ) {
    return null;
  }
  const branchId = Number(input.branchId);
  const desiredBucket =
    input.requestedCashBucket ??
    (input.originalCashBucket === "DRAWER" ? "DRAWER" : "TREASURY");
  if (desiredBucket === "DRAWER") {
    const candidateShiftId =
      input.requestedShiftId ?? input.originalShiftId ?? null;
    if (candidateShiftId == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر إعادة الراتب إلى درج الوردية",
          why: "معرف الوردية غير محدد لاستقبال النقد المرتجع في الدرج",
          doThis: "اختر وردية مفتوحة للفرع أو استلم النقد في الخزينة الرئيسية",
        }),
      });
    }
    const [shiftRow] = await tx
      .select({
        id: shifts.id,
        status: shifts.status,
        branchId: shifts.branchId,
      })
      .from(shifts)
      .where(eq(shifts.id, Number(candidateShiftId)))
      .limit(1);
    if (input.requestedCashBucket === "DRAWER" || shiftRow?.status === "OPEN") {
      return {
        branchId,
        cashBucket: "DRAWER",
        shiftId: Number(candidateShiftId),
      };
    }
  }
  return {
    branchId,
    cashBucket: "TREASURY",
    shiftId: null,
  };
}

function buildReceivableReversalPosting(
  breakdown: ReturnType<typeof payrollBreakdown>,
  interbranch?: InterbranchAdvanceSplit,
) {
  const localAdvance = interbranch
    ? round2(interbranch.localAdvance)
    : breakdown.advance;
  const crossBranchTotal = interbranch
    ? round2(interbranch.crossBranchTotal)
    : money(0);
  const debits: Partial<Record<AccountRole, Decimal>> = {
    EMPLOYEE_ADVANCES: round2(breakdown.net.plus(localAdvance)),
    ...(crossBranchTotal.gt(0)
      ? { INTERBRANCH_CLEARING: crossBranchTotal }
      : {}),
  };
  if (breakdown.incomeTax.gt(0)) {
    debits.PAYROLL_TAX_PAYABLE = breakdown.incomeTax;
  }
  const totalSs = round2(
    breakdown.socialSecurityEmployee.plus(breakdown.socialSecurityEmployer),
  );
  if (totalSs.gt(0)) {
    debits.SOCIAL_SECURITY_PAYABLE = totalSs;
  }
  if (breakdown.eosProvision.gt(0)) {
    debits.EOS_PROVISION = breakdown.eosProvision;
  }

  const credits: Partial<Record<AccountRole, Decimal>> = {
    SALARIES: breakdown.earnedWage,
  };
  if (breakdown.socialSecurityEmployer.gt(0)) {
    credits.SOCIAL_SECURITY_EXPENSE = breakdown.socialSecurityEmployer;
  }
  if (breakdown.eosProvision.gt(0)) {
    credits.EOS_EXPENSE = breakdown.eosProvision;
  }

  const source: PostingSourceComponents = {
    roleDebits: Object.fromEntries(
      Object.entries(debits)
        .filter(([, value]) => money(value).gt(0))
        .map(([role, value]) => [role, toDbMoney(value)]),
    ),
    roleCredits: Object.fromEntries(
      Object.entries(credits)
        .filter(([, value]) => money(value).gt(0))
        .map(([role, value]) => [role, toDbMoney(value)]),
    ),
  };

  const lines = Object.entries(source.roleDebits ?? {})
    .filter(([, amount]) => money(amount).gt(0))
    .map(([role, amount]) => debitLine(role as AccountRole, amount))
    .concat(
      Object.entries(source.roleCredits ?? {})
        .filter(([, amount]) => money(amount).gt(0))
        .map(([role, amount]) => creditLine(role as AccountRole, amount)),
    );

  return {
    intent: createPostingIntent(
      "ADJUST_PAYROLL_ACCRUAL_REVERSAL",
      "ADJUST",
      lines,
      source,
    ),
    source,
    amount: breakdown.expenseTotal.neg(),
  };
}

async function recomputeRunStatusAfterItemReversalTx(
  tx: Tx,
  run: typeof payrollRuns.$inferSelect,
  actorUserId: number,
  reason: string,
): Promise<"draft" | "approved" | "paid" | "cancelled"> {
  const salaryObligations = await tx
    .select({
      status: payrollObligations.status,
      remainingAmount: payrollObligations.remainingAmount,
    })
    .from(payrollObligations)
    .where(
      and(
        eq(payrollObligations.runId, Number(run.id)),
        eq(payrollObligations.revisionNo, Number(run.revisionNo)),
        eq(payrollObligations.kind, "SALARY_NET"),
      ),
    )
    .for("update");

  const hasOpen = salaryObligations.some(
    (o) => o.status === "OPEN" || o.status === "PARTIAL",
  );
  const hasSettled = salaryObligations.some((o) => o.status === "SETTLED");

  let nextStatus: "approved" | "paid" | "cancelled";
  if (hasOpen) {
    nextStatus = "approved";
  } else if (hasSettled) {
    nextStatus = "paid";
  } else {
    const accruals = await tx
      .select({
        id: payrollAccountingEvents.id,
        sourceKey: payrollAccountingEvents.sourceKey,
      })
      .from(payrollAccountingEvents)
      .where(
        and(
          eq(payrollAccountingEvents.runId, Number(run.id)),
          eq(payrollAccountingEvents.revisionNo, Number(run.revisionNo)),
          eq(payrollAccountingEvents.eventKind, "ACCRUAL"),
        ),
      );
    const reversals = await tx
      .select({ reversalOfId: payrollAccountingEvents.reversalOfId })
      .from(payrollAccountingEvents)
      .where(
        and(
          eq(payrollAccountingEvents.runId, Number(run.id)),
          eq(payrollAccountingEvents.revisionNo, Number(run.revisionNo)),
          eq(payrollAccountingEvents.eventKind, "ACCRUAL_REVERSAL"),
        ),
      );
    const reversedIds = new Set(reversals.map((r) => Number(r.reversalOfId)));
    const hasRemainingAccrual = accruals.some(
      (a) => !reversedIds.has(Number(a.id)),
    );
    nextStatus = hasRemainingAccrual
      ? salaryObligations.length === 0 && run.status === "paid"
        ? "paid"
        : "approved"
      : "cancelled";
  }

  if (nextStatus === "approved") {
    await tx
      .update(payrollRuns)
      .set({ status: "approved", paidAt: null, paidBy: null })
      .where(eq(payrollRuns.id, Number(run.id)));
  } else if (nextStatus === "cancelled") {
    await tx
      .update(payrollRuns)
      .set({
        status: "cancelled",
        paidAt: null,
        paidBy: null,
        cancelledAt: new Date(),
        cancelledBy: actorUserId,
        cancelReason: reason,
      })
      .where(eq(payrollRuns.id, Number(run.id)));
  } else if (run.status !== "paid") {
    await tx
      .update(payrollRuns)
      .set({ status: "paid" })
      .where(eq(payrollRuns.id, Number(run.id)));
  }

  return nextStatus;
}

export async function reversePayrollItemTx(
  tx: Tx,
  input: ReversePayrollItemInput,
  actor: Actor,
  options?: {
    skipIdempotency?: boolean;
    prelockedCashSource?: CashSourceLockSpec | null;
    prelockedRun?: typeof payrollRuns.$inferSelect;
    prelockedEmployee?: typeof employees.$inferSelect;
    prelockedActorVerified?: boolean;
  },
): Promise<ReversePayrollItemResult> {
  const reason = validateReason(input.reason);
  validateActualYmd(input.returnedAt, "تاريخ المعالجة");

  if (!options?.prelockedActorVerified) {
    await assertPayrollActiveOwnerChecker(
      tx,
      actor,
      [],
      "معالجة بند مسيّر رواتب",
    );
  }

  let run = options?.prelockedRun;
  if (!run) {
    const [lockedRun] = await tx
      .select()
      .from(payrollRuns)
      .where(eq(payrollRuns.id, input.runId))
      .for("update")
      .limit(1);
    run = lockedRun;
  }
  if (!run) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "مسيّر الرواتب غير موجود",
        why: `لم يتم العثور على المسيّر #${input.runId}`,
        doThis: "حدّث الصفحة وتحقق من رقم المسيّر",
      }),
    });
  }
  if (run.status !== "approved" && run.status !== "paid") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن معالجة بند مسيّر غير معتمد أو ملغى",
        why: `حالة المسيّر الحالية هي (${run.status}) ولا تدعم العكس الفردي`,
        doThis: "استخدم حذف/تعديل المسودة للمسيّرات غير المعتمدة",
      }),
    });
  }
  if (!run.accrualDate) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تاريخ استحقاق المسيّر مفقود",
        why: "لا يمكن إنشاء قيد عكس الاستحقاق دون تاريخ استحقاق معتمد",
        doThis: "راجع اعتماد المسيّر مع المحاسب قبل إعادة المحاولة",
      }),
    });
  }

  const accrualOccurredAt = new Date(`${run.accrualDate}T12:00:00.000Z`);
  await assertPeriodOpen(tx, accrualOccurredAt);

  // Verify immutable snapshot hashes BEFORE modifying any events/obligations.
  await verifyApprovalSnapshotIfPresentTx(tx, run);

  const [item] = await tx
    .select()
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.id, input.itemId),
        eq(payrollItems.runId, Number(run.id)),
      ),
    )
    .limit(1);
  if (!item) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "بند الراتب غير موجود في المسيّر",
        why: `البند #${input.itemId} غير تابع للمسيّر #${input.runId}`,
        doThis: "تحقق من رقم البند والمسيّر وأعد المحاولة",
      }),
    });
  }

  const revisionNo = Number(run.revisionNo);
  if (Number(item.revisionNo) !== revisionNo) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تغيّرت نسخة مراجعة بند الراتب",
        why: "لا يطابق رقم مراجعة البند المراجعة النشطة للمسيّر",
        doThis: "حدّث الشاشة وأعد المحاولة",
      }),
    });
  }

  let emp = options?.prelockedEmployee;
  if (!emp) {
    const [lockedEmp] = await tx
      .select()
      .from(employees)
      .where(eq(employees.id, Number(item.employeeId)))
      .for("update")
      .limit(1);
    emp = lockedEmp;
  }
  if (!emp) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "سجل الموظف غير موجود",
        why: `الموظف #${item.employeeId} غير موجود في النظام`,
        doThis: "تحقق من سجل الموظف قبل إعادة المحاولة",
      }),
    });
  }

  const accrualReversalSourceKey = `PAYROLL:ACCRUAL-REV:${Number(run.id)}:${revisionNo}:${Number(item.id)}`;
  const [existingAccrualReversal] = await tx
    .select({ id: payrollAccountingEvents.id })
    .from(payrollAccountingEvents)
    .where(eq(payrollAccountingEvents.sourceKey, accrualReversalSourceKey))
    .limit(1);
  if (existingAccrualReversal) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تم عكس بند الراتب مسبقاً",
        why: "يوجد قيد عكس استحقاق فعّال مسجّل مسبقاً لهذا البند في هذه المراجعة",
        doThis: "حدّث الشاشة لمراجعة الحالة النهائية للبند",
      }),
    });
  }

  const itemObligations = await tx
    .select()
    .from(payrollObligations)
    .where(
      and(
        eq(payrollObligations.runId, Number(run.id)),
        eq(payrollObligations.revisionNo, revisionNo),
        eq(payrollObligations.itemId, Number(item.id)),
      ),
    )
    .orderBy(asc(payrollObligations.id))
    .for("update");

  await assertRunPenaltyAllocationsTx(tx, Number(run.id));
  await assertZeroNetEvidenceIfPaymentExistsTx(tx, run);

  const salaryObligation =
    itemObligations.find((o) => o.kind === "SALARY_NET") ?? null;
  if (salaryObligation?.status === "REVERSED") {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "التزام صافي راتب هذا البند معكوس مسبقاً",
        why: "حالة التزام صافي الراتب هي REVERSED بالفعل",
        doThis: "حدّث الشاشة للتحقق من سجل التسويات",
      }),
    });
  }

  const statutoryTouched = itemObligations.find(
    (o) =>
      o.kind !== "SALARY_NET" &&
      o.status !== "REVERSED" &&
      !money(o.remainingAmount).eq(money(o.originalAmount)),
  );
  if (statutoryTouched) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر عكس بند الراتب",
        why: "تم تحويل أو تسوية التزام الضريبة أو الضمان الاجتماعي أو مخصص نهاية الخدمة الخاص بهذا البند",
        doThis: "أعد تسوية التحويل القانوني أولاً عبر مسار استرداد التحويلات ثم أعد المحاولة",
      }),
    });
  }

  let activePaymentEvent: typeof payrollAccountingEvents.$inferSelect | null =
    null;
  if (salaryObligation) {
    const paymentEvents = await tx
      .select()
      .from(payrollAccountingEvents)
      .where(
        and(
          eq(payrollAccountingEvents.runId, Number(run.id)),
          eq(payrollAccountingEvents.revisionNo, revisionNo),
          eq(payrollAccountingEvents.obligationId, Number(salaryObligation.id)),
          eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT"),
        ),
      )
      .orderBy(asc(payrollAccountingEvents.id))
      .for("update");
    if (paymentEvents.length > 0) {
      const returnEvents = await tx
        .select({ reversalOfId: payrollAccountingEvents.reversalOfId })
        .from(payrollAccountingEvents)
        .where(
          and(
            eq(payrollAccountingEvents.runId, Number(run.id)),
            eq(payrollAccountingEvents.revisionNo, revisionNo),
            eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT_RETURN"),
          ),
        )
        .for("update");
      const returnedPaymentIds = new Set(
        returnEvents.map((r) => Number(r.reversalOfId)),
      );
      const unreturned = paymentEvents.filter(
        (e) => !returnedPaymentIds.has(Number(e.id)),
      );
      if (unreturned.length > 1) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تضارب في أحداث صرف راتب البند",
            why: "وُجد أكثر من حدث صرف غير معكوس لنفس الالتزام",
            doThis: "راجع سجل دفعات الراتب مع المحاسب قبل المتابعة",
          }),
        });
      }
      activePaymentEvent = unreturned[0] ?? null;
    }
  }

  if (
    salaryObligation &&
    (salaryObligation.status === "SETTLED" ||
      salaryObligation.status === "PARTIAL") &&
    !activePaymentEvent
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر عكس بند الراتب",
        why: "حالة التزام صافي الراتب مسددة لكن حدث الصرف الفعّال مفقود",
        doThis: "راجع تسويات البند مع المحاسب قبل إعادة المحاولة",
      }),
    });
  }

  const breakdown = payrollBreakdown(item);
  const branchId = Number(item.branchIdSnapshot ?? emp.branchId);
  if (!Number.isInteger(branchId) || branchId <= 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر تحديد فرع بند الراتب",
        why: `لا توجد لقطة فرع صالحة للبند #${item.id}`,
        doThis: "تحقق من فرع الموظف قبل إعادة المحاولة",
      }),
    });
  }

  let originalAccrualEvent: typeof payrollAccountingEvents.$inferSelect | null =
    null;
  if (breakdown.expenseTotal.gt(0)) {
    const [accrualEv] = await tx
      .select()
      .from(payrollAccountingEvents)
      .where(
        eq(
          payrollAccountingEvents.sourceKey,
          `PAYROLL:ACCRUAL:${Number(run.id)}:${revisionNo}:${Number(item.id)}`,
        ),
      )
      .limit(1);
    if (!accrualEv) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "حدث استحقاق البند مفقود",
          why: `لا يوجد قيد استحقاق أصلي للبند #${item.id} في المراجعة #${revisionNo}`,
          doThis: "راجع قيود الاستحقاق مع المحاسب قبل المتابعة",
        }),
      });
    }
    originalAccrualEvent = accrualEv;
  }

  const ibInfo = await readItemInterbranchAccrualEventsTx(
    tx,
    Number(run.id),
    revisionNo,
    Number(item.id),
    breakdown.advance,
  );

  let effectiveMode: PaidPayrollItemReversalMode | "UNPAID_ACCRUAL_REVERSAL";
  let salaryReturnEventId: number | null = null;
  let returnReceiptId: number | null = null;
  let receivableAdvanceId: number | null = null;
  let accrualReversalEventId: number | null = null;

  if (!activePaymentEvent) {
    // Unpaid approved item (or zero-net item)
    effectiveMode = "UNPAID_ACCRUAL_REVERSAL";
    if (breakdown.expenseTotal.gt(0) && originalAccrualEvent) {
      const posting = payrollAccrualPosting(breakdown, true, ibInfo.split);
      const revEvent = await postPayrollAccountingEvent(tx, {
        runId: Number(run.id),
        branchId,
        revisionNo,
        eventKind: "ACCRUAL_REVERSAL",
        reversalOfId: Number(originalAccrualEvent.id),
        sourceKey: accrualReversalSourceKey,
        sourceHashPayload: {
          kind: "ACCRUAL_REVERSAL",
          originalEventHash: originalAccrualEvent.sourceHash,
          itemSnapshotHash: item.snapshotHash,
        },
        occurredAt: accrualOccurredAt,
        actorUserId: actor.userId,
        entryType: "ADJUST",
        amount: posting.amount,
        postingIntent: posting.intent,
        postingSourceComponents: posting.source,
        notes: `عكس استحقاق بند راتب غير مدفوع — مسيّر ${run.period} — موظف #${item.employeeId} — ${reason}`,
      });
      accrualReversalEventId = revEvent.eventId;
      await reverseItemInterbranchAccrualEventsTx(tx, {
        runId: Number(run.id),
        revisionNo,
        itemId: Number(item.id),
        employeeId: Number(item.employeeId),
        period: run.period,
        itemSnapshotHash: item.snapshotHash,
        occurredAt: accrualOccurredAt,
        actorUserId: actor.userId,
        ibEvents: ibInfo.ibEvents,
        modeNote: "عكس بند غير مدفوع",
      });
    }

    await reverseAdvanceSettlementsTx(tx, {
      runId: Number(run.id),
      revisionNo,
      employeeId: Number(item.employeeId),
      actorUserId: actor.userId,
      occurredAt: new Date(),
    });

    if (itemObligations.length > 0) {
      await tx
        .update(payrollObligations)
        .set({ remainingAmount: "0.00", status: "REVERSED" })
        .where(
          and(
            eq(payrollObligations.runId, Number(run.id)),
            eq(payrollObligations.revisionNo, revisionNo),
            eq(payrollObligations.itemId, Number(item.id)),
            inArray(payrollObligations.status, ["OPEN", "PARTIAL", "SETTLED"]),
          ),
        );
    }
  } else if (input.mode === "CASH_RETURNED") {
    effectiveMode = "CASH_RETURNED";
    const returnRes = await returnSalaryPaymentTx(
      tx,
      {
        accountingEventId: Number(activePaymentEvent.id),
        reason,
        returnedAt: input.returnedAt,
        cashBucket: input.cashBucket,
        shiftId: input.shiftId,
        referenceNumber: input.referenceNumber,
      },
      actor,
      {
        prelockedCash: options?.prelockedCashSource ?? null,
        skipRunStatusReset: true,
        prelockedActorVerified: options?.prelockedActorVerified,
      },
    );
    salaryReturnEventId = returnRes.eventId;
    returnReceiptId = returnRes.receiptId ?? null;

    if (breakdown.expenseTotal.gt(0) && originalAccrualEvent) {
      const posting = payrollAccrualPosting(breakdown, true, ibInfo.split);
      const revEvent = await postPayrollAccountingEvent(tx, {
        runId: Number(run.id),
        branchId,
        revisionNo,
        eventKind: "ACCRUAL_REVERSAL",
        reversalOfId: Number(originalAccrualEvent.id),
        sourceKey: accrualReversalSourceKey,
        sourceHashPayload: {
          kind: "ACCRUAL_REVERSAL",
          originalEventHash: originalAccrualEvent.sourceHash,
          itemSnapshotHash: item.snapshotHash,
          mode: "CASH_RETURNED",
        },
        occurredAt: accrualOccurredAt,
        actorUserId: actor.userId,
        entryType: "ADJUST",
        amount: posting.amount,
        postingIntent: posting.intent,
        postingSourceComponents: posting.source,
        notes: `عكس استحقاق بند راتب بعد إرجاع النقد — مسيّر ${run.period} — موظف #${item.employeeId} — ${reason}`,
      });
      accrualReversalEventId = revEvent.eventId;
      await reverseItemInterbranchAccrualEventsTx(tx, {
        runId: Number(run.id),
        revisionNo,
        itemId: Number(item.id),
        employeeId: Number(item.employeeId),
        period: run.period,
        itemSnapshotHash: item.snapshotHash,
        occurredAt: accrualOccurredAt,
        actorUserId: actor.userId,
        ibEvents: ibInfo.ibEvents,
        modeNote: "إرجاع النقد",
      });
    }

    await reverseAdvanceSettlementsTx(tx, {
      runId: Number(run.id),
      revisionNo,
      employeeId: Number(item.employeeId),
      actorUserId: actor.userId,
      occurredAt: new Date(),
    });

    if (itemObligations.length > 0) {
      await tx
        .update(payrollObligations)
        .set({ remainingAmount: "0.00", status: "REVERSED" })
        .where(
          and(
            eq(payrollObligations.runId, Number(run.id)),
            eq(payrollObligations.revisionNo, revisionNo),
            eq(payrollObligations.itemId, Number(item.id)),
            inArray(payrollObligations.status, ["OPEN", "PARTIAL", "SETTLED"]),
          ),
        );
    }
  } else {
    // CONVERT_TO_RECEIVABLE
    effectiveMode = "CONVERT_TO_RECEIVABLE";
    if (!salaryObligation || salaryObligation.status !== "SETTLED" || !breakdown.net.gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تحويل صافي الراتب إلى ذمة موظف",
          why: "يتطلب التحويل إلى ذمة أن يكون صافي الراتب موجباً ومسدداً بالكامل",
          doThis: "تحقق من حالة دفع البند قبل اختيار التحويل إلى ذمة",
        }),
      });
    }

    if (breakdown.expenseTotal.gt(0) && originalAccrualEvent) {
      const posting = buildReceivableReversalPosting(breakdown, ibInfo.split);
      const revEvent = await postPayrollAccountingEvent(tx, {
        runId: Number(run.id),
        branchId,
        revisionNo,
        eventKind: "ACCRUAL_REVERSAL",
        reversalOfId: Number(originalAccrualEvent.id),
        sourceKey: accrualReversalSourceKey,
        sourceHashPayload: {
          kind: "ACCRUAL_REVERSAL",
          originalEventHash: originalAccrualEvent.sourceHash,
          itemSnapshotHash: item.snapshotHash,
          mode: "CONVERT_TO_RECEIVABLE",
          receivableAmount: toDbMoney(breakdown.net),
        },
        occurredAt: accrualOccurredAt,
        actorUserId: actor.userId,
        entryType: "ADJUST",
        amount: posting.amount,
        postingIntent: posting.intent,
        postingSourceComponents: posting.source,
        notes: `تحويل راتب مدفوع إلى ذمة موظف — مسيّر ${run.period} — موظف #${item.employeeId} — ${reason}`,
      });
      accrualReversalEventId = revEvent.eventId;
      await reverseItemInterbranchAccrualEventsTx(tx, {
        runId: Number(run.id),
        revisionNo,
        itemId: Number(item.id),
        employeeId: Number(item.employeeId),
        period: run.period,
        itemSnapshotHash: item.snapshotHash,
        occurredAt: accrualOccurredAt,
        actorUserId: actor.userId,
        ibEvents: ibInfo.ibEvents,
        modeNote: "تحويل الراتب إلى ذمة",
      });
    }

    await reverseAdvanceSettlementsTx(tx, {
      runId: Number(run.id),
      revisionNo,
      employeeId: Number(item.employeeId),
      actorUserId: actor.userId,
      occurredAt: new Date(),
    });

    const advInsert = await tx.insert(employeeAdvances).values({
      employeeId: Number(item.employeeId),
      branchId,
      amount: toDbMoney(breakdown.net),
      remaining: toDbMoney(breakdown.net),
      monthlyDeduction: toDbMoney(breakdown.net),
      sourceType: "OTHER_DEDUCTION",
      payrollPeriod: null,
      status: "ACTIVE",
      receiptId: null,
      note: `ذمة استرداد راتب مدفوع — مسيّر ${run.period} (#${run.id} / بند #${item.id}) — ${reason}`.slice(
        0,
        250,
      ),
      createdBy: actor.userId,
    });
    receivableAdvanceId = extractInsertId(advInsert);

    const nonSalaryObligations = itemObligations.filter(
      (o) => o.kind !== "SALARY_NET" && o.status !== "REVERSED",
    );
    if (nonSalaryObligations.length > 0) {
      await tx
        .update(payrollObligations)
        .set({ remainingAmount: "0.00", status: "REVERSED" })
        .where(
          and(
            eq(payrollObligations.runId, Number(run.id)),
            eq(payrollObligations.revisionNo, revisionNo),
            eq(payrollObligations.itemId, Number(item.id)),
            inArray(payrollObligations.kind, [
              "INCOME_TAX",
              "SOCIAL_SECURITY",
              "EOS_PROVISION",
            ]),
            inArray(payrollObligations.status, ["OPEN", "PARTIAL", "SETTLED"]),
          ),
        );
    }
  }

  // C-03: عند عكس استحقاق البند تُستعاد المكافآت الفورية المضافة للراتب إلى APPROVED وتُحرّر من المسيّر
  const linkedSpotBonuses = await tx
    .select({ id: employeeSpotBonuses.id })
    .from(employeeSpotBonuses)
    .where(
      and(
        eq(employeeSpotBonuses.payrollRunId, Number(run.id)),
        eq(employeeSpotBonuses.employeeId, Number(item.employeeId)),
        eq(employeeSpotBonuses.disbursementType, "PAYROLL_ADDITION"),
        inArray(employeeSpotBonuses.status, ["APPROVED", "PAID"]),
      ),
    )
    .orderBy(asc(employeeSpotBonuses.id))
    .for("update");
  const restoredSpotBonusIds = linkedSpotBonuses.map((b) => Number(b.id));
  if (restoredSpotBonusIds.length > 0) {
    await tx
      .update(employeeSpotBonuses)
      .set({ status: "APPROVED", paidAt: null, payrollRunId: null })
      .where(inArray(employeeSpotBonuses.id, restoredSpotBonusIds));
  }

  // IL-02: عند عكس استحقاق البند (قبل الدفع أو مع استرداد النقد/تحويل الذمة) تُستردّ أيام تعويض الإجازة إلى رصيد الموظف
  await restorePayrollItemLeaveEncashmentsTx(tx, {
    runId: Number(run.id),
    employeeId: Number(item.employeeId),
    actorUserId: actor.userId,
    reason,
  });

  const itemPenaltyRows = await tx
    .select({ penaltyId: payrollPenaltyAllocations.penaltyId })
    .from(payrollPenaltyAllocations)
    .where(eq(payrollPenaltyAllocations.itemId, Number(item.id)))
    .for("share");
  if (itemPenaltyRows.length > 0) {
    await refreshPenaltyStatesTx(
      tx,
      itemPenaltyRows.map((p) => Number(p.penaltyId)),
    );
  }

  const runStatusAfter = await recomputeRunStatusAfterItemReversalTx(
    tx,
    run,
    actor.userId,
    reason,
  );

  return {
    runId: Number(run.id),
    itemId: Number(item.id),
    employeeId: Number(item.employeeId),
    period: run.period,
    mode: effectiveMode,
    accrualReversalEventId,
    salaryReturnEventId,
    returnReceiptId,
    receivableAdvanceId,
    restoredSpotBonusIds,
    reversedAmount: toDbMoney(breakdown.net),
    runStatusAfter,
    replayed: false,
  };
}

export async function preserveTerminationMonthCommissionItemTx(
  tx: Tx,
  input: {
    runId: number;
    reversedItemId: number;
    actorUserId: number;
    reason: string;
    preservedSpotBonusIds?: number[];
  },
): Promise<{
  itemId: number;
  commission: string;
  runStatusAfter: "approved";
} | null> {
  const [run] = await tx
    .select()
    .from(payrollRuns)
    .where(eq(payrollRuns.id, input.runId))
    .for("update")
    .limit(1);
  if (!run || !run.accrualDate) return null;

  const [origItem] = await tx
    .select()
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.id, input.reversedItemId),
        eq(payrollItems.runId, Number(run.id)),
      ),
    )
    .limit(1);
  if (!origItem) return null;

  const origSnapshotVer = Number(origItem.snapshotVersion ?? 2);
  const commission = round2(money(origItem.commission));
  const spotBonus =
    origSnapshotVer >= 3 ? round2(money(origItem.spotBonus ?? 0)) : money(0);
  if (!commission.gt(0) && !spotBonus.gt(0)) return null;

  const revisionNo = Number(run.revisionNo);
  const employeeId = Number(origItem.employeeId);
  const branchId = Number(origItem.branchIdSnapshot ?? run.branchId ?? 0);
  if (!Number.isInteger(branchId) || branchId <= 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر حفظ بند عمولة شهر إنهاء الخدمة",
        why: `لا توجد لقطة فرع صالحة للبند #${origItem.id}`,
        doThis: "تحقق من فرع الموظف قبل إعادة المحاولة",
      }),
    });
  }

  const runItems = await tx
    .select({
      id: payrollItems.id,
      employeeId: payrollItems.employeeId,
      revisionNo: payrollItems.revisionNo,
    })
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.runId, Number(run.id)),
        eq(payrollItems.revisionNo, revisionNo),
      ),
    )
    .orderBy(asc(payrollItems.id));
  const revEvents = await tx
    .select({ sourceKey: payrollAccountingEvents.sourceKey })
    .from(payrollAccountingEvents)
    .where(
      and(
        eq(payrollAccountingEvents.runId, Number(run.id)),
        eq(payrollAccountingEvents.revisionNo, revisionNo),
        eq(payrollAccountingEvents.eventKind, "ACCRUAL_REVERSAL"),
      ),
    );
  const reversedKeys = new Set(revEvents.map((e) => e.sourceKey));
  const existingActiveForEmp = runItems.find(
    (r) =>
      Number(r.employeeId) === employeeId &&
      !reversedKeys.has(
        `PAYROLL:ACCRUAL-REV:${Number(run.id)}:${revisionNo}:${Number(r.id)}`,
      ),
  );
  if (existingActiveForEmp) {
    return {
      itemId: Number(existingActiveForEmp.id),
      commission: toDbMoney(commission),
      runStatusAfter: "approved",
    };
  }

  const targetSnapshotVer =
    origSnapshotVer >= 3 || spotBonus.gt(0) ? 3 : origSnapshotVer;
  const commMoney = toDbMoney(commission);
  const spotBonusMoney = toDbMoney(spotBonus);
  const preservedNet = round2(commission.plus(spotBonus));
  const preservedNetMoney = toDbMoney(preservedNet);
  const commBreakdown = payrollBreakdown({
    snapshotVersion: targetSnapshotVer,
    gross: "0.00",
    spotBonus: spotBonusMoney,
    leaveEncashment: "0.00",
    overtime: "0.00",
    commission: commMoney,
    deductions: "0.00",
    wageReduction: "0.00",
    advanceDeduction: "0.00",
    socialSecurityEmployee: "0.00",
    incomeTax: "0.00",
    socialSecurityEmployer: "0.00",
    endOfServiceAccrual: "0.00",
    net: preservedNetMoney,
  });

  const itemInsert = await tx.insert(payrollItems).values({
    runId: Number(run.id),
    employeeId,
    branchIdSnapshot: branchId,
    revisionNo,
    snapshotVersion: targetSnapshotVer,
    payType: origItem.payType,
    hours: null,
    gross: "0.00",
    spotBonus: spotBonusMoney,
    leaveEncashment: "0.00",
    leaveDeduction: "0.00",
    suspensionDeduction: "0.00",
    allowances: "0.00",
    overtime: "0.00",
    commission: commMoney,
    deductions: "0.00",
    wageReduction: "0.00",
    penaltySnapshotComplete: true,
    advanceDeduction: "0.00",
    socialSecurityEmployee: "0.00",
    incomeTax: "0.00",
    socialSecurityEmployer: "0.00",
    endOfServiceAccrual: "0.00",
    net: preservedNetMoney,
    note: `استحقاق عمولة/مكافأة شهر إنهاء الخدمة بعد عكس الأجر — ${input.reason}`.slice(
      0,
      255,
    ),
  });
  const commItemId = extractInsertId(itemInsert);

  if (spotBonus.gt(0)) {
    const uniqueBonusIds = Array.from(
      new Set(
        (input.preservedSpotBonusIds ?? [])
          .map(Number)
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    ).sort((a, b) => a - b);
    if (uniqueBonusIds.length === 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر حفظ مكافأة شهر إنهاء الخدمة",
          why: "لم تُحدَّد معرّفات المكافآت الفورية الأصلية المستحقة ضمن البند المعكوس",
          doThis: "أعد تنفيذ المعالجة التصحيحية بعد تحديث بيانات المسيّر",
        }),
      });
    }
    const lockedBonuses = await tx
      .select({
        id: employeeSpotBonuses.id,
        amount: employeeSpotBonuses.amount,
      })
      .from(employeeSpotBonuses)
      .where(
        and(
          inArray(employeeSpotBonuses.id, uniqueBonusIds),
          eq(employeeSpotBonuses.employeeId, employeeId),
          eq(employeeSpotBonuses.status, "APPROVED"),
          eq(employeeSpotBonuses.disbursementType, "PAYROLL_ADDITION"),
          isNull(employeeSpotBonuses.payrollRunId),
        ),
      )
      .orderBy(asc(employeeSpotBonuses.id))
      .for("update");
    const lockedSum = lockedBonuses.reduce(
      (acc, row) => round2(acc.plus(money(row.amount))),
      money(0),
    );
    if (
      lockedBonuses.length !== uniqueBonusIds.length ||
      !lockedSum.eq(spotBonus)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعارض في مطابقة مكافآت شهر إنهاء الخدمة",
          why: `مجموع المكافآت المستعادة (${toDbMoney(lockedSum)}) لا يطابق مكافأة البند الأصلي (${spotBonusMoney})`,
          doThis: "تحقّق من سجل المكافآت الفورية للموظف ثم أعد المحاولة",
        }),
      });
    }
    await tx
      .update(employeeSpotBonuses)
      .set({ payrollRunId: Number(run.id) })
      .where(inArray(employeeSpotBonuses.id, uniqueBonusIds));
  }

  const [commItem] = await tx
    .select()
    .from(payrollItems)
    .where(eq(payrollItems.id, commItemId))
    .limit(1);
  const snapshotHash = buildPayrollItemSnapshotHash({
    item: commItem ?? {
      id: commItemId,
      runId: Number(run.id),
      employeeId,
      branchIdSnapshot: branchId,
      revisionNo,
      snapshotVersion: targetSnapshotVer,
      payType: origItem.payType,
      hours: null,
      gross: "0.00",
      spotBonus: spotBonusMoney,
      leaveEncashment: "0.00",
      leaveDeduction: "0.00",
      suspensionDeduction: "0.00",
      contractSalarySnapshot: null,
      allowances: "0.00",
      overtime: "0.00",
      commission: commMoney,
      deductions: "0.00",
      wageReduction: "0.00",
      penaltySnapshotComplete: true,
      advanceDeduction: "0.00",
      socialSecurityEmployee: "0.00",
      incomeTax: "0.00",
      socialSecurityEmployer: "0.00",
      endOfServiceAccrual: "0.00",
      net: preservedNetMoney,
      snapshotHash: null,
      note: null,
      createdAt: new Date(),
    },
    branchId,
    revisionNo,
    breakdown: commBreakdown,
    penaltyAllocations: [],
  });
  await tx
    .update(payrollItems)
    .set({ snapshotHash })
    .where(eq(payrollItems.id, commItemId));

  await tx.insert(payrollObligations).values({
    runId: Number(run.id),
    itemId: commItemId,
    employeeId,
    branchIdSnapshot: branchId,
    revisionNo,
    kind: "SALARY_NET",
    originalAmount: preservedNetMoney,
    remainingAmount: preservedNetMoney,
    dueDate: String(run.accrualDate),
    status: "OPEN",
    sourceType: "PAYROLL_APPROVAL",
    sourceKey: `PAYROLL:OBL:${Number(run.id)}:${revisionNo}:${commItemId}:SALARY_NET`,
  });

  const posting = payrollAccrualPosting(commBreakdown);
  await postPayrollAccountingEvent(tx, {
    runId: Number(run.id),
    branchId,
    revisionNo,
    eventKind: "ACCRUAL",
    sourceKey: `PAYROLL:ACCRUAL:${Number(run.id)}:${revisionNo}:${commItemId}`,
    sourceHashPayload: {
      kind: "ACCRUAL",
      itemSnapshotHash: snapshotHash,
      legalPolicyHash: run.legalPolicyHash ?? null,
    },
    occurredAt: new Date(`${String(run.accrualDate)}T12:00:00.000Z`),
    actorUserId: input.actorUserId,
    entryType: "ADJUST",
    amount: posting.amount,
    postingIntent: posting.intent,
    postingSourceComponents: posting.source,
    notes: `استحقاق عمولة شهر إنهاء الخدمة — مسيّر ${run.period} — موظف #${employeeId}`,
  });

  await recomputeRunTotals(tx, Number(run.id));
  await tx
    .update(payrollRuns)
    .set({
      status: "approved",
      paidAt: null,
      paidBy: null,
      cancelledAt: null,
      cancelledBy: null,
      cancelReason: null,
    })
    .where(eq(payrollRuns.id, Number(run.id)));
  await refreshPayrollRunApprovalSnapshotTx(tx, Number(run.id));

  return {
    itemId: commItemId,
    commission: commMoney,
    runStatusAfter: "approved",
  };
}

export async function reverseOrAdjustPaidPayrollItem(
  actor: Actor,
  input: ReversePayrollItemInput,
): Promise<ReversePayrollItemResult> {
  const reason = validateReason(input.reason);
  const clientRequestId = validateClientRequestId(input.clientRequestId);
  const returnedYmd = validateActualYmd(input.returnedAt, "تاريخ المعالجة");
  const normalizedInput: ReversePayrollItemInput = {
    ...input,
    reason,
    clientRequestId,
    returnedAt: returnedYmd,
  };

  return withTx(async (tx) => {
    const ownerCheck = await resolveApprovalActor(tx, actor, { current: false });
    if (!ownerCheck.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "الإجراء محصور بحساب مالك النظام النشط",
          why: "عكس بند راتب معتمد أو مدفوع يترتب عليه أثر مالي ومحاسبي يتطلب صلاحية المالك",
          doThis: "اطلب من مالك النظام تنفيذ هذه المعالجة",
        }),
      });
    }

    const idemKey = `${input.itemId}:${clientRequestId}`;
    const payloadHash = idempotencyHash({
      runId: input.runId,
      itemId: input.itemId,
      mode: input.mode,
      cashBucket: input.mode === "CASH_RETURNED" ? input.cashBucket ?? null : null,
      shiftId: input.mode === "CASH_RETURNED" ? input.shiftId ?? null : null,
      returnedAt: input.mode === "CASH_RETURNED" ? input.returnedAt ?? null : null,
      referenceNumber: input.referenceNumber?.trim() || null,
    });

    const existingRefId = await checkIdempotency(
      tx,
      PAYROLL_ITEM_REVERSE_OP,
      idemKey,
      payloadHash,
      { requireStoredHash: true },
    );

    if (existingRefId != null) {
      const [runRow] = await tx
        .select()
        .from(payrollRuns)
        .where(eq(payrollRuns.id, input.runId))
        .limit(1);
      const [itemRow] = await tx
        .select()
        .from(payrollItems)
        .where(
          and(
            eq(payrollItems.id, input.itemId),
            eq(payrollItems.runId, input.runId),
          ),
        )
        .limit(1);
      if (!runRow || !itemRow) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر مطابقة سجل إعادة المعالجة",
            why: "بند الراتب أو المسيّر المرتبط بمفتاح الطلب مفقود",
            doThis: "حدّث الصفحة وتحقق من حالة البند",
          }),
        });
      }
      const [revEv] = await tx
        .select()
        .from(payrollAccountingEvents)
        .where(
          eq(
            payrollAccountingEvents.sourceKey,
            `PAYROLL:ACCRUAL-REV:${Number(runRow.id)}:${Number(runRow.revisionNo)}:${Number(itemRow.id)}`,
          ),
        )
        .limit(1);
      noteIdempotentAuditReplay();
      return {
        runId: Number(runRow.id),
        itemId: Number(itemRow.id),
        employeeId: Number(itemRow.employeeId),
        period: runRow.period,
        mode: input.mode,
        accrualReversalEventId: revEv ? Number(revEv.id) : null,
        salaryReturnEventId: null,
        returnReceiptId: null,
        receivableAdvanceId: null,
        reversedAmount: toDbMoney(itemRow.net),
        runStatusAfter: runRow.status as ReversePayrollItemResult["runStatusAfter"],
        replayed: true,
      };
    }

    // Preview read to discover employee, branch, and cash source lock before entity locks.
    const [preview] = await tx
      .select({
        itemId: payrollItems.id,
        employeeId: payrollItems.employeeId,
        itemBranchId: payrollItems.branchIdSnapshot,
        empBranchId: employees.branchId,
        runId: payrollRuns.id,
        revisionNo: payrollRuns.revisionNo,
      })
      .from(payrollItems)
      .innerJoin(payrollRuns, eq(payrollRuns.id, payrollItems.runId))
      .innerJoin(employees, eq(employees.id, payrollItems.employeeId))
      .where(
        and(
          eq(payrollItems.id, input.itemId),
          eq(payrollItems.runId, input.runId),
        ),
      )
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "بند الراتب غير موجود",
          why: `لم يتم العثور على البند #${input.itemId} في المسيّر #${input.runId}`,
          doThis: "حدّث الشاشة وتحقق من البيانات",
        }),
      });
    }

    let prelockedCashSource: CashSourceLockSpec | null = null;
    if (input.mode === "CASH_RETURNED") {
      const [salaryOb] = await tx
        .select({
          id: payrollObligations.id,
          branchIdSnapshot: payrollObligations.branchIdSnapshot,
        })
        .from(payrollObligations)
        .where(
          and(
            eq(payrollObligations.runId, Number(preview.runId)),
            eq(payrollObligations.revisionNo, Number(preview.revisionNo)),
            eq(payrollObligations.itemId, Number(preview.itemId)),
            eq(payrollObligations.kind, "SALARY_NET"),
          ),
        )
        .limit(1);
      if (salaryOb) {
        const payEvents = await tx
          .select({
            id: payrollAccountingEvents.id,
            receiptId: payrollAccountingEvents.receiptId,
            eventBranchId: payrollAccountingEvents.branchIdSnapshot,
            paymentMethod: receipts.paymentMethod,
            amount: receipts.amount,
            cashBucket: receipts.cashBucket,
            shiftId: receipts.shiftId,
            receiptBranchId: receipts.branchId,
          })
          .from(payrollAccountingEvents)
          .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
          .where(
            and(
              eq(payrollAccountingEvents.runId, Number(preview.runId)),
              eq(payrollAccountingEvents.revisionNo, Number(preview.revisionNo)),
              eq(payrollAccountingEvents.obligationId, Number(salaryOb.id)),
              eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT"),
            ),
          );
        const returnEvs = await tx
          .select({ reversalOfId: payrollAccountingEvents.reversalOfId })
          .from(payrollAccountingEvents)
          .where(
            and(
              eq(payrollAccountingEvents.runId, Number(preview.runId)),
              eq(payrollAccountingEvents.revisionNo, Number(preview.revisionNo)),
              eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT_RETURN"),
            ),
          );
        const returnedSet = new Set(
          returnEvs.map((r) => Number(r.reversalOfId)),
        );
        const activePay = payEvents.find((e) => !returnedSet.has(Number(e.id)));
        if (activePay) {
          const originBranchId = Number(salaryOb.branchIdSnapshot);
          const payBranchId = Number(
            activePay.receiptBranchId ??
              activePay.eventBranchId ??
              originBranchId,
          );
          const gateBranchIds = Array.from(
            new Set([originBranchId, payBranchId]),
          ).sort((a, b) => a - b);
          prelockedCashSource = await resolveCashReturnLockSpecTx(tx, {
            branchId: payBranchId,
            originalPaymentMethod: activePay.paymentMethod ?? null,
            originalAmount: activePay.amount ?? null,
            originalCashBucket: activePay.cashBucket ?? null,
            originalShiftId:
              activePay.shiftId != null ? Number(activePay.shiftId) : null,
            requestedCashBucket: input.cashBucket,
            requestedShiftId: input.shiftId,
          });
          if (prelockedCashSource) {
            for (const b of gateBranchIds) {
              await lockBranchMonthCloseGate(tx, b);
            }
            await lockMaterializedCashReceiptSourceForWrite(tx, {
              branchId: prelockedCashSource.branchId,
              shiftId: prelockedCashSource.shiftId,
              cashBucket: prelockedCashSource.cashBucket,
              paymentMethod: "CASH",
              status: "COMPLETED",
              approvalStatus: "APPROVED",
            });
          } else if (payBranchId !== originBranchId) {
            for (const b of gateBranchIds) {
              await lockBranchMonthCloseGate(tx, b);
            }
          }
        }
      }
    }

    // Strict global lock order: CashSource -> users SHARE -> employees -> payrollRuns -> payrollItems -> payrollObligations
    await assertPayrollActiveOwnerChecker(
      tx,
      actor,
      [],
      "معالجة بند مسيّر رواتب",
    );

    const [lockedEmployee] = await tx
      .select()
      .from(employees)
      .where(eq(employees.id, Number(preview.employeeId)))
      .for("update")
      .limit(1);

    const [lockedRun] = await tx
      .select()
      .from(payrollRuns)
      .where(eq(payrollRuns.id, Number(preview.runId)))
      .for("update")
      .limit(1);

    const result = await reversePayrollItemTx(tx, normalizedInput, actor, {
      skipIdempotency: true,
      prelockedCashSource,
      prelockedRun: lockedRun,
      prelockedEmployee: lockedEmployee,
      prelockedActorVerified: true,
    });

    await recordIdempotencyKey(
      tx,
      PAYROLL_ITEM_REVERSE_OP,
      idemKey,
      result.accrualReversalEventId ?? result.itemId,
      payloadHash,
    );

    await logAuditTx(
      tx,
      {
        userId: actor.userId,
        branchId: Number(preview.itemBranchId ?? preview.empBranchId),
      },
      {
        action: PAYROLL_ITEM_REVERSE_OP,
        entityType: "payrollItem",
        entityId: result.itemId,
        newValue: {
          runId: result.runId,
          employeeId: result.employeeId,
          period: result.period,
          mode: result.mode,
          reversedAmount: result.reversedAmount,
          accrualReversalEventId: result.accrualReversalEventId,
          salaryReturnEventId: result.salaryReturnEventId,
          returnReceiptId: result.returnReceiptId,
          receivableAdvanceId: result.receivableAdvanceId,
          runStatusAfter: result.runStatusAfter,
          reason,
        },
      },
    );

    return result;
  });
}
