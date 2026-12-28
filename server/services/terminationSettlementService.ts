import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, desc, eq, inArray, like, ne } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { fullEmployeeName } from "@shared/hr";
import {
  accountingEntries,
  auditLogs,
  employeeAdvances,
  employeePenalties,
  employeeTerminations,
  employees,
  payrollAccountingEvents,
  payrollObligationAllocations,
  payrollObligations,
  payrollPenaltyAllocations,
  receipts,
  shifts,
  terminationAdvanceAllocations,
  users,
} from "../../drizzle/schema";
import type { Tx } from "../db";
import { extractInsertId } from "../lib/insertId";
import { logAuditTx } from "./auditService";
import { baghdadToday } from "./businessDay";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  type AccountRole,
  type PostingSourceComponents,
} from "./accounting/postingEngine";
import { resolveEmployeeMoneyRailTx } from "./hr/employeeMoneyRail";
import { calculateLeaveEncashment } from "./leaveService";
import { postEntry } from "./ledgerService";
import { money, round2, toDbMoney } from "./money";
import {
  payrollSettlementPosting,
  postPayrollAccountingEvent,
} from "./payroll/accounting";
import { payrollHash } from "./payroll/helpers";
import {
  readOpenPenaltiesForTerminationTx,
  refreshPenaltyStatesTx,
} from "./payroll/penaltyAllocations";
import type { PayrollPaymentMethod } from "./payroll/types";
import { assertPeriodOpen } from "./periodLockService";
import { lockBranchMonthCloseGate } from "./reports/monthCloseGate";
import { openShiftIdTx } from "./shiftService";
import { withTx, type Actor } from "./tx";
import { createSystemPaymentRequestTx } from "./voucher/create";
import {
  lockCashSourceForUpdate,
  type LockedCashSource,
} from "./cash/cashAvailability";

type TerminationActor = Omit<Actor, "branchId"> & { branchId: number | null };

export type ExcessDebtHandling =
  | "KEEP_AS_CLAIMABLE_RECEIVABLE"
  | "WRITE_OFF_WITH_WAIVER";

export interface TerminationBreakdownInput {
  earnedGrossWages?: string | null;
  wageReductions?: string | null;
  advanceRecovery?: string | null;
  penaltyRecovery?: string | null;
  commissionClawbackRecovery?: string | null;
  incomeTax?: string | null;
  employeeSocialSecurity?: string | null;
  employerSocialSecurity?: string | null;
  leaveCompensation?: string | null;
  noticeCompensation?: string | null;
  eosBenefit?: string | null;
  otherSettlement?: string | null;
  otherSettlementLabel?: string | null;
}

export interface TerminationBreakdown {
  earnedGrossWages: Decimal;
  wageReductions: Decimal;
  advanceRecovery: Decimal;
  penaltyRecovery: Decimal;
  commissionClawbackRecovery: Decimal;
  incomeTax: Decimal;
  employeeSocialSecurity: Decimal;
  employerSocialSecurity: Decimal;
  earnedNetWages: Decimal;
  leaveCompensation: Decimal;
  noticeCompensation: Decimal;
  eosBenefit: Decimal;
  otherSettlement: Decimal;
  otherSettlementLabel: string | null;
  shortTermExpense: Decimal;
  netAbsorbableEntitlements: Decimal;
  totalOffsets: Decimal;
  total: Decimal;
}

function explicitAmount(value: string | null | undefined, label: string): Decimal {
  const raw = money(value?.trim() || "0");
  if (!raw.isFinite() || raw.isNegative() || !raw.eq(round2(raw))) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: `${label}: المبلغ غير صالح`,
        why: `${label}: المبلغ يجب أن يكون غير سالب وبمنزلتين عشريتين كحد أقصى.`,
        doThis: "أدخل مبلغاً غير سالب بمنزلتين عشريتين كحد أقصى ثم أعد المحاولة",
      }),
    });
  }
  return round2(raw);
}

/** No statutory rate is inferred: every number is an explicit reviewed input. */
export function normalizeTerminationBreakdown(
  input: TerminationBreakdownInput,
): TerminationBreakdown {
  const earnedGrossWages = explicitAmount(
    input.earnedGrossWages,
    "إجمالي الأجور المكتسبة",
  );
  const wageReductions = explicitAmount(input.wageReductions, "تخفيضات الأجر");
  const advanceRecovery = explicitAmount(input.advanceRecovery, "استرداد السلفة");
  const penaltyRecovery = explicitAmount(
    input.penaltyRecovery,
    "استرداد العقوبات",
  );
  const commissionClawbackRecovery = explicitAmount(
    input.commissionClawbackRecovery,
    "استرداد العمولات السالبة",
  );
  const incomeTax = explicitAmount(input.incomeTax, "ضريبة الدخل");
  const employeeSocialSecurity = explicitAmount(
    input.employeeSocialSecurity,
    "حصة الموظف من الضمان الاجتماعي",
  );
  const employerSocialSecurity = explicitAmount(
    input.employerSocialSecurity,
    "حصة الشركة من الضمان الاجتماعي",
  );
  const leaveCompensation = explicitAmount(
    input.leaveCompensation,
    "تعويض رصيد الإجازات",
  );
  const noticeCompensation = explicitAmount(
    input.noticeCompensation,
    "بدل الإشعار",
  );
  const eosBenefit = explicitAmount(input.eosBenefit, "مكافأة نهاية الخدمة");
  const otherSettlement = explicitAmount(input.otherSettlement, "المستحق الآخر");
  const otherSettlementLabel = input.otherSettlementLabel?.trim() || null;
  if (otherSettlement.gt(0) && !otherSettlementLabel) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تصنيف المستحق الآخر مطلوب",
        why: "تصنيف المستحق الآخر إلزامي عندما تكون له قيمة.",
        doThis: "أدخل وصفاً واضحاً لتصنيف المستحق الآخر ثم أعد المحاولة",
      }),
    });
  }
  const earnedWagesAfterStatutory = round2(
    earnedGrossWages
      .minus(wageReductions)
      .minus(incomeTax)
      .minus(employeeSocialSecurity),
  );
  if (earnedWagesAfterStatutory.isNegative()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "صافي الأجور المكتسبة سالب",
        why: "صافي الأجور المكتسبة لا يجوز أن يكون سالباً؛ راجع التخفيضات والسلفة والضريبة والضمان المدخلة.",
        doThis: "خفّض التخفيضات أو الضريبة أو الضمان بحيث لا تتجاوز إجمالي الأجور المكتسبة",
      }),
    });
  }
  const netAbsorbableEntitlements = round2(
    earnedWagesAfterStatutory
      .plus(leaveCompensation)
      .plus(noticeCompensation)
      .plus(eosBenefit)
      .plus(otherSettlement),
  );
  const totalOffsets = round2(
    advanceRecovery.plus(penaltyRecovery).plus(commissionClawbackRecovery),
  );
  if (totalOffsets.gt(netAbsorbableEntitlements)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "إجمالي الاستقطاعات يتجاوز مستحقات المخالصة",
        why:
          "صافي الأجور المكتسبة لا يجوز أن يكون سالباً؛ مجموع استرداد السلفة والعقوبات والعمولات يتجاوز إجمالي المستحقات القابلة للمقاصة.",
        doThis:
          "اجعل مجموع الاستردادات لا يتجاوز صافي المستحقات، وحدد معالجة فائض الدين عند تجاوز الديون للمستحقات",
      }),
    });
  }
  const earnedNetWages = Decimal.max(
    0,
    round2(earnedWagesAfterStatutory.minus(totalOffsets)),
  );
  const shortTermExpense = round2(
    earnedGrossWages
      .minus(wageReductions)
      .plus(leaveCompensation)
      .plus(noticeCompensation)
      .plus(otherSettlement),
  );
  return {
    earnedGrossWages,
    wageReductions,
    advanceRecovery,
    penaltyRecovery,
    commissionClawbackRecovery,
    incomeTax,
    employeeSocialSecurity,
    employerSocialSecurity,
    earnedNetWages,
    leaveCompensation,
    noticeCompensation,
    eosBenefit,
    otherSettlement,
    otherSettlementLabel,
    shortTermExpense,
    netAbsorbableEntitlements,
    totalOffsets,
    total: round2(netAbsorbableEntitlements.minus(totalOffsets)),
  };
}

const CARD_EVIDENCE_COMBO_RE = /^(.*)\|CARD4:(\d{4})$/;

export function assertTerminationPaymentMethod(
  method: string | null | undefined,
  referenceNumber?: string | null,
  cardLastFour?: string | null,
): {
  method: PayrollPaymentMethod;
  referenceNumber: string | null;
  cardLastFour: string | null;
  storedReference: string | null;
} {
  if (
    method !== "CASH" &&
    method !== "CARD" &&
    method !== "TRANSFER" &&
    method !== "WALLET"
  ) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "طريقة دفع التسوية غير صالحة." });
  }
  if (method === "CASH") {
    return {
      method,
      referenceNumber: null,
      cardLastFour: null,
      storedReference: null,
    };
  }
  if (method === "CARD") {
    const rawRef = referenceNumber?.trim() || null;
    const explicitLast4 = cardLastFour?.trim() || null;
    if (explicitLast4 != null && !/^\d{4}$/.test(explicitLast4)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "مرجع البطاقة يجب أن يكون آخر أربعة أرقام منها.",
      });
    }
    let parsedRef: string | null = null;
    let parsedLast4: string | null = explicitLast4;
    if (!explicitLast4 && rawRef) {
      const combo = rawRef.match(CARD_EVIDENCE_COMBO_RE);
      if (combo) {
        parsedRef = combo[1]?.trim() || null;
        parsedLast4 = combo[2] ?? null;
      } else if (/^\d{4}$/.test(rawRef)) {
        parsedLast4 = rawRef;
      } else {
        parsedRef = rawRef;
      }
    } else {
      parsedRef = rawRef;
    }
    if (!parsedLast4 && !parsedRef) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "رقم مرجع التحويل/البطاقة/المحفظة إلزامي للتسوية غير النقدية.",
      });
    }
    const storedReference =
      parsedRef && parsedLast4
        ? `${parsedRef}|CARD4:${parsedLast4}`
        : (parsedLast4 ?? parsedRef);
    return {
      method,
      referenceNumber: parsedRef,
      cardLastFour: parsedLast4,
      storedReference,
    };
  }
  const reference = referenceNumber?.trim() || null;
  if (!reference) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "رقم مرجع التحويل/البطاقة/المحفظة إلزامي للتسوية غير النقدية.",
    });
  }
  return {
    method,
    referenceNumber: reference,
    cardLastFour: null,
    storedReference: reference,
  };
}

function roleComponents(
  debits: Partial<Record<AccountRole, Decimal>>,
  credits: Partial<Record<AccountRole, Decimal>>,
): PostingSourceComponents {
  return {
    roleDebits: Object.fromEntries(
      Object.entries(debits).map(([role, value]) => [role, toDbMoney(value)]),
    ),
    roleCredits: Object.fromEntries(
      Object.entries(credits).map(([role, value]) => [role, toDbMoney(value)]),
    ),
  };
}

function terminationRecognitionPosting(input: {
  shortTermExpense: Decimal;
  nonAdvanceOffset?: Decimal;
  localAdvanceRecovery: Decimal;
  transferredAdvanceRecovery: Decimal;
  incomeTax: Decimal;
  employeeSocialSecurity: Decimal;
  employerSocialSecurity: Decimal;
  total: Decimal;
  localProvision: Decimal;
  transferredProvision: Decimal;
  provisionShortfall: Decimal;
  provisionRelease: Decimal;
  reverse?: boolean;
}) {
  const nonAdvanceOffset = round2(input.nonAdvanceOffset ?? 0);
  const salariesDebit = round2(
    Decimal.max(0, input.shortTermExpense.minus(nonAdvanceOffset)),
  );
  const excessOffsetRevenue = round2(
    Decimal.max(0, nonAdvanceOffset.minus(input.shortTermExpense)),
  );
  const netTransferredClearing = round2(
    input.transferredProvision.minus(input.transferredAdvanceRecovery),
  );
  const normalDebits: Partial<Record<AccountRole, Decimal>> = {
    SALARIES: salariesDebit,
    SOCIAL_SECURITY_EXPENSE: input.employerSocialSecurity,
    EOS_PROVISION: input.localProvision,
    EOS_EXPENSE: input.provisionShortfall,
    INTERBRANCH_CLEARING: Decimal.max(netTransferredClearing, 0),
  };
  const normalCredits: Partial<Record<AccountRole, Decimal>> = {
    ACCRUED_SALARY: input.total,
    EMPLOYEE_ADVANCES: input.localAdvanceRecovery,
    PAYROLL_TAX_PAYABLE: input.incomeTax,
    SOCIAL_SECURITY_PAYABLE: round2(
      input.employeeSocialSecurity.plus(input.employerSocialSecurity),
    ),
    EOS_EXPENSE: input.provisionRelease,
    INTERBRANCH_CLEARING: Decimal.max(netTransferredClearing.neg(), 0),
    OTHER_REVENUE: excessOffsetRevenue,
  };
  const debits = input.reverse ? normalCredits : normalDebits;
  const credits = input.reverse ? normalDebits : normalCredits;
  const source = roleComponents(debits, credits);
  const lines = Object.entries(debits)
    .filter(([, value]) => money(value).gt(0))
    .map(([role, value]) => debitLine(role as AccountRole, value))
    .concat(
      Object.entries(credits)
        .filter(([, value]) => money(value).gt(0))
        .map(([role, value]) => creditLine(role as AccountRole, value)),
    );
  if (lines.length === 0) {
    const emptySource: PostingSourceComponents = {};
    return {
      amount: money(0),
      revenue: money(0),
      source: emptySource,
      intent: createPostingIntent("ADJUST_EOS_SETTLEMENT_ZERO", "ADJUST", []),
    } as const;
  }
  const profile = input.reverse
    ? "ADJUST_EOS_SETTLEMENT_REVERSAL"
    : "ADJUST_EOS_SETTLEMENT";
  const expenseImpact = round2(
    salariesDebit
      .plus(input.employerSocialSecurity)
      .plus(input.provisionShortfall)
      .minus(input.provisionRelease),
  );
  return {
    // Simplified P&L reports sum accountingEntries.amount for payroll accrual
    // events and accountingEntries.revenue for OTHER_REVENUE excess offsets.
    amount: input.reverse ? expenseImpact.neg() : expenseImpact,
    revenue: input.reverse ? excessOffsetRevenue.neg() : excessOffsetRevenue,
    source,
    intent: createPostingIntent(profile, "ADJUST", lines, source),
  } as const;
}

function terminationAdvanceTransferPosting(amount: Decimal, reverse = false) {
  const debits: Partial<Record<AccountRole, Decimal>> = reverse
    ? { EMPLOYEE_ADVANCES: amount }
    : { INTERBRANCH_CLEARING: amount };
  const credits: Partial<Record<AccountRole, Decimal>> = reverse
    ? { INTERBRANCH_CLEARING: amount }
    : { EMPLOYEE_ADVANCES: amount };
  const source = roleComponents(debits, credits);
  const lines = Object.entries(debits)
    .map(([role, value]) => debitLine(role as AccountRole, value))
    .concat(
      Object.entries(credits).map(([role, value]) =>
        creditLine(role as AccountRole, value),
      ),
    );
  return {
    source,
    intent: createPostingIntent(
      reverse
        ? "ADJUST_TERMINATION_ADVANCE_TRANSFER_REVERSAL"
        : "ADJUST_TERMINATION_ADVANCE_TRANSFER_OUT",
      "ADJUST",
      lines,
      source,
    ),
  } as const;
}

function terminationProvisionTransferPosting(amount: Decimal, reverse = false) {
  const debits: Partial<Record<AccountRole, Decimal>> = reverse
    ? { INTERBRANCH_CLEARING: amount }
    : { EOS_PROVISION: amount };
  const credits: Partial<Record<AccountRole, Decimal>> = reverse
    ? { EOS_PROVISION: amount }
    : { INTERBRANCH_CLEARING: amount };
  const source = roleComponents(debits, credits);
  const lines = Object.entries(debits)
    .map(([role, value]) => debitLine(role as AccountRole, value))
    .concat(
      Object.entries(credits).map(([role, value]) =>
        creditLine(role as AccountRole, value),
      ),
    );
  return {
    source,
    intent: createPostingIntent(
      reverse
        ? "ADJUST_EOS_PROVISION_TRANSFER_REVERSAL"
        : "ADJUST_EOS_PROVISION_TRANSFER_OUT",
      "ADJUST",
      lines,
      source,
    ),
  } as const;
}

export async function isCommissionClawbackAdvanceMapTx(
  tx: Tx,
  advances: Array<{
    id: number;
    sourceType: string;
    sourceEntryId: number | null;
    note: string | null;
  }>,
): Promise<Set<number>> {
  const sourceEntryIds = Array.from(
    new Set(
      advances
        .map((a) => (a.sourceEntryId != null ? Number(a.sourceEntryId) : null))
        .filter((id): id is number => id != null && id > 0),
    ),
  );
  const entries =
    sourceEntryIds.length > 0
      ? await tx
          .select({
            id: accountingEntries.id,
            dedupeKey: accountingEntries.dedupeKey,
          })
          .from(accountingEntries)
          .where(inArray(accountingEntries.id, sourceEntryIds))
      : [];
  const clawbackEntryIds = new Set(
    entries
      .filter((e) => e.dedupeKey?.startsWith("COMMISSION_CLAWBACK:") ?? false)
      .map((e) => Number(e.id)),
  );
  const result = new Set<number>();
  for (const adv of advances) {
    if (
      adv.sourceType === "OTHER_DEDUCTION" &&
      ((adv.sourceEntryId != null &&
        clawbackEntryIds.has(Number(adv.sourceEntryId))) ||
        Boolean(adv.note?.includes("COMMISSION_CLAWBACK")))
    ) {
      result.add(Number(adv.id));
    }
  }
  return result;
}

export async function recognizeTerminationSettlementTx(
  tx: Tx,
  input: {
    terminationId: number;
    employeeId: number;
    branchId: number;
    lastDay: string;
    breakdown: TerminationBreakdown;
    evidenceNote: string;
    zeroAmountsAttested: boolean;
    actorUserId: number;
    recognizedAt: Date;
    excessDebtHandling?: ExcessDebtHandling | null;
    excessDebtWaiverReason?: string | null;
    actorIsOwner?: boolean;
    skipAutoCreatedAdvanceIds?: number[];
  },
): Promise<{
  obligationId: number | null;
  eventId: number | null;
  snapshotHash: string;
  provisionAvailable: string;
  provisionConsumed: string;
  provisionReleased: string;
  expenseRecognized: string;
  excessDebtHandling: ExcessDebtHandling | null;
  excessDebtWaivedAmount: string;
  deductedLeaveDays: string;
}> {
  const duplicate = await tx
    .select({ id: payrollAccountingEvents.id })
    .from(payrollAccountingEvents)
    .where(
      and(
        eq(payrollAccountingEvents.terminationId, input.terminationId),
        eq(payrollAccountingEvents.eventKind, "EOS_SETTLEMENT"),
      ),
    )
    .limit(1);
  if (duplicate[0]) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "استحقاق تسوية نهاية الخدمة مثبت مسبقاً.",
    });
  }

  const evidenceNote = input.evidenceNote.trim();
  if (!input.zeroAmountsAttested || evidenceNote.length < 10) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "إقرار القيم الصفرية ومرجع المراجعة البشرية التفصيلي إلزاميان قبل إثبات التسوية.",
    });
  }
  const activeAdvances = await tx
    .select()
    .from(employeeAdvances)
    .where(
      and(
        eq(employeeAdvances.employeeId, input.employeeId),
        eq(employeeAdvances.status, "ACTIVE"),
      ),
    )
    .orderBy(asc(employeeAdvances.id))
    .for("update");
  const clawbackAdvanceIds = await isCommissionClawbackAdvanceMapTx(
    tx,
    activeAdvances,
  );
  const openPenalties = await readOpenPenaltiesForTerminationTx(
    tx,
    input.employeeId,
    { lock: true, excludeTerminationId: input.terminationId },
  );

  const activeAdvanceBalance = round2(
    activeAdvances.reduce(
      (sum, advance) => sum.plus(money(advance.remaining)),
      money(0),
    ),
  );
  const openPenaltyBalance = round2(
    openPenalties.reduce((sum, pen) => sum.plus(pen.remaining), money(0)),
  );
  const skipAdvanceIdSet = new Set(
    (input.skipAutoCreatedAdvanceIds ?? []).map(Number),
  );
  const classifiedAdvances = activeAdvances.filter(
    (adv) =>
      adv.sourceType !== "LEGACY_UNCLASSIFIED" &&
      !skipAdvanceIdSet.has(Number(adv.id)),
  );
  const classifiedAdvanceBalance = round2(
    classifiedAdvances.reduce(
      (sum, adv) => sum.plus(money(adv.remaining)),
      money(0),
    ),
  );
  const totalClassifiedDebts = round2(
    classifiedAdvanceBalance.plus(openPenaltyBalance),
  );

  let effectiveExcessHandling: ExcessDebtHandling | null =
    input.excessDebtHandling ?? null;
  const waiverReason = input.excessDebtWaiverReason?.trim() || null;

  if (
    effectiveExcessHandling != null ||
    totalClassifiedDebts.gt(input.breakdown.netAbsorbableEntitlements)
  ) {
    if (input.actorIsOwner === false) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تجاوز الديون لإجمالي مستحقات المخالصة يتطلب مالكاً نشطاً",
          why: "معالجة فائض ديون الموظف فوق إجمالي مستحقات نهاية الخدمة (إبقاء ذمة أو إعفاء) محصورة بمالك النظام النشط",
          doThis: "اطلب من مالك النظام النشط تحديد قرار معالجة فائض الدين واعتماد المخالصة",
        }),
      });
    }
    if (!totalClassifiedDebts.gt(input.breakdown.netAbsorbableEntitlements)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يوجد فائض دين فوق إجمالي مستحقات المخالصة",
          why: `إجمالي السلف والعقوبات المفتوحة (${toDbMoney(totalClassifiedDebts)} د.ع) لا يتجاوز صافي المستحقات القابلة للمقاصة (${toDbMoney(input.breakdown.netAbsorbableEntitlements)} د.ع)`,
          doThis: "أزل خيار معالجة فائض الدين وأدخل مبالغ الاسترداد المطلوبة ضمن مستحقات المخالصة",
        }),
      });
    }
    if (totalClassifiedDebts.gt(input.breakdown.netAbsorbableEntitlements)) {
      if (
        effectiveExcessHandling !== "KEEP_AS_CLAIMABLE_RECEIVABLE" &&
        effectiveExcessHandling !== "WRITE_OFF_WITH_WAIVER"
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "يلزم قرار المالك لمعالجة فائض ديون الموظف",
            why: `إجمالي السلف والعقوبات المفتوحة (${toDbMoney(totalClassifiedDebts)} د.ع) يتجاوز صافي مستحقات المخالصة (${toDbMoney(input.breakdown.netAbsorbableEntitlements)} د.ع)`,
            doThis: "اختر إبقاء المتبقي ذمة قابلة للمطالبة أو إعفاءه بقرار موثق من المالك",
          }),
        });
      }
      if (input.breakdown.total.gt(0)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "يجب استيعاب كامل المستحقات قبل معالجة فائض الدين",
            why: "لا يجوز صرف مبلغ نقدي لموظف تتجاوز ديونه إجمالي مستحقات المخالصة (صافي التسوية يجب أن يساوي 0.00 د.ع)",
            doThis: "استوعب 100% من مستحقات المخالصة في خانات الاسترداد بحيث يصبح صافي التسوية صفراً",
          }),
        });
      }
    }
    if (
      effectiveExcessHandling === "WRITE_OFF_WITH_WAIVER" &&
      (!waiverReason || waiverReason.length < 5)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "سبب إعفاء فائض الدين مطلوب",
          why: "إعفاء الرصيد المتبقي من السلف أو العقوبات يتطلب سبباً موثقاً لا يقل عن 5 أحرف",
          doThis: "أدخل سبب الإعفاء التفصيلي (5 أحرف فأكثر) ثم أعد المحاولة",
        }),
      });
    }
  } else if (
    skipAdvanceIdSet.size > 0 &&
    activeAdvanceBalance.plus(openPenaltyBalance).gt(input.breakdown.netAbsorbableEntitlements)
  ) {
    effectiveExcessHandling = "KEEP_AS_CLAIMABLE_RECEIVABLE";
  }

  // Allocate commissionClawbackRecovery against COMMISSION_CLAWBACK employeeAdvances first;
  // any un-materialized remainder behaves like penaltyRecovery (expense reduction / OTHER_REVENUE).
  const remainingByAdvanceId = new Map(
    activeAdvances.map((adv) => [Number(adv.id), money(adv.remaining)]),
  );
  const appliedByAdvanceId = new Map<number, Decimal>();
  let unplannedClawback = input.breakdown.commissionClawbackRecovery;
  let advanceBackedClawback = money(0);
  for (const advance of activeAdvances) {
    if (unplannedClawback.lte(0)) break;
    if (!clawbackAdvanceIds.has(Number(advance.id))) continue;
    const avail = remainingByAdvanceId.get(Number(advance.id)) ?? money(0);
    const amount = round2(Decimal.min(avail, unplannedClawback));
    if (amount.lte(0)) continue;
    appliedByAdvanceId.set(
      Number(advance.id),
      round2((appliedByAdvanceId.get(Number(advance.id)) ?? money(0)).plus(amount)),
    );
    remainingByAdvanceId.set(Number(advance.id), round2(avail.minus(amount)));
    advanceBackedClawback = round2(advanceBackedClawback.plus(amount));
    unplannedClawback = round2(unplannedClawback.minus(amount));
  }
  const unmaterializedClawback = round2(unplannedClawback);

  let unplannedAdvanceRecovery = input.breakdown.advanceRecovery;
  const orderedForRegular = [
    ...activeAdvances.filter((a) => !clawbackAdvanceIds.has(Number(a.id))),
    ...activeAdvances.filter((a) => clawbackAdvanceIds.has(Number(a.id))),
  ];
  for (const advance of orderedForRegular) {
    if (unplannedAdvanceRecovery.lte(0)) break;
    const avail = remainingByAdvanceId.get(Number(advance.id)) ?? money(0);
    const amount = round2(Decimal.min(avail, unplannedAdvanceRecovery));
    if (amount.lte(0)) continue;
    appliedByAdvanceId.set(
      Number(advance.id),
      round2((appliedByAdvanceId.get(Number(advance.id)) ?? money(0)).plus(amount)),
    );
    remainingByAdvanceId.set(Number(advance.id), round2(avail.minus(amount)));
    unplannedAdvanceRecovery = round2(unplannedAdvanceRecovery.minus(amount));
  }
  if (unplannedAdvanceRecovery.gt(0)) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "مبلغ استرداد السلفة في التسوية يتجاوز الرصيد النشط المقفل للموظف.",
    });
  }

  const advanceApplicationPlan: Array<{
    advance: (typeof activeAdvances)[number];
    amount: Decimal;
  }> = activeAdvances
    .map((advance) => ({
      advance,
      amount: appliedByAdvanceId.get(Number(advance.id)) ?? money(0),
    }))
    .filter((entry) => entry.amount.gt(0));

  if (input.breakdown.penaltyRecovery.gt(openPenaltyBalance)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "استرداد العقوبات يتجاوز الرصيد المعتمد المتبقي",
        why: `مبلغ استرداد العقوبات (${toDbMoney(input.breakdown.penaltyRecovery)} د.ع) يتجاوز رصيد العقوبات المعتمدة المتبقي للموظف (${toDbMoney(openPenaltyBalance)} د.ع)`,
        doThis: "راجع قرارات العقوبات المعتمدة للموظف وعدّل مبلغ استرداد العقوبات",
      }),
    });
  }
  const penaltyApplicationPlan: Array<{
    penalty: (typeof openPenalties)[number];
    amount: Decimal;
  }> = [];
  let unplannedPenaltyRecovery = input.breakdown.penaltyRecovery;
  for (const penalty of openPenalties) {
    if (unplannedPenaltyRecovery.lte(0)) break;
    const amount = round2(Decimal.min(penalty.remaining, unplannedPenaltyRecovery));
    if (amount.lte(0)) continue;
    penaltyApplicationPlan.push({ penalty, amount });
    unplannedPenaltyRecovery = round2(unplannedPenaltyRecovery.minus(amount));
  }
  if (unplannedPenaltyRecovery.gt(0)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر تخطيط استرداد العقوبات",
        why: "تعذّر توزيع كامل مبلغ استرداد العقوبات على القرارات المقفلة",
        doThis: "حدّث الشاشة وأعد المحاولة",
      }),
    });
  }

  const totalAdvanceAssetRecovery = round2(
    input.breakdown.advanceRecovery.plus(advanceBackedClawback),
  );
  const nonAdvanceOffset = round2(
    input.breakdown.penaltyRecovery.plus(unmaterializedClawback),
  );

  const advanceRecoveryByBranch = new Map<
    number,
    typeof advanceApplicationPlan
  >();
  for (const application of advanceApplicationPlan) {
    const sourceBranchId = Number(application.advance.branchId);
    if (!Number.isInteger(sourceBranchId) || sourceBranchId <= 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "سلفة الموظف بلا فرع مصدر صالح.",
      });
    }
    const rows = advanceRecoveryByBranch.get(sourceBranchId) ?? [];
    rows.push(application);
    advanceRecoveryByBranch.set(sourceBranchId, rows);
  }
  const advanceBranchAmount = (
    rows: typeof advanceApplicationPlan | undefined,
  ) =>
    round2(
      (rows ?? []).reduce(
        (sum, application) => sum.plus(application.amount),
        money(0),
      ),
    );
  const localAdvanceRecovery = advanceBranchAmount(
    advanceRecoveryByBranch.get(input.branchId),
  );
  const transferredAdvanceRecovery = round2(
    totalAdvanceAssetRecovery.minus(localAdvanceRecovery),
  );
  let remainingAdvanceAtRecognition = round2(
    activeAdvanceBalance.minus(totalAdvanceAssetRecovery),
  );

  const [empLeaveRow] = await tx
    .select({
      annualLeaveBalance: employees.annualLeaveBalance,
      payType: employees.payType,
      salary: employees.salary,
      allowances: employees.allowances,
      dayRates: employees.dayRates,
      workSchedule: employees.workSchedule,
    })
    .from(employees)
    .where(eq(employees.id, input.employeeId))
    .limit(1);
  let deductedLeaveDays = new Decimal(0);
  if (empLeaveRow && input.breakdown.leaveCompensation.gt(0)) {
    const availableLeaveDays = new Decimal(
      empLeaveRow.annualLeaveBalance ?? 0,
    ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (availableLeaveDays.gt(0)) {
      const leaveCalc = calculateLeaveEncashment(empLeaveRow);
      deductedLeaveDays = leaveCalc.dailyWage.gt(0)
        ? Decimal.min(
            availableLeaveDays,
            input.breakdown.leaveCompensation
              .div(leaveCalc.dailyWage)
              .toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
          )
        : availableLeaveDays;
    }
  }

  const eosObligations = await tx
    .select()
    .from(payrollObligations)
    .where(
      and(
        eq(payrollObligations.employeeId, input.employeeId),
        eq(payrollObligations.kind, "EOS_PROVISION"),
        inArray(payrollObligations.status, ["OPEN", "PARTIAL"]),
      ),
    )
    .orderBy(asc(payrollObligations.dueDate), asc(payrollObligations.id))
    .for("update");
  const provisionAvailable = round2(
    eosObligations.reduce(
      (sum, row) => sum.plus(money(row.remainingAmount)),
      money(0),
    ),
  );
  const provisionConsumed = round2(
    Decimal.min(provisionAvailable, input.breakdown.eosBenefit),
  );
  const provisionReleased = round2(
    Decimal.max(provisionAvailable.minus(input.breakdown.eosBenefit), 0),
  );
  const expenseRecognized = round2(
    Decimal.max(input.breakdown.eosBenefit.minus(provisionAvailable), 0),
  );
  const provisionByBranch = new Map<number, typeof eosObligations>();
  for (const obligation of eosObligations) {
    // GLOBAL legacy/opening provisions have no branch ledger grain; the
    // explicit policy is to assign them to the employee's termination branch.
    const sourceBranchId = Number(obligation.branchIdSnapshot ?? input.branchId);
    if (!Number.isInteger(sourceBranchId) || sourceBranchId <= 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "مصدر مخصص نهاية الخدمة بلا فرع صالح.",
      });
    }
    const rows = provisionByBranch.get(sourceBranchId) ?? [];
    rows.push(obligation);
    provisionByBranch.set(sourceBranchId, rows);
  }
  const branchAmount = (rows: typeof eosObligations | undefined) =>
    round2(
      (rows ?? []).reduce(
        (sum, row) => sum.plus(money(row.remainingAmount)),
        money(0),
      ),
    );
  const localProvision = branchAmount(provisionByBranch.get(input.branchId));
  const transferredProvision = round2(provisionAvailable.minus(localProvision));
  const canonical = {
    version: 3,
    basis: "EXPLICIT_HUMAN_APPROVED_GROSS_TO_NET",
    terminationId: input.terminationId,
    employeeId: input.employeeId,
    branchId: input.branchId,
    lastDay: input.lastDay,
    earnedGrossWages: input.breakdown.earnedGrossWages.toFixed(2),
    wageReductions: input.breakdown.wageReductions.toFixed(2),
    advanceRecovery: input.breakdown.advanceRecovery.toFixed(2),
    penaltyRecovery: input.breakdown.penaltyRecovery.toFixed(2),
    commissionClawbackRecovery:
      input.breakdown.commissionClawbackRecovery.toFixed(2),
    advanceBackedClawback: advanceBackedClawback.toFixed(2),
    nonAdvanceOffset: nonAdvanceOffset.toFixed(2),
    incomeTax: input.breakdown.incomeTax.toFixed(2),
    employeeSocialSecurity:
      input.breakdown.employeeSocialSecurity.toFixed(2),
    employerSocialSecurity:
      input.breakdown.employerSocialSecurity.toFixed(2),
    earnedNetWages: input.breakdown.earnedNetWages.toFixed(2),
    leaveCompensation: input.breakdown.leaveCompensation.toFixed(2),
    deductedLeaveDays: deductedLeaveDays.toFixed(2),
    noticeCompensation: input.breakdown.noticeCompensation.toFixed(2),
    eosBenefit: input.breakdown.eosBenefit.toFixed(2),
    otherSettlement: input.breakdown.otherSettlement.toFixed(2),
    otherSettlementLabel: input.breakdown.otherSettlementLabel,
    evidenceNote,
    zeroAmountsAttested: input.zeroAmountsAttested,
    total: input.breakdown.total.toFixed(2),
    provisionAvailable: provisionAvailable.toFixed(2),
    provisionConsumed: provisionConsumed.toFixed(2),
    provisionReleased: provisionReleased.toFixed(2),
    expenseRecognized: expenseRecognized.toFixed(2),
    activeAdvanceBalance: activeAdvanceBalance.toFixed(2),
    remainingAdvanceAtRecognition: remainingAdvanceAtRecognition.toFixed(2),
    localAdvanceRecovery: localAdvanceRecovery.toFixed(2),
    transferredAdvanceRecovery: transferredAdvanceRecovery.toFixed(2),
    excessDebtHandling: effectiveExcessHandling,
    advanceSources: advanceApplicationPlan.map(({ advance, amount }) => ({
      id: Number(advance.id),
      sourceBranchId: Number(advance.branchId),
      amount: amount.toFixed(2),
    })),
    penaltySources: penaltyApplicationPlan.map(({ penalty, amount }) => ({
      id: penalty.id,
      decisionNumber: penalty.decisionNumber,
      amount: amount.toFixed(2),
    })),
    provisionSources: eosObligations.map((row) => ({
      id: Number(row.id),
      sourceKey: row.sourceKey,
      sourceBranchId: Number(row.branchIdSnapshot ?? input.branchId),
      amount: money(row.remainingAmount).toFixed(2),
    })),
  } as const;
  const snapshotHash = payrollHash(canonical);

  const createTerminationObligation = async (
    kind: "SALARY_NET" | "INCOME_TAX" | "SOCIAL_SECURITY",
    amount: Decimal,
  ): Promise<number | null> => {
    if (amount.lte(0)) return null;
    const result = await tx.insert(payrollObligations).values({
      runId: null,
      itemId: null,
      employeeId: input.employeeId,
      terminationId: input.terminationId,
      branchIdSnapshot: input.branchId,
      revisionNo: 0,
      kind,
      originalAmount: toDbMoney(amount),
      remainingAmount: toDbMoney(amount),
      dueDate: input.lastDay,
      status: "OPEN",
      sourceType: "TERMINATION",
      sourceKey: `TERMINATION:OBL:${input.terminationId}:${kind}`,
      authorityName: "تسوية نهاية الخدمة",
      authorityReference: `TERM-${input.terminationId}`,
    });
    return extractInsertId(result);
  };
  const obligationId = await createTerminationObligation(
    "SALARY_NET",
    input.breakdown.total,
  );
  await createTerminationObligation("INCOME_TAX", input.breakdown.incomeTax);
  await createTerminationObligation(
    "SOCIAL_SECURITY",
    round2(
      input.breakdown.employeeSocialSecurity.plus(
        input.breakdown.employerSocialSecurity,
      ),
    ),
  );

  let eventId: number | null = null;
  const hasRecognitionEffect =
    input.breakdown.shortTermExpense.gt(0) ||
    input.breakdown.employerSocialSecurity.gt(0) ||
    totalAdvanceAssetRecovery.gt(0) ||
    nonAdvanceOffset.gt(0) ||
    input.breakdown.incomeTax.gt(0) ||
    input.breakdown.employeeSocialSecurity.gt(0) ||
    input.breakdown.total.gt(0) ||
    input.breakdown.eosBenefit.gt(0) ||
    provisionAvailable.gt(0) ||
    effectiveExcessHandling === "WRITE_OFF_WITH_WAIVER";
  if (hasRecognitionEffect) {
    await assertPeriodOpen(tx, input.recognizedAt);
    // Clear each historical branch's provision in that same branch and move
    // it through inter-branch clearing. Its event owns only that branch's EOS
    // allocations, so reversal can reconstruct the exact branch snapshot.
    for (const [sourceBranchId, obligations] of Array.from(provisionByBranch.entries())) {
      if (sourceBranchId === input.branchId) continue;
      const transferred = branchAmount(obligations);
      if (transferred.lte(0)) continue;
      const transferPosting = terminationProvisionTransferPosting(transferred);
      const transferEvent = await postPayrollAccountingEvent(tx, {
        terminationId: input.terminationId,
        obligationId: null,
        branchId: sourceBranchId,
        revisionNo: 0,
        eventKind: "EOS_SETTLEMENT",
        sourceKey: `TERMINATION:EOS_TRANSFER:${input.terminationId}:BRANCH:${sourceBranchId}`,
        sourceHashPayload: {
          ...canonical,
          kind: "EOS_PROVISION_INTERBRANCH_TRANSFER",
          sourceBranchId,
          destinationBranchId: input.branchId,
          amount: transferred.toFixed(2),
        },
        occurredAt: input.recognizedAt,
        actorUserId: input.actorUserId,
        entryType: "ADJUST",
        amount: money(0),
        postingIntent: transferPosting.intent,
        postingSourceComponents: transferPosting.source,
        notes: `نقل مخصص نهاية خدمة موظف #${input.employeeId} من فرع ${sourceBranchId}`,
      });
      for (const obligation of obligations) {
        const applied = money(obligation.remainingAmount);
        if (applied.lte(0)) continue;
        await tx.insert(payrollObligationAllocations).values({
          obligationId: Number(obligation.id),
          accountingEventId: transferEvent.eventId,
          direction: "APPLY",
          amount: toDbMoney(applied),
          sourceKey: `TERMINATION:EOS_ALLOC:${input.terminationId}:${Number(obligation.id)}`,
          occurredAt: input.recognizedAt,
          createdBy: input.actorUserId,
        });
        await tx
          .update(payrollObligations)
          .set({ remainingAmount: "0.00", status: "SETTLED" })
          .where(eq(payrollObligations.id, Number(obligation.id)));
      }
    }
    for (const [sourceBranchId, applications] of Array.from(
      advanceRecoveryByBranch.entries(),
    )) {
      if (sourceBranchId === input.branchId) continue;
      const transferred = advanceBranchAmount(applications);
      if (transferred.lte(0)) continue;
      const transferPosting = terminationAdvanceTransferPosting(transferred);
      const transferEvent = await postPayrollAccountingEvent(tx, {
        terminationId: input.terminationId,
        obligationId: null,
        branchId: sourceBranchId,
        revisionNo: 0,
        eventKind: "EOS_SETTLEMENT",
        sourceKey: `TERMINATION:ADVANCE_TRANSFER:${input.terminationId}:BRANCH:${sourceBranchId}`,
        sourceHashPayload: {
          ...canonical,
          kind: "EMPLOYEE_ADVANCE_INTERBRANCH_TRANSFER",
          sourceBranchId,
          destinationBranchId: input.branchId,
          amount: transferred.toFixed(2),
        },
        occurredAt: input.recognizedAt,
        actorUserId: input.actorUserId,
        entryType: "ADJUST",
        amount: money(0),
        postingIntent: transferPosting.intent,
        postingSourceComponents: transferPosting.source,
        notes: `تسوية سلفة موظف #${input.employeeId} في فرعها الأصلي ${sourceBranchId}`,
      });
      for (const application of applications) {
        const currentRemaining = money(application.advance.remaining);
        await tx.insert(terminationAdvanceAllocations).values({
          terminationId: input.terminationId,
          advanceId: Number(application.advance.id),
          accountingEventId: transferEvent.eventId,
          direction: "APPLY",
          amount: toDbMoney(application.amount),
          sourceKey: `TERMINATION:ADVANCE:${input.terminationId}:${Number(application.advance.id)}`,
          occurredAt: input.recognizedAt,
          createdBy: input.actorUserId,
        });
        await tx
          .update(employeeAdvances)
          .set({
            remaining: toDbMoney(currentRemaining.minus(application.amount)),
            status: currentRemaining.eq(application.amount)
              ? "SETTLED"
              : "ACTIVE",
          })
          .where(eq(employeeAdvances.id, Number(application.advance.id)));
      }
    }
    const posting = terminationRecognitionPosting({
      shortTermExpense: input.breakdown.shortTermExpense,
      nonAdvanceOffset,
      localAdvanceRecovery,
      transferredAdvanceRecovery,
      incomeTax: input.breakdown.incomeTax,
      employeeSocialSecurity: input.breakdown.employeeSocialSecurity,
      employerSocialSecurity: input.breakdown.employerSocialSecurity,
      total: input.breakdown.total,
      localProvision,
      transferredProvision,
      provisionShortfall: expenseRecognized,
      provisionRelease: provisionReleased,
    });
    const event = await postPayrollAccountingEvent(tx, {
      terminationId: input.terminationId,
      obligationId,
      branchId: input.branchId,
      revisionNo: 0,
      eventKind: "EOS_SETTLEMENT",
      sourceKey: `TERMINATION:ACCRUAL:${input.terminationId}`,
      sourceHashPayload: canonical,
      occurredAt: input.recognizedAt,
      actorUserId: input.actorUserId,
      entryType: "ADJUST",
      amount: posting.amount,
      revenue: posting.revenue,
      postingIntent: posting.intent,
      postingSourceComponents: posting.source,
      notes: `إثبات استحقاق تسوية نهاية خدمة موظف #${input.employeeId}`,
    });
    eventId = event.eventId;
    for (const application of advanceRecoveryByBranch.get(input.branchId) ?? []) {
      const currentRemaining = money(application.advance.remaining);
      await tx.insert(terminationAdvanceAllocations).values({
        terminationId: input.terminationId,
        advanceId: Number(application.advance.id),
        accountingEventId: event.eventId,
        direction: "APPLY",
        amount: toDbMoney(application.amount),
        sourceKey: `TERMINATION:ADVANCE:${input.terminationId}:${Number(application.advance.id)}`,
        occurredAt: input.recognizedAt,
        createdBy: input.actorUserId,
      });
      await tx
        .update(employeeAdvances)
        .set({
          remaining: toDbMoney(currentRemaining.minus(application.amount)),
          status: currentRemaining.eq(application.amount)
            ? "SETTLED"
            : "ACTIVE",
        })
        .where(eq(employeeAdvances.id, Number(application.advance.id)));
    }
    for (const obligation of provisionByBranch.get(input.branchId) ?? []) {
      const applied = money(obligation.remainingAmount);
      if (applied.lte(0)) continue;
      await tx.insert(payrollObligationAllocations).values({
        obligationId: Number(obligation.id),
        accountingEventId: event.eventId,
        direction: "APPLY",
        amount: toDbMoney(applied),
        sourceKey: `TERMINATION:EOS_ALLOC:${input.terminationId}:${Number(obligation.id)}`,
        occurredAt: input.recognizedAt,
        createdBy: input.actorUserId,
      });
      await tx
        .update(payrollObligations)
        .set({ remainingAmount: "0.00", status: "SETTLED" })
        .where(eq(payrollObligations.id, Number(obligation.id)));
    }
  }

  const affectedPenaltyIds = new Set<number>();
  const appliedByPenaltyId = new Map<number, Decimal>();
  if (penaltyApplicationPlan.length > 0) {
    await tx.insert(payrollPenaltyAllocations).values(
      penaltyApplicationPlan.map(({ penalty, amount }) => {
        affectedPenaltyIds.add(penalty.id);
        appliedByPenaltyId.set(penalty.id, amount);
        return {
          penaltyId: penalty.id,
          runId: null,
          itemId: null,
          terminationId: input.terminationId,
          direction: "APPLY" as const,
          reversalOfId: null,
          amount: toDbMoney(amount),
          decisionNumberSnapshot: penalty.decisionNumber,
          decisionDateSnapshot: penalty.decisionDate,
        };
      }),
    );
  }

  let totalExcessWaived = money(0);
  if (effectiveExcessHandling === "WRITE_OFF_WITH_WAIVER") {
    const waivedAdvances: Array<{
      advanceId: number;
      branchId: number;
      waivedAmount: string;
    }> = [];
    for (const adv of classifiedAdvances) {
      const advId = Number(adv.id);
      const afterAlloc = remainingByAdvanceId.get(advId) ?? money(0);
      if (afterAlloc.lte(0)) continue;
      const advBranchId = Number(adv.branchId);
      const waiverSourceComponents: PostingSourceComponents = {
        roleDebits: { SALARIES: toDbMoney(afterAlloc) },
        roleCredits: { EMPLOYEE_ADVANCES: toDbMoney(afterAlloc) },
      };
      const waiverIntent = createPostingIntent(
        "ADJUST_PAYROLL_ACCRUAL",
        "ADJUST",
        [
          debitLine("SALARIES", afterAlloc),
          creditLine("EMPLOYEE_ADVANCES", afterAlloc),
        ],
        waiverSourceComponents,
      );
      await postEntry(tx, {
        entryType: "ADJUST",
        branchId: advBranchId,
        dedupeKey: `PAYROLL_RECEIVABLE_WAIVER:TERM:${input.terminationId}:${advId}`,
        amount: afterAlloc,
        entryDate: input.recognizedAt,
        notes: `إعفاء فائض ذمة موظف عند مخالصة نهاية الخدمة #${input.terminationId} (سلفة #${advId}): ${waiverReason}`.slice(
          0,
          255,
        ),
        createdBy: input.actorUserId,
        postingIntent: waiverIntent,
        postingSourceComponents: waiverSourceComponents,
      });
      await tx
        .update(employeeAdvances)
        .set({
          remaining: "0.00",
          status: "CANCELLED",
          cancelledAt: input.recognizedAt,
        })
        .where(eq(employeeAdvances.id, advId));
      remainingAdvanceAtRecognition = Decimal.max(
        0,
        round2(remainingAdvanceAtRecognition.minus(afterAlloc)),
      );
      totalExcessWaived = round2(totalExcessWaived.plus(afterAlloc));
      waivedAdvances.push({
        advanceId: advId,
        branchId: advBranchId,
        waivedAmount: toDbMoney(afterAlloc),
      });
    }

    const waivedPenalties: Array<{
      penaltyId: number;
      waivedDelta: string;
      priorWaivedAmount: string;
      priorWaivedById: number | null;
      priorWaivedAt: string | null;
      priorWaiverReason: string | null;
    }> = [];
    for (const pen of openPenalties) {
      const appliedPen = appliedByPenaltyId.get(pen.id) ?? money(0);
      const uncoveredPen = round2(pen.remaining.minus(appliedPen));
      if (uncoveredPen.lte(0)) continue;
      const newWaived = round2(pen.waivedAmount.plus(uncoveredPen));
      await tx
        .update(employeePenalties)
        .set({
          waivedAmount: toDbMoney(newWaived),
          waivedById: input.actorUserId,
          waivedAt: input.recognizedAt,
          waiverReason,
        })
        .where(eq(employeePenalties.id, pen.id));
      affectedPenaltyIds.add(pen.id);
      totalExcessWaived = round2(totalExcessWaived.plus(uncoveredPen));
      waivedPenalties.push({
        penaltyId: pen.id,
        waivedDelta: toDbMoney(uncoveredPen),
        priorWaivedAmount: toDbMoney(pen.waivedAmount),
        priorWaivedById: pen.priorWaivedById,
        priorWaivedAt: pen.priorWaivedAt ? pen.priorWaivedAt.toISOString() : null,
        priorWaiverReason: pen.priorWaiverReason,
      });
    }

    await logAuditTx(
      tx,
      { userId: input.actorUserId, branchId: input.branchId },
      {
        action: "termination.excessDebt.waive",
        entityType: "employeeTermination",
        entityId: input.terminationId,
        newValue: {
          version: 1,
          terminationId: input.terminationId,
          employeeId: input.employeeId,
          waiverReason,
          totalWaived: toDbMoney(totalExcessWaived),
          waivedAdvances,
          waivedPenalties,
        },
      },
    );
  }

  if (affectedPenaltyIds.size > 0) {
    await refreshPenaltyStatesTx(tx, Array.from(affectedPenaltyIds));
  }

  if (deductedLeaveDays.gt(0) && empLeaveRow) {
    const priorLeave = new Decimal(
      empLeaveRow.annualLeaveBalance ?? 0,
    ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const nextLeave = Decimal.max(0, round2(priorLeave.minus(deductedLeaveDays)));
    await tx
      .update(employees)
      .set({ annualLeaveBalance: toDbMoney(nextLeave) })
      .where(eq(employees.id, input.employeeId));
    await logAuditTx(
      tx,
      { userId: input.actorUserId, branchId: input.branchId },
      {
        action: "termination.leaveBalance.deduct",
        entityType: "employeeTermination",
        entityId: input.terminationId,
        newValue: {
          version: 1,
          employeeId: input.employeeId,
          deductedLeaveDays: deductedLeaveDays.toFixed(2),
          priorLeaveBalance: priorLeave.toFixed(2),
          nextLeaveBalance: nextLeave.toFixed(2),
        },
      },
    );
  }

  await tx
    .update(employeeTerminations)
    .set({
      settlementSnapshotHash: snapshotHash,
      eosProvisionAvailable: toDbMoney(provisionAvailable),
      eosProvisionConsumed: toDbMoney(provisionConsumed),
      eosProvisionReleased: toDbMoney(provisionReleased),
      eosExpenseRecognized: toDbMoney(expenseRecognized),
      remainingAdvanceAtRecognition: toDbMoney(
        remainingAdvanceAtRecognition,
      ),
      excessDebtHandling: effectiveExcessHandling,
      excessDebtWaivedAmount: toDbMoney(totalExcessWaived),
      recognizedAt: input.recognizedAt,
      recognizedBy: input.actorUserId,
      recognitionEventId: eventId,
    })
    .where(eq(employeeTerminations.id, input.terminationId));
  return {
    obligationId,
    eventId,
    snapshotHash,
    provisionAvailable: provisionAvailable.toFixed(2),
    provisionConsumed: provisionConsumed.toFixed(2),
    provisionReleased: provisionReleased.toFixed(2),
    expenseRecognized: expenseRecognized.toFixed(2),
    excessDebtHandling: effectiveExcessHandling,
    excessDebtWaivedAmount: toDbMoney(totalExcessWaived),
    deductedLeaveDays: deductedLeaveDays.toFixed(2),
  };
}

export async function settleTerminationVoucherTx(
  tx: Tx,
  input: {
    terminationId: number;
    employeeId: number;
    branchId: number;
    receiptId: number;
    amount: Decimal;
    paymentMethod: PayrollPaymentMethod;
    cashBucket?: "TREASURY" | "DRAWER" | null;
    actorUserId: number;
    occurredAt: Date;
    attempt: number;
    originReturnEventId: number | null;
    settlementSnapshotHash: string;
    expectedObligationId: number;
  },
): Promise<{ eventId: number; obligationId: number }> {
  const [termination] = await tx
    .select()
    .from(employeeTerminations)
    .where(eq(employeeTerminations.id, input.terminationId))
    .for("update")
    .limit(1);
  if (
    !termination ||
    termination.status !== "completed" ||
    !termination.recognizedAt ||
    termination.recognitionReversedAt ||
    Number(termination.employeeId) !== input.employeeId ||
    !money(termination.settlement).eq(input.amount) ||
    termination.settlementSnapshotHash !== input.settlementSnapshotHash ||
    !Number.isInteger(input.attempt) ||
    input.attempt <= 0
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "استحقاق تسوية نهاية الخدمة غير موجود أو تغيّر أو عُكس.",
    });
  }
  const [obligation] = await tx
    .select()
    .from(payrollObligations)
    .where(
      and(
        eq(payrollObligations.terminationId, input.terminationId),
        eq(payrollObligations.kind, "SALARY_NET"),
      ),
    )
    .for("update")
    .limit(1);
  if (
    !obligation ||
    Number(obligation.id) !== Number(input.expectedObligationId) ||
    Number(obligation.employeeId) !== input.employeeId ||
    Number(obligation.branchIdSnapshot) !== input.branchId ||
    !money(obligation.remainingAmount).eq(input.amount) ||
    !inArrayStatus(obligation.status, ["OPEN", "PARTIAL"])
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "التزام تسوية نهاية الخدمة غير مفتوح أو لا يطابق مبلغ الصرف.",
    });
  }
  const voucherAttempts = await tx
    .select({ id: receipts.id, approvalStatus: receipts.approvalStatus })
    .from(receipts)
    .where(
      like(receipts.referenceNumber, `TERM-SETTLEMENT-${input.terminationId}-%`),
    )
    .orderBy(asc(receipts.id))
    .for("update");
  const currentAttemptIndex = voucherAttempts.findIndex(
    (request) => Number(request.id) === Number(input.receiptId),
  );
  if (
    currentAttemptIndex < 0 ||
    currentAttemptIndex + 1 !== input.attempt ||
    currentAttemptIndex !== voucherAttempts.length - 1
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "طلب الصرف ليس المحاولة النظامية الأحدث لهذه التسوية.",
    });
  }
  const paymentHistory = await tx
    .select({
      id: payrollAccountingEvents.id,
      eventKind: payrollAccountingEvents.eventKind,
      reversalOfId: payrollAccountingEvents.reversalOfId,
    })
    .from(payrollAccountingEvents)
    .where(
      and(
        eq(payrollAccountingEvents.terminationId, input.terminationId),
        inArray(payrollAccountingEvents.eventKind, [
          "SALARY_PAYMENT",
          "SALARY_PAYMENT_RETURN",
        ]),
      ),
    )
    .orderBy(asc(payrollAccountingEvents.id))
    .for("update");
  const priorPayments = paymentHistory.filter(
    (event) => event.eventKind === "SALARY_PAYMENT",
  );
  const priorReturns = paymentHistory.filter(
    (event) => event.eventKind === "SALARY_PAYMENT_RETURN",
  );
  if (
    (input.attempt === 1 && (paymentHistory.length > 0 || input.originReturnEventId != null)) ||
    (input.originReturnEventId != null &&
      Number(priorReturns[priorReturns.length - 1]?.id) !== Number(input.originReturnEventId)) ||
    (priorReturns.length > 0 && input.originReturnEventId == null) ||
    priorReturns.length !== priorPayments.length
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "محاولة صرف التسوية لا تطابق تسلسل الصرف والإعادة المحفوظ.",
    });
  }
  const posting = payrollSettlementPosting({
    kind: "SALARY",
    direction: "OUT",
    paymentMethod: input.paymentMethod,
    cashBucket: input.cashBucket ?? (input.paymentMethod === "CASH" ? "TREASURY" : null),
    amount: input.amount,
  });
  const attempt = priorPayments.length + 1;
  const attemptSuffix = attempt === 1 ? "" : `:ATTEMPT:${attempt}`;
  const event = await postPayrollAccountingEvent(tx, {
    terminationId: input.terminationId,
    obligationId: Number(obligation.id),
    branchId: input.branchId,
    revisionNo: 0,
    eventKind: "SALARY_PAYMENT",
    receiptId: input.receiptId,
    sourceKey: `TERMINATION:PAYMENT:${input.terminationId}${attemptSuffix}`,
    sourceHashPayload: {
      version: 1,
      kind: "TERMINATION_PAYMENT",
      terminationId: input.terminationId,
      obligationSourceKey: obligation.sourceKey,
      amount: input.amount.toFixed(2),
      paymentMethod: input.paymentMethod,
      receiptId: input.receiptId,
      attempt,
    },
    occurredAt: input.occurredAt,
    actorUserId: input.actorUserId,
    entryType: posting.entryType,
    amount: input.amount,
    paymentMethod: input.paymentMethod,
    postingIntent: posting.intent,
    postingSourceComponents: posting.source,
    notes: `صرف تسوية نهاية خدمة موظف #${input.employeeId}`,
  });
  await tx.insert(payrollObligationAllocations).values({
    obligationId: Number(obligation.id),
    accountingEventId: event.eventId,
    direction: "APPLY",
    amount: toDbMoney(input.amount),
    sourceKey: `TERMINATION:PAYMENT_ALLOC:${input.terminationId}${attemptSuffix}`,
    occurredAt: input.occurredAt,
    createdBy: input.actorUserId,
  });
  await tx
    .update(payrollObligations)
    .set({ remainingAmount: "0.00", status: "SETTLED" })
    .where(eq(payrollObligations.id, Number(obligation.id)));
  return { eventId: event.eventId, obligationId: Number(obligation.id) };
}

function inArrayStatus<T extends string>(value: string, allowed: readonly T[]): value is T {
  return allowed.includes(value as T);
}

async function assertActiveOwner(
  tx: Tx,
  actor: TerminationActor,
  forbidden: Array<number | null | undefined>,
  operation: string,
) {
  const [row] = await tx
    .select({ id: users.id, isOwner: users.isOwner, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, actor.userId))
    .for("share")
    .limit(1);
  if (!row?.isActive || !row.isOwner) {
    throw new TRPCError({ code: "FORBIDDEN", message: `${operation}: يلزم مالك نشط.` });
  }
  const isSelfMaker = forbidden
    .filter((id): id is number => id != null)
    .map(Number)
    .includes(Number(row.id));
  if (isSelfMaker) {
    // فصل المهام عند وجود مالك نشط آخر، مع منع الباب المغلق في المنشآت ذات المالك النشط الوحيد
    const [otherActiveOwner] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.isOwner, true),
          eq(users.isActive, true),
          ne(users.id, Number(row.id)),
        ),
      )
      .for("share")
      .limit(1);
    if (otherActiveOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: `${operation}: يلزم مالك مستقل عن مُنشئ/مثبت التسوية`,
          why: "يوجد مالك نشط آخر في النظام فيلزم تطبيق فصل المهام بين المُنشئ والمعتمِد للعكس",
          doThis: "اطلب من المالك النشط الآخر تنفيذ عملية العكس",
        }),
      });
    }
  }
}

function terminationPaymentReturnHashPayload(input: {
  terminationId: number;
  originalEventId: number;
  amount: Decimal;
  paymentMethod: PayrollPaymentMethod;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
  referenceNumber: string | null;
  reversalDate: string;
  reason: string;
}) {
  return {
    version: 1,
    kind: "TERMINATION_PAYMENT_RETURN",
    terminationId: input.terminationId,
    originalEventId: input.originalEventId,
    amount: input.amount.toFixed(2),
    paymentMethod: input.paymentMethod,
    ...(input.cashBucket === "DRAWER"
      ? { cashBucket: "DRAWER" as const, shiftId: input.shiftId ?? null }
      : {}),
    referenceNumber: input.referenceNumber,
    reversalDate: input.reversalDate,
    reason: input.reason,
  } as const;
}

function terminationReissueClientRequestId(
  terminationId: number,
  attempt: number,
  reason: string,
) {
  const reasonFingerprint = payrollHash({
    version: 1,
    kind: "TERMINATION_PAYMENT_REISSUE",
    terminationId,
    attempt,
    reason,
  }).slice(0, 16);
  return `termination-settlement-reissue-${terminationId}-A${attempt}-${reasonFingerprint}`;
}

export async function reverseTerminationPayment(
  terminationId: number,
  actor: TerminationActor,
  input: {
    reason: string;
    paymentMethod: PayrollPaymentMethod;
    cashBucket?: "TREASURY" | "DRAWER" | null;
    shiftId?: number | null;
    referenceNumber?: string | null;
    cardLastFour?: string | null;
    reversalDate?: string | null;
  },
) {
  const reason = input.reason.trim();
  if (reason.length < 5) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "سبب عكس الصرف التفصيلي إلزامي." });
  }
  const evidence = assertTerminationPaymentMethod(
    input.paymentMethod,
    input.referenceNumber,
    input.cardLastFour,
  );
  const effectiveCashBucket =
    evidence.method === "CASH"
      ? (input.cashBucket ?? "TREASURY")
      : null;
  const reversalDate = input.reversalDate?.trim() || baghdadToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reversalDate) || reversalDate > baghdadToday()) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "تاريخ عكس الصرف غير صالح أو مستقبلي." });
  }
  return withTx(async (tx) => {
    // اعتماد الصرف يقفل cash source + users قبل termination/payroll rows.
    const [latestPaymentPreview] = await tx
      .select({
        eventKind: payrollAccountingEvents.eventKind,
        branchId: payrollObligations.branchIdSnapshot,
        amount: payrollObligations.originalAmount,
      })
      .from(payrollAccountingEvents)
      .leftJoin(
        payrollObligations,
        eq(payrollObligations.id, payrollAccountingEvents.obligationId),
      )
      .where(
        and(
          eq(payrollAccountingEvents.terminationId, terminationId),
          inArray(payrollAccountingEvents.eventKind, [
            "SALARY_PAYMENT",
            "SALARY_PAYMENT_RETURN",
          ]),
        ),
      )
      .orderBy(desc(payrollAccountingEvents.id))
      .limit(1);
    let prelockedCashBranchId: number | null = null;
    let resolvedRail: Awaited<ReturnType<typeof resolveEmployeeMoneyRailTx>> | null =
      null;
    if (
      latestPaymentPreview?.eventKind === "SALARY_PAYMENT" &&
      latestPaymentPreview.branchId != null
    ) {
      prelockedCashBranchId = Number(latestPaymentPreview.branchId);
      await lockBranchMonthCloseGate(tx, prelockedCashBranchId);
      resolvedRail = await resolveEmployeeMoneyRailTx(
        tx,
        {
          userId: actor.userId,
          branchId: actor.branchId,
          role: actor.role,
          isOwner: actor.isOwner,
        },
        {
          direction: "IN",
          branchId: prelockedCashBranchId,
          amount: latestPaymentPreview.amount ?? "1.00",
          paymentMethod: evidence.method,
          cashBucket: effectiveCashBucket,
          shiftId: effectiveCashBucket === "DRAWER" ? (input.shiftId ?? null) : null,
          referenceNumber: evidence.referenceNumber,
          cardLastFour: evidence.cardLastFour,
          allowAnyOpenBranchShiftForOwner: true,
          operation: "عكس صرف تسوية نهاية الخدمة",
          deferLiveCashCheck: true,
        },
      );
    }
    const [termination] = await tx
      .select()
      .from(employeeTerminations)
      .where(eq(employeeTerminations.id, terminationId))
      .for("update")
      .limit(1);
    if (!termination || termination.recognitionReversedAt) {
      throw new TRPCError({ code: "NOT_FOUND", message: "تسوية نهاية الخدمة غير متاحة للعكس." });
    }
    await assertActiveOwner(
      tx,
      actor,
      [termination.createdBy, termination.recognizedBy],
      "عكس صرف تسوية نهاية الخدمة",
    );
    const paymentHistory = await tx
      .select()
      .from(payrollAccountingEvents)
      .where(
        and(
          eq(payrollAccountingEvents.terminationId, terminationId),
          inArray(payrollAccountingEvents.eventKind, [
            "SALARY_PAYMENT",
            "SALARY_PAYMENT_RETURN",
          ]),
        ),
      )
      .orderBy(asc(payrollAccountingEvents.id))
      .for("update");
    const returnedPaymentIds = new Set(
      paymentHistory
        .filter((event) => event.eventKind === "SALARY_PAYMENT_RETURN")
        .map((event) => Number(event.reversalOfId)),
    );
    const paymentEvent = [...paymentHistory]
      .reverse()
      .find(
        (event) =>
          event.eventKind === "SALARY_PAYMENT" &&
          !returnedPaymentIds.has(Number(event.id)),
      );
    if (!paymentEvent?.receiptId || !paymentEvent.obligationId) {
      const latestReturn = [...paymentHistory]
        .reverse()
        .find((event) => event.eventKind === "SALARY_PAYMENT_RETURN");
      if (latestReturn?.receiptId) {
        const originalPayment = paymentHistory.find(
          (event) => Number(event.id) === Number(latestReturn.reversalOfId),
        );
        if (!originalPayment) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "حدث الصرف الأصلي المرتبط بإعادة المبلغ مفقود.",
          });
        }
        const [returnReceipt] = await tx
          .select({
            amount: receipts.amount,
            cashBucket: receipts.cashBucket,
            shiftId: receipts.shiftId,
          })
          .from(receipts)
          .where(eq(receipts.id, Number(latestReturn.receiptId)))
          .for("share")
          .limit(1);
        if (!returnReceipt) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "إيصال إعادة مبلغ التسوية مفقود.",
          });
        }
        await assertActiveOwner(
          tx,
          actor,
          [
            termination.createdBy,
            termination.recognizedBy,
            originalPayment.createdBy,
          ],
          "إعادة محاولة عكس صرف تسوية نهاية الخدمة",
        );
        const expectedReplayHash = payrollHash(
          terminationPaymentReturnHashPayload({
            terminationId,
            originalEventId: Number(originalPayment.id),
            amount: money(returnReceipt.amount),
            paymentMethod: evidence.method,
            cashBucket: effectiveCashBucket,
            shiftId:
              effectiveCashBucket === "DRAWER"
                ? (input.shiftId ?? (returnReceipt.shiftId != null ? Number(returnReceipt.shiftId) : null))
                : null,
            referenceNumber: evidence.storedReference,
            reversalDate,
            reason,
          }),
        );
        if (latestReturn.sourceHash !== expectedReplayHash) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "إعادة محاولة عكس الصرف لا تطابق السبب أو التاريخ أو وسيلة الإثبات المحفوظة.",
          });
        }
        return {
          terminationId,
          receiptId: Number(latestReturn.receiptId),
          eventId: Number(latestReturn.id),
          replayed: true,
          replacementVoucher: null,
        };
      }
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا يوجد صرف مثبت لهذه التسوية." });
    }
    await assertActiveOwner(
      tx,
      actor,
      [
        termination.createdBy,
        termination.recognizedBy,
        paymentEvent.createdBy,
      ],
      "عكس صرف تسوية نهاية الخدمة",
    );
    const [obligation] = await tx
      .select()
      .from(payrollObligations)
      .where(eq(payrollObligations.id, Number(paymentEvent.obligationId)))
      .for("update")
      .limit(1);
    const [applied] = await tx
      .select()
      .from(payrollObligationAllocations)
      .where(
        and(
          eq(payrollObligationAllocations.obligationId, Number(paymentEvent.obligationId)),
          eq(payrollObligationAllocations.accountingEventId, Number(paymentEvent.id)),
          eq(payrollObligationAllocations.direction, "APPLY"),
        ),
      )
      .for("update")
      .limit(1);
    if (!obligation || !applied || obligation.status !== "SETTLED" || money(obligation.remainingAmount).gt(0)) {
      throw new TRPCError({ code: "CONFLICT", message: "أثر الصرف أو تخصيصه لا يطابق الالتزام." });
    }
    const amount = money(applied.amount);
    const [employee] = await tx
      .select({
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
      })
      .from(employees)
      .where(eq(employees.id, Number(termination.employeeId)))
      .limit(1);
    const occurredAt = new Date(`${reversalDate}T12:00:00.000Z`);
    if (reversalDate < baghdadToday(new Date(paymentEvent.occurredAt))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "تاريخ إعادة المبلغ لا يجوز أن يسبق تاريخ الصرف الأصلي.",
      });
    }
    if (
      !resolvedRail ||
      prelockedCashBranchId !== Number(obligation.branchIdSnapshot)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تغيّر مصدر صرف تسوية نهاية الخدمة أثناء القفل؛ أعد المحاولة",
      });
    }
    await resolvedRail.assertCashOutReadyTx(amount);
    const receiptResult = await tx.insert(receipts).values({
      branchId: Number(obligation.branchIdSnapshot),
      shiftId: resolvedRail.shiftId,
      cashBucket: resolvedRail.cashBucket,
      direction: "IN",
      amount: toDbMoney(amount),
      paymentMethod: resolvedRail.paymentMethod,
      referenceNumber:
        resolvedRail.referenceNumber ?? `TERM-RETURN-${terminationId}`,
      cardLastFour: resolvedRail.cardLastFour,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: actor.userId,
      approvedAt: occurredAt,
      partyType: "OTHER",
      counterpartyName: employee ? fullEmployeeName(employee) : `موظف #${termination.employeeId}`,
      voucherDate: new Date(`${reversalDate}T00:00:00.000Z`),
      description: `إعادة مبلغ تسوية نهاية خدمة #${terminationId} — ${reason}`,
      createdBy: actor.userId,
    });
    const receiptId = extractInsertId(receiptResult);
    const posting = payrollSettlementPosting({
      kind: "SALARY",
      direction: "IN",
      paymentMethod: resolvedRail.paymentMethod,
      cashBucket: resolvedRail.cashBucket,
      amount,
    });
    const returnHashPayload = terminationPaymentReturnHashPayload({
      terminationId,
      originalEventId: Number(paymentEvent.id),
      amount,
      paymentMethod: resolvedRail.paymentMethod,
      cashBucket: resolvedRail.cashBucket,
      shiftId: resolvedRail.shiftId,
      referenceNumber: evidence.storedReference,
      reversalDate,
      reason,
    });
    const event = await postPayrollAccountingEvent(tx, {
      terminationId,
      obligationId: Number(obligation.id),
      branchId: Number(obligation.branchIdSnapshot),
      revisionNo: 0,
      eventKind: "SALARY_PAYMENT_RETURN",
      receiptId,
      reversalOfId: Number(paymentEvent.id),
      sourceKey: `TERMINATION:PAYMENT_RETURN:${terminationId}:EVENT:${Number(paymentEvent.id)}`,
      sourceHashPayload: returnHashPayload,
      occurredAt,
      actorUserId: actor.userId,
      entryType: posting.entryType,
      amount,
      paymentMethod: evidence.method,
      postingIntent: posting.intent,
      postingSourceComponents: posting.source,
      notes: `عكس صرف تسوية نهاية خدمة #${terminationId} — ${reason}`,
    });
    await tx.insert(payrollObligationAllocations).values({
      obligationId: Number(obligation.id),
      accountingEventId: event.eventId,
      direction: "REVERSE",
      amount: toDbMoney(amount),
      reversalOfId: Number(applied.id),
      sourceKey: `TERMINATION:PAYMENT_RETURN_ALLOC:${terminationId}:EVENT:${Number(paymentEvent.id)}`,
      occurredAt,
      createdBy: actor.userId,
    });
    await tx
      .update(payrollObligations)
      .set({ remainingAmount: toDbMoney(amount), status: "OPEN" })
      .where(eq(payrollObligations.id, Number(obligation.id)));
    await tx
      .update(employeeTerminations)
      .set({
        paymentReversedAt: occurredAt,
        paymentReversedBy: actor.userId,
        paymentReversalReason: reason,
      })
      .where(eq(employeeTerminations.id, terminationId));
    return {
      terminationId,
      receiptId,
      eventId: event.eventId,
      replayed: false,
      // إعادة المبلغ تفتح الالتزام فقط. إعادة الصرف قرار مستقل عبر
      // reissueTerminationPayment؛ وإلا كان اعتماد المالك التلقائي يعيد دفع
      // المبلغ داخل عملية الإرجاع نفسها ويمنع مسار تصحيح الاستحقاق.
      replacementVoucher: null,
    };
  });
}

/**
 * Re-issues only the payment request for an already recognized, still-open
 * termination obligation. Recognition is never repeated. This is the governed
 * escape hatch after a returned or rejected payment. An active owner request is
 * approved immediately by the global owner policy.
 */
export interface ReissueTerminationPaymentOverride {
  paymentMethod?: "CASH" | "CARD" | "TRANSFER" | "WALLET";
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
  cardLastFour?: string | null;
  referenceNumber?: string | null;
}

export async function reissueTerminationPayment(
  terminationId: number,
  actor: TerminationActor,
  reasonInput: string,
  payoutOverride?: ReissueTerminationPaymentOverride,
) {
  const reason = reasonInput.trim();
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب إعادة إصدار طلب الصرف مطلوب",
        why: "إعادة إصدار صرف تسوية نهاية الخدمة تتطلب سبباً تدقيقياً واضحاً (5 أحرف على الأقل)",
        doThis: "أدخل سبب إعادة الإصدار ثم أعد المحاولة",
      }),
    });
  }
  return withTx(async (tx) => {
    const [reissuePreview] = await tx
      .select({
        settlementPaymentMethod: employeeTerminations.settlementPaymentMethod,
        settlementCashBucket: employeeTerminations.settlementCashBucket,
        settlementShiftId: employeeTerminations.settlementShiftId,
        branchId: payrollObligations.branchIdSnapshot,
      })
      .from(employeeTerminations)
      .leftJoin(
        payrollObligations,
        and(
          eq(payrollObligations.terminationId, employeeTerminations.id),
          eq(payrollObligations.kind, "SALARY_NET"),
        ),
      )
      .where(eq(employeeTerminations.id, terminationId))
      .limit(1);
    const effectivePreviewMethod =
      payoutOverride?.paymentMethod ?? reissuePreview?.settlementPaymentMethod;
    const effectivePreviewBucket =
      effectivePreviewMethod === "CASH"
        ? (payoutOverride?.cashBucket ??
            (reissuePreview?.settlementCashBucket === "DRAWER"
              ? "DRAWER"
              : "TREASURY"))
        : null;
    const effectivePreviewShiftId =
      effectivePreviewMethod === "CASH" && effectivePreviewBucket === "DRAWER"
        ? (payoutOverride?.shiftId ??
            (reissuePreview?.settlementShiftId != null
              ? Number(reissuePreview.settlementShiftId)
              : null))
        : null;
    const prelockedTreasurySources: LockedCashSource[] = [];
    const prelockedDrawerSources: LockedCashSource[] = [];
    let prelockedGateBranchId: number | undefined;
    if (
      reissuePreview?.branchId != null &&
      Number.isInteger(Number(reissuePreview.branchId)) &&
      Number(reissuePreview.branchId) > 0
    ) {
      prelockedGateBranchId = Number(reissuePreview.branchId);
      await lockBranchMonthCloseGate(tx, prelockedGateBranchId);
      if (effectivePreviewMethod === "CASH") {
        if (effectivePreviewBucket === "DRAWER") {
          const shiftId =
            effectivePreviewShiftId != null
              ? Number(effectivePreviewShiftId)
              : await openShiftIdTx(tx, actor.userId, prelockedGateBranchId);
          if (shiftId != null) {
            const [shiftRow] = await tx
              .select({ id: shifts.id, status: shifts.status, branchId: shifts.branchId })
              .from(shifts)
              .where(eq(shifts.id, shiftId))
              .for("update")
              .limit(1);
            if (
              !shiftRow ||
              shiftRow.status !== "OPEN" ||
              Number(shiftRow.branchId) !== prelockedGateBranchId
            ) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: appErrorMessage({
                  what: "لا يمكن إعادة إصدار الصرف على وردية مغلقة",
                  why: `الوردية المثبتة (#${shiftId}) أُغلقت أو لا تتبع فرع التسوية، ولا يجوز تبديل مصدر النقد صامتاً`,
                  doThis: "اختر صراحةً في نافذة إعادة الإصدار خزينة الفرع الإدارية أو وردية مفتوحة حالياً أو طريقة دفع بديلة",
                }),
              });
            }
            const lockedDrawer = await lockCashSourceForUpdate(tx, {
              branchId: prelockedGateBranchId,
              cashBucket: "DRAWER",
              shiftId,
            });
            prelockedDrawerSources.push(lockedDrawer);
          } else {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "لا توجد وردية مفتوحة محددة للصرف من الدرج",
                why: "طلب إعادة الإصدار محدد على درج الوردية دون وجود وردية مفتوحة صالحة",
                doThis: "اختر وردية مفتوحة في الفرع أو حوّل مصدر الصرف صراحةً إلى خزينة الفرع",
              }),
            });
          }
        } else {
          const lockedTreasury = await lockCashSourceForUpdate(tx, {
            branchId: prelockedGateBranchId,
            cashBucket: "TREASURY",
            shiftId: null,
          });
          prelockedTreasurySources.push(lockedTreasury);
        }
      }
    }
    const [termination] = await tx
      .select()
      .from(employeeTerminations)
      .where(eq(employeeTerminations.id, terminationId))
      .for("update")
      .limit(1);
    if (
      !termination?.recognizedAt ||
      !termination.settlementSnapshotHash ||
      termination.recognitionReversedAt ||
      money(termination.settlement).lte(0)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "استحقاق نهاية الخدمة غير مثبت أو عُكس ولا يمكن إعادة إصدار صرفه.",
      });
    }
    await assertActiveOwner(
      tx,
      actor,
      [],
      "إعادة إصدار طلب صرف تسوية نهاية الخدمة",
    );
    const [obligation] = await tx
      .select()
      .from(payrollObligations)
      .where(
        and(
          eq(payrollObligations.terminationId, terminationId),
          eq(payrollObligations.kind, "SALARY_NET"),
        ),
      )
      .for("update")
      .limit(1);
    if (
      !obligation ||
      obligation.status !== "OPEN" ||
      !money(obligation.remainingAmount).eq(obligation.originalAmount)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "التزام التسوية ليس مفتوحاً بالكامل؛ لا يمكن إصدار طلب صرف آخر.",
      });
    }
    const requests = await tx
      .select({
        id: receipts.id,
        voucherNumber: receipts.voucherNumber,
        approvalStatus: receipts.approvalStatus,
        description: receipts.description,
      })
      .from(receipts)
      .where(like(receipts.referenceNumber, `TERM-SETTLEMENT-${terminationId}-%`))
      .orderBy(asc(receipts.id))
      .for("update");
    const pending = requests.find(
      (request) => request.approvalStatus === "PENDING_APPROVAL",
    );
    if (pending?.voucherNumber) {
      const pendingAttempt =
        requests.findIndex(
          (request) => Number(request.id) === Number(pending.id),
        ) + 1;
      if (
        pending.description !==
        `إعادة إصدار صرف تسوية نهاية خدمة #${terminationId} — ${reason}`
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "يوجد طلب صرف معلّق؛ إعادة المحاولة لا تطابق سبب إعادة الإصدار المحفوظ.",
        });
      }
      return {
        terminationId,
        receiptId: Number(pending.id),
        voucherNumber: pending.voucherNumber,
        attempt: pendingAttempt,
        replayed: true,
      };
    }
    const attempt = requests.length + 1;
    const rawMethod =
      payoutOverride?.paymentMethod ?? termination.settlementPaymentMethod;
    const rawRef =
      payoutOverride?.paymentMethod != null
        ? (payoutOverride.paymentMethod === "CASH"
            ? null
            : (payoutOverride.referenceNumber?.trim() ||
                payoutOverride.cardLastFour?.trim() ||
                null))
        : termination.settlementPaymentReference;
    const payment = assertTerminationPaymentMethod(rawMethod, rawRef);
    const resolvedCashBucket: "TREASURY" | "DRAWER" | null =
      payment.method === "CASH"
        ? (payoutOverride?.cashBucket ??
            (termination.settlementCashBucket === "DRAWER"
              ? "DRAWER"
              : "TREASURY"))
        : null;
    const resolvedShiftId: number | null =
      payment.method === "CASH" && resolvedCashBucket === "DRAWER"
        ? (payoutOverride?.shiftId ??
            (termination.settlementShiftId != null
              ? Number(termination.settlementShiftId)
              : (prelockedDrawerSources[0]?.shiftId ?? null)))
        : null;

    if (payoutOverride?.paymentMethod != null || payoutOverride?.cashBucket !== undefined || payoutOverride?.shiftId !== undefined) {
      await tx
        .update(employeeTerminations)
        .set({
          settlementPaymentMethod: payment.method,
          settlementPaymentReference: payment.storedReference,
          settlementCashBucket: resolvedCashBucket,
          settlementShiftId: resolvedShiftId,
        })
        .where(eq(employeeTerminations.id, terminationId));
    }
    const [employee] = await tx
      .select({
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
      })
      .from(employees)
      .where(eq(employees.id, Number(termination.employeeId)))
      .limit(1);
    const [latestReturn] = await tx
      .select({ id: payrollAccountingEvents.id })
      .from(payrollAccountingEvents)
      .where(
        and(
          eq(payrollAccountingEvents.terminationId, terminationId),
          eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT_RETURN"),
        ),
      )
      .orderBy(desc(payrollAccountingEvents.id))
      .for("update")
      .limit(1);
    const originReturnEventId = latestReturn ? Number(latestReturn.id) : null;
    const request = await createSystemPaymentRequestTx(
      tx,
      {
        branchId: Number(obligation.branchIdSnapshot),
        amount: toDbMoney(obligation.remainingAmount),
        paymentMethod: payment.method,
        partyType: "OTHER",
        counterpartyName: employee
          ? fullEmployeeName(employee)
          : `موظف #${termination.employeeId}`,
        description: `إعادة إصدار صرف تسوية نهاية خدمة #${terminationId} — ${reason}`,
        referenceNumber: originReturnEventId == null
          ? `TERM-SETTLEMENT-${terminationId}-A${attempt}`
          : `TERM-SETTLEMENT-${terminationId}-REPAY-${originReturnEventId}-A${attempt}`,
        cardLastFour: payment.cardLastFour,
        voucherDate: baghdadToday(),
        clientRequestId: terminationReissueClientRequestId(
          terminationId,
          attempt,
          reason,
        ),
      },
      { ...actor, branchId: Number(obligation.branchIdSnapshot) },
      {
        kind: "TERMINATION_SETTLEMENT",
        terminationId,
        employeeId: Number(termination.employeeId),
        expectedAmount: toDbMoney(obligation.remainingAmount),
        attempt,
        originReturnEventId,
        paymentEvidenceReference: payment.storedReference,
        settlementSnapshotHash: termination.settlementSnapshotHash,
        obligationId: Number(obligation.id),
        cashBucket: resolvedCashBucket,
        shiftId: resolvedShiftId,
      },
      prelockedGateBranchId === Number(obligation.branchIdSnapshot)
        ? {
            prelockedContext: {
              monthCloseGateBranchId: prelockedGateBranchId,
              treasuryCashSources: prelockedTreasurySources,
              drawerCashSources: prelockedDrawerSources,
            },
          }
        : undefined,
    );
    return {
      terminationId,
      receiptId: request.receiptId,
      voucherNumber: request.voucherNumber,
      attempt,
      replayed: false,
    };
  });
}

export async function reverseTerminationRecognition(
  terminationId: number,
  actor: TerminationActor,
  reasonInput: string,
) {
  const reason = reasonInput.trim();
  if (reason.length < 5) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "سبب عكس الاستحقاق التفصيلي إلزامي." });
  }
  return withTx(async (tx) => {
    const [termPreview] = await tx
      .select({
        employeeId: employeeTerminations.employeeId,
        createdBy: employeeTerminations.createdBy,
        recognizedBy: employeeTerminations.recognizedBy,
      })
      .from(employeeTerminations)
      .where(eq(employeeTerminations.id, terminationId))
      .limit(1);
    if (termPreview) {
      await assertActiveOwner(
        tx,
        actor,
        [termPreview.createdBy, termPreview.recognizedBy],
        "عكس استحقاق تسوية نهاية الخدمة",
      );
      await tx
        .select({ id: employees.id })
        .from(employees)
        .where(eq(employees.id, Number(termPreview.employeeId)))
        .for("update")
        .limit(1);
    }
    const [termination] = await tx
      .select()
      .from(employeeTerminations)
      .where(eq(employeeTerminations.id, terminationId))
      .for("update")
      .limit(1);
    if (!termination?.recognizedAt || !termination.settlementSnapshotHash) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا يوجد استحقاق مثبت لعكسه." });
    }
    if (!termPreview || Number(termPreview.employeeId) !== Number(termination.employeeId)) {
      await assertActiveOwner(
        tx,
        actor,
        [termination.createdBy, termination.recognizedBy],
        "عكس استحقاق تسوية نهاية الخدمة",
      );
    }
    if (termination.recognitionReversedAt && termination.recognitionReversalEventId) {
      const [reversalEvent] = await tx
        .select()
        .from(payrollAccountingEvents)
        .where(
          eq(
            payrollAccountingEvents.id,
            Number(termination.recognitionReversalEventId),
          ),
        )
        .for("share")
        .limit(1);
      if (!reversalEvent?.reversalOfId) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "حدث عكس الاستحقاق المحفوظ غير مكتمل.",
        });
      }
      const originalAllocations = await tx
        .select({ amount: payrollObligationAllocations.amount })
        .from(payrollObligationAllocations)
        .where(
          and(
            eq(
              payrollObligationAllocations.accountingEventId,
              Number(reversalEvent.reversalOfId),
            ),
            eq(payrollObligationAllocations.direction, "APPLY"),
          ),
        );
      const allocatedProvision = round2(
        originalAllocations.reduce(
          (sum, allocation) => sum.plus(money(allocation.amount)),
          money(0),
        ),
      );
      const expectedReplayHash = payrollHash({
        version: 1,
        kind: "TERMINATION_ACCRUAL_REVERSAL",
        terminationId,
        recognitionEventId: Number(reversalEvent.reversalOfId),
        settlementSnapshotHash: termination.settlementSnapshotHash,
        amount: allocatedProvision.toFixed(2),
        reason,
      });
      if (
        termination.recognitionReversalReason !== reason ||
        reversalEvent.sourceHash !== expectedReplayHash
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "إعادة محاولة عكس الاستحقاق لا تطابق السبب المحفوظ.",
        });
      }
      return {
        terminationId,
        eventId: Number(termination.recognitionReversalEventId),
        replayed: true,
      };
    }
    const [pendingVoucher] = await tx
      .select({ id: receipts.id })
      .from(receipts)
      .where(
        and(
          like(receipts.referenceNumber, `TERM-SETTLEMENT-${terminationId}-%`),
          eq(receipts.approvalStatus, "PENDING_APPROVAL"),
        ),
      )
      .for("update")
      .limit(1);
    if (pendingVoucher) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "ارفض طلب صرف التسوية المعلّق قبل عكس الاستحقاق.",
      });
    }
    const recognitionEvents = await tx
      .select()
      .from(payrollAccountingEvents)
      .where(
        and(
          eq(payrollAccountingEvents.terminationId, terminationId),
          eq(payrollAccountingEvents.eventKind, "EOS_SETTLEMENT"),
        ),
      )
      .orderBy(asc(payrollAccountingEvents.id))
      .for("update");
    const settlementObligations = await tx
      .select()
      .from(payrollObligations)
      .where(
        and(
          eq(payrollObligations.terminationId, terminationId),
          inArray(payrollObligations.kind, [
            "SALARY_NET",
            "INCOME_TAX",
            "SOCIAL_SECURITY",
          ]),
        ),
      )
      .orderBy(asc(payrollObligations.id))
      .for("update");
    const salaryObligation = settlementObligations.find(
      (obligation) => obligation.kind === "SALARY_NET",
    );
    if (
      settlementObligations.some(
        (obligation) =>
          !money(obligation.remainingAmount).eq(obligation.originalAmount) ||
          obligation.status !== "OPEN",
      )
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "أعد مبلغ الصرف أولاً ثم اعكس إثبات الاستحقاق.",
      });
    }
    const shortTermExpense = money(termination.earnedGrossWages)
      .minus(money(termination.wageReductions))
      .plus(money(termination.leaveCompensation))
      .plus(money(termination.noticeCompensation))
      .plus(money(termination.otherSettlement));
    const total = money(termination.settlement);
    const advanceRecovery = money(termination.advanceRecovery);
    const penaltyRecovery = money(termination.penaltyRecovery);
    const commissionClawbackRecovery = money(
      termination.commissionClawbackRecovery,
    );
    const incomeTax = money(termination.incomeTax);
    const employeeSocialSecurity = money(termination.employeeSocialSecurity);
    const employerSocialSecurity = money(termination.employerSocialSecurity);
    const provisionAvailable = money(termination.eosProvisionAvailable);
    const expenseRecognized = money(termination.eosExpenseRecognized);
    const provisionReleased = money(termination.eosProvisionReleased);
    const mainRecognitionEvent = recognitionEvents.find(
      (event) => Number(event.id) === Number(termination.recognitionEventId),
    );
    if ((total.gt(0) || provisionAvailable.gt(0)) && !mainRecognitionEvent) {
      throw new TRPCError({ code: "CONFLICT", message: "حدث إثبات الاستحقاق مفقود." });
    }

    // Read optional waiver & leave-deduction audit records before locking subledgers.
    const termAuditRows = await tx
      .select({
        action: auditLogs.action,
        newValue: auditLogs.newValue,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.entityType, "employeeTermination"),
          eq(auditLogs.entityId, String(terminationId)),
          inArray(auditLogs.action, [
            "termination.excessDebt.waive",
            "termination.leaveBalance.deduct",
          ]),
        ),
      )
      .orderBy(asc(auditLogs.id));
    const parseAuditObj = (raw: unknown): Record<string, unknown> | null => {
      let val = raw;
      if (typeof val === "string") {
        try {
          val = JSON.parse(val);
        } catch {
          return null;
        }
      }
      return val && typeof val === "object"
        ? (val as Record<string, unknown>)
        : null;
    };
    const waiveAudit = parseAuditObj(
      termAuditRows.find((r) => r.action === "termination.excessDebt.waive")
        ?.newValue,
    );
    const waivedAdvances = Array.isArray(waiveAudit?.waivedAdvances)
      ? (waiveAudit.waivedAdvances as Array<{
          advanceId: number;
          branchId: number;
          waivedAmount: string;
        }>)
      : [];
    const waivedPenalties = Array.isArray(waiveAudit?.waivedPenalties)
      ? (waiveAudit.waivedPenalties as Array<{
          penaltyId: number;
          waivedDelta: string;
          priorWaivedAmount: string;
          priorWaivedById: number | null;
          priorWaivedAt: string | null;
          priorWaiverReason: string | null;
        }>)
      : [];
    const leaveAudit = parseAuditObj(
      termAuditRows.find((r) => r.action === "termination.leaveBalance.deduct")
        ?.newValue,
    );
    const deductedLeaveDays = money(
      typeof leaveAudit?.deductedLeaveDays === "string"
        ? leaveAudit.deductedLeaveDays
        : 0,
    );
    const hasWaiverEffect =
      termination.excessDebtHandling === "WRITE_OFF_WITH_WAIVER" ||
      money(termination.excessDebtWaivedAmount ?? 0).gt(0) ||
      waivedAdvances.length > 0 ||
      waivedPenalties.length > 0;
    if (!mainRecognitionEvent && !hasWaiverEffect && deductedLeaveDays.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يحمل الإجراء أثراً مالياً يمكن عكسه.",
      });
    }
    const occurredAt = mainRecognitionEvent
      ? new Date(mainRecognitionEvent.occurredAt)
      : termination.recognizedAt
        ? new Date(termination.recognizedAt)
        : new Date(`${String(termination.lastDay).slice(0, 10)}T12:00:00.000Z`);
    await assertPeriodOpen(tx, occurredAt);

    // Discover the immutable APPLY rows without locking their ledger first.
    // Every advance consumer/canceller must lock employeeAdvances (ascending
    // id) before terminationAdvanceAllocations, otherwise voucher cancellation
    // and recognition reversal can deadlock in opposite directions.
    const advanceApplicationPreview = await tx
      .select({
        id: terminationAdvanceAllocations.id,
        advanceId: terminationAdvanceAllocations.advanceId,
      })
      .from(terminationAdvanceAllocations)
      .where(
        and(
          eq(terminationAdvanceAllocations.terminationId, terminationId),
          eq(terminationAdvanceAllocations.direction, "APPLY"),
        ),
      )
      .orderBy(
        asc(terminationAdvanceAllocations.advanceId),
        asc(terminationAdvanceAllocations.id),
      );
    const advanceIds = Array.from(
      new Set([
        ...advanceApplicationPreview.map((application) =>
          Number(application.advanceId),
        ),
        ...waivedAdvances.map((w) => Number(w.advanceId)),
      ]),
    ).sort((left, right) => left - right);
    const lockedTerminationAdvances = advanceIds.length > 0
      ? await tx
          .select()
          .from(employeeAdvances)
          .where(inArray(employeeAdvances.id, advanceIds))
          .orderBy(asc(employeeAdvances.id))
          .for("update")
      : [];
    const lockedAdvanceById = new Map(
      lockedTerminationAdvances.map((advance) => [Number(advance.id), advance]),
    );
    const restoredAdvanceBalanceById = new Map(
      lockedTerminationAdvances.map((advance) => [
        Number(advance.id),
        money(advance.remaining),
      ]),
    );
    const advanceApplications = await tx
      .select()
      .from(terminationAdvanceAllocations)
      .where(
        and(
          eq(terminationAdvanceAllocations.terminationId, terminationId),
          eq(terminationAdvanceAllocations.direction, "APPLY"),
        ),
      )
      .orderBy(
        asc(terminationAdvanceAllocations.advanceId),
        asc(terminationAdvanceAllocations.id),
      )
      .for("update");
    const previewFingerprint = advanceApplicationPreview
      .map(
        (application) =>
          `${Number(application.id)}:${Number(application.advanceId)}`,
      )
      .join("|");
    const lockedFingerprint = advanceApplications
      .map(
        (application) =>
          `${Number(application.id)}:${Number(application.advanceId)}`,
      )
      .join("|");
    if (
      lockedTerminationAdvances.length !== advanceIds.length ||
      previewFingerprint !== lockedFingerprint
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تعذّر تثبيت السلف وتخصيصات تسوية نهاية الخدمة أثناء العكس؛ أعد المحاولة.",
      });
    }

    // Reverse any excess-debt advance waivers before restoring APPLY allocations.
    for (const wAdv of waivedAdvances) {
      const advId = Number(wAdv.advanceId);
      const waiverAmt = round2(money(wAdv.waivedAmount));
      if (waiverAmt.lte(0)) continue;
      const lockedAdv = lockedAdvanceById.get(advId);
      if (!lockedAdv) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "سجل السلفة المعفاة مفقود أثناء عكس استحقاق المخالصة.",
        });
      }
      const curRem = restoredAdvanceBalanceById.get(advId) ?? money(0);
      const nextRem = round2(curRem.plus(waiverAmt));
      if (nextRem.gt(lockedAdv.amount)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "رصيد السلفة المعفاة تغيّر بعد التسوية؛ أوقف العكس.",
        });
      }
      const revWaiverSource: PostingSourceComponents = {
        roleDebits: { EMPLOYEE_ADVANCES: toDbMoney(waiverAmt) },
        roleCredits: { SALARIES: toDbMoney(waiverAmt) },
      };
      const revWaiverIntent = createPostingIntent(
        "ADJUST_PAYROLL_ACCRUAL_REVERSAL",
        "ADJUST",
        [
          debitLine("EMPLOYEE_ADVANCES", waiverAmt),
          creditLine("SALARIES", waiverAmt),
        ],
        revWaiverSource,
      );
      await postEntry(tx, {
        entryType: "ADJUST",
        branchId: Number(wAdv.branchId),
        dedupeKey: `PAYROLL_RECEIVABLE_WAIVER_REV:TERM:${terminationId}:${advId}`,
        amount: waiverAmt.neg(),
        entryDate: occurredAt,
        notes: `عكس إعفاء فائض ذمة مخالصة نهاية الخدمة #${terminationId} (سلفة #${advId}): ${reason}`.slice(
          0,
          255,
        ),
        createdBy: actor.userId,
        postingIntent: revWaiverIntent,
        postingSourceComponents: revWaiverSource,
      });
      await tx
        .update(employeeAdvances)
        .set({
          remaining: toDbMoney(nextRem),
          status: "ACTIVE",
          cancelledAt: null,
        })
        .where(eq(employeeAdvances.id, advId));
      restoredAdvanceBalanceById.set(advId, nextRem);
    }

    const totalAdvanceAssetRecovery = round2(
      advanceApplications.reduce(
        (sum, application) => sum.plus(money(application.amount)),
        money(0),
      ),
    );
    const localAdvanceRecovery = round2(
      advanceApplications
        .filter(
          (application) =>
            mainRecognitionEvent != null &&
            Number(application.accountingEventId) ===
              Number(mainRecognitionEvent.id),
        )
        .reduce(
          (sum, application) => sum.plus(money(application.amount)),
          money(0),
        ),
    );
    const transferredAdvanceRecovery = round2(
      totalAdvanceAssetRecovery.minus(localAdvanceRecovery),
    );
    const advanceBackedClawback = Decimal.max(
      0,
      round2(totalAdvanceAssetRecovery.minus(advanceRecovery)),
    );
    const unmaterializedClawback = Decimal.max(
      0,
      round2(commissionClawbackRecovery.minus(advanceBackedClawback)),
    );
    const nonAdvanceOffset = round2(
      penaltyRecovery.plus(unmaterializedClawback),
    );
    let reversalEventId: number | null = null;
    for (const originalEvent of recognitionEvents) {
      const eosApplications = await tx
        .select()
        .from(payrollObligationAllocations)
        .where(
          and(
            eq(payrollObligationAllocations.accountingEventId, Number(originalEvent.id)),
            eq(payrollObligationAllocations.direction, "APPLY"),
          ),
        )
        .orderBy(asc(payrollObligationAllocations.id))
        .for("update");
      const allocatedProvision = round2(
        eosApplications.reduce(
          (sum, allocation) => sum.plus(money(allocation.amount)),
          money(0),
        ),
      );
      const eventAdvanceApplications = advanceApplications.filter(
        (application) =>
          Number(application.accountingEventId) === Number(originalEvent.id),
      );
      const allocatedAdvance = round2(
        eventAdvanceApplications.reduce(
          (sum, application) => sum.plus(money(application.amount)),
          money(0),
        ),
      );
      const isMain =
        mainRecognitionEvent != null &&
        Number(originalEvent.id) === Number(mainRecognitionEvent.id);
      const posting = isMain
        ? terminationRecognitionPosting({
            shortTermExpense,
            nonAdvanceOffset,
            localAdvanceRecovery,
            transferredAdvanceRecovery,
            incomeTax,
            employeeSocialSecurity,
            employerSocialSecurity,
            total,
            localProvision: allocatedProvision,
            transferredProvision: round2(provisionAvailable.minus(allocatedProvision)),
            provisionShortfall: expenseRecognized,
            provisionRelease: provisionReleased,
            reverse: true,
          })
        : allocatedProvision.gt(0)
          ? {
              ...terminationProvisionTransferPosting(allocatedProvision, true),
              amount: money(0),
              revenue: money(0),
            }
          : {
              ...terminationAdvanceTransferPosting(allocatedAdvance, true),
              amount: money(0),
              revenue: money(0),
            };
      if (!isMain && allocatedProvision.lte(0) && allocatedAdvance.lte(0)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "حدث نقل تسوية نهاية الخدمة بلا تخصيصات أصلية.",
        });
      }
      const event = await postPayrollAccountingEvent(tx, {
        terminationId,
        obligationId: isMain && salaryObligation ? Number(salaryObligation.id) : null,
        branchId: Number(originalEvent.branchIdSnapshot),
        revisionNo: 0,
        eventKind: "EOS_SETTLEMENT_REVERSAL",
        reversalOfId: Number(originalEvent.id),
        sourceKey: isMain
          ? `TERMINATION:ACCRUAL_REVERSAL:${terminationId}`
          : `TERMINATION:EOS_TRANSFER_REV:${terminationId}:EVENT:${Number(originalEvent.id)}`,
        sourceHashPayload: {
          version: 1,
          kind: isMain
            ? "TERMINATION_ACCRUAL_REVERSAL"
            : allocatedProvision.gt(0)
              ? "EOS_PROVISION_INTERBRANCH_TRANSFER_REVERSAL"
              : "EMPLOYEE_ADVANCE_INTERBRANCH_TRANSFER_REVERSAL",
          terminationId,
          recognitionEventId: Number(originalEvent.id),
          settlementSnapshotHash: termination.settlementSnapshotHash,
          amount: allocatedProvision.toFixed(2),
          ...(!isMain
            ? { advanceAmount: allocatedAdvance.toFixed(2) }
            : {}),
          reason,
        },
        occurredAt,
        actorUserId: actor.userId,
        entryType: "ADJUST",
        amount: isMain ? posting.amount : money(0),
        revenue: isMain ? posting.revenue : money(0),
        postingIntent: posting.intent,
        postingSourceComponents: posting.source,
        notes: isMain
          ? `عكس استحقاق تسوية نهاية خدمة #${terminationId} — ${reason}`
          : allocatedProvision.gt(0)
            ? `عكس نقل مخصص نهاية خدمة #${terminationId} — ${reason}`
            : `عكس تسوية سلفة نهاية خدمة #${terminationId} — ${reason}`,
      });
      if (isMain) reversalEventId = event.eventId;
      for (const allocation of eosApplications) {
        const [obligation] = await tx
          .select()
          .from(payrollObligations)
          .where(eq(payrollObligations.id, Number(allocation.obligationId)))
          .for("update")
          .limit(1);
        if (!obligation || money(obligation.remainingAmount).gt(0)) {
          throw new TRPCError({ code: "CONFLICT", message: "مخصص نهاية الخدمة تغيّر بعد التسوية؛ أوقف العكس." });
        }
        const restored = round2(money(obligation.remainingAmount).plus(allocation.amount));
        await tx.insert(payrollObligationAllocations).values({
          obligationId: Number(obligation.id),
          accountingEventId: event.eventId,
          direction: "REVERSE",
          amount: allocation.amount,
          reversalOfId: Number(allocation.id),
          sourceKey: `TERMINATION:EOS_ALLOC_REV:${terminationId}:${Number(allocation.id)}`,
          occurredAt,
          createdBy: actor.userId,
        });
        await tx
          .update(payrollObligations)
          .set({
            remainingAmount: toDbMoney(restored),
            status: restored.eq(obligation.originalAmount) ? "OPEN" : "PARTIAL",
          })
          .where(eq(payrollObligations.id, Number(obligation.id)));
      }
      for (const application of eventAdvanceApplications) {
        const advanceId = Number(application.advanceId);
        const advance = lockedAdvanceById.get(advanceId);
        const currentRemaining = restoredAdvanceBalanceById.get(advanceId);
        if (!advance || !currentRemaining) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "سجل السلفة المرتبط بتسوية نهاية الخدمة مفقود.",
          });
        }
        const restored = round2(
          currentRemaining.plus(money(application.amount)),
        );
        if (restored.gt(advance.amount)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "رصيد السلفة تغيّر بعد التسوية؛ أوقف العكس.",
          });
        }
        await tx.insert(terminationAdvanceAllocations).values({
          terminationId,
          advanceId: Number(advance.id),
          accountingEventId: event.eventId,
          direction: "REVERSE",
          amount: application.amount,
          reversalOfId: Number(application.id),
          sourceKey: `TERMINATION:ADVANCE_REV:${terminationId}:${Number(application.id)}`,
          occurredAt,
          createdBy: actor.userId,
        });
        await tx
          .update(employeeAdvances)
          .set({
            remaining: toDbMoney(restored),
            status: "ACTIVE",
            cancelledAt: null,
          })
          .where(eq(employeeAdvances.id, Number(advance.id)));
        restoredAdvanceBalanceById.set(advanceId, restored);
      }
    }
    if (settlementObligations.length > 0) {
      await tx
        .update(payrollObligations)
        .set({ remainingAmount: "0.00", status: "REVERSED" })
        .where(eq(payrollObligations.terminationId, terminationId));
    }
    if (reversalEventId == null) {
      const [empBranchRow] = await tx
        .select({ branchId: employees.branchId })
        .from(employees)
        .where(eq(employees.id, Number(termination.employeeId)))
        .limit(1);
      const fallbackBranchId = Number(
        waivedAdvances[0]?.branchId ?? empBranchRow?.branchId ?? 1,
      );
      const memoPosting = terminationRecognitionPosting({
        shortTermExpense: money(0),
        nonAdvanceOffset: money(0),
        localAdvanceRecovery: money(0),
        transferredAdvanceRecovery: money(0),
        incomeTax: money(0),
        employeeSocialSecurity: money(0),
        employerSocialSecurity: money(0),
        total: money(0),
        localProvision: money(0),
        transferredProvision: money(0),
        provisionShortfall: money(0),
        provisionRelease: money(0),
        reverse: true,
      });
      const memoAccrualEvent = await postPayrollAccountingEvent(tx, {
        terminationId,
        obligationId: null,
        branchId: fallbackBranchId,
        revisionNo: 0,
        eventKind: "EOS_SETTLEMENT",
        sourceKey: `TERMINATION:ACCRUAL:${terminationId}`,
        sourceHashPayload: {
          version: 1,
          kind: "TERMINATION_ACCRUAL_MEMO",
          terminationId,
          settlementSnapshotHash: termination.settlementSnapshotHash,
        },
        occurredAt,
        actorUserId: Number(termination.recognizedBy ?? actor.userId),
        entryType: "ADJUST",
        amount: money(0),
        revenue: money(0),
        postingIntent: memoPosting.intent,
        postingSourceComponents: memoPosting.source,
        notes: `مذكرة إثبات مخالصة نهاية خدمة صفرية #${terminationId}`,
      });
      const memoRevEvent = await postPayrollAccountingEvent(tx, {
        terminationId,
        obligationId: null,
        branchId: fallbackBranchId,
        revisionNo: 0,
        eventKind: "EOS_SETTLEMENT_REVERSAL",
        reversalOfId: memoAccrualEvent.eventId,
        sourceKey: `TERMINATION:ACCRUAL_REVERSAL:${terminationId}`,
        sourceHashPayload: {
          version: 1,
          kind: "TERMINATION_ACCRUAL_REVERSAL",
          terminationId,
          recognitionEventId: memoAccrualEvent.eventId,
          settlementSnapshotHash: termination.settlementSnapshotHash,
          amount: "0.00",
          reason,
        },
        occurredAt,
        actorUserId: actor.userId,
        entryType: "ADJUST",
        amount: money(0),
        revenue: money(0),
        postingIntent: memoPosting.intent,
        postingSourceComponents: memoPosting.source,
        notes: `عكس إعفاء ذمة مخالصة نهاية خدمة صفرية #${terminationId} — ${reason}`,
      });
      reversalEventId = memoRevEvent.eventId;
    }

    // Reverse termination penalty allocations and any excess-debt penalty waivers.
    const termPenaltyApplies = await tx
      .select()
      .from(payrollPenaltyAllocations)
      .where(
        and(
          eq(payrollPenaltyAllocations.terminationId, terminationId),
          eq(payrollPenaltyAllocations.direction, "APPLY"),
        ),
      )
      .orderBy(asc(payrollPenaltyAllocations.penaltyId), asc(payrollPenaltyAllocations.id))
      .for("update");
    const affectedPenaltyIds = Array.from(
      new Set([
        ...termPenaltyApplies.map((a) => Number(a.penaltyId)),
        ...waivedPenalties.map((w) => Number(w.penaltyId)),
      ]),
    ).sort((a, b) => a - b);
    if (affectedPenaltyIds.length > 0) {
      await tx
        .select({ id: employeePenalties.id })
        .from(employeePenalties)
        .where(inArray(employeePenalties.id, affectedPenaltyIds))
        .orderBy(asc(employeePenalties.id))
        .for("update");
      for (const wPen of waivedPenalties) {
        const pid = Number(wPen.penaltyId);
        const restoredWaived = Decimal.max(
          0,
          round2(money(wPen.priorWaivedAmount ?? 0)),
        );
        await tx
          .update(employeePenalties)
          .set({
            status: "APPROVED",
            waivedAmount: toDbMoney(restoredWaived),
            waivedById: wPen.priorWaivedById ?? null,
            waivedAt: wPen.priorWaivedAt ? new Date(wPen.priorWaivedAt) : null,
            waiverReason: wPen.priorWaiverReason ?? null,
          })
          .where(eq(employeePenalties.id, pid));
      }
      if (termPenaltyApplies.length > 0) {
        await tx.insert(payrollPenaltyAllocations).values(
          termPenaltyApplies.map((applyRow) => ({
            penaltyId: Number(applyRow.penaltyId),
            runId: null,
            itemId: null,
            terminationId,
            direction: "REVERSE" as const,
            reversalOfId: Number(applyRow.id),
            amount: applyRow.amount,
            decisionNumberSnapshot: applyRow.decisionNumberSnapshot,
            decisionDateSnapshot: String(applyRow.decisionDateSnapshot),
          })),
        );
      }
      await refreshPenaltyStatesTx(tx, affectedPenaltyIds);
    }

    // Restore annualLeaveBalance if it was deducted upon termination recognition.
    if (deductedLeaveDays.gt(0)) {
      const [empRow] = await tx
        .select({ annualLeaveBalance: employees.annualLeaveBalance })
        .from(employees)
        .where(eq(employees.id, Number(termination.employeeId)))
        .limit(1);
      if (empRow) {
        const restoredLeave = round2(
          money(empRow.annualLeaveBalance ?? 0).plus(deductedLeaveDays),
        );
        await tx
          .update(employees)
          .set({ annualLeaveBalance: toDbMoney(restoredLeave) })
          .where(eq(employees.id, Number(termination.employeeId)));
      }
    }

    await tx
      .update(employeeTerminations)
      .set({
        recognitionReversedAt: occurredAt,
        recognitionReversedBy: actor.userId,
        recognitionReversalReason: reason,
        recognitionReversalEventId: reversalEventId,
      })
      .where(eq(employeeTerminations.id, terminationId));
    return { terminationId, eventId: reversalEventId, replayed: false };
  });
}
