import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  accountingEntries,
  advanceSettlements,
  employeeAdvances,
  employeePenalties,
  employees,
  payrollAccountingEvents,
  payrollItems,
  payrollObligations,
  payrollPenaltyAllocations,
  payrollRuns,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import type { PostingSourceComponents } from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import { getPayrollLegalSettingsForUpdate } from "../payrollLegalService";
import { money, round2, toDbMoney } from "../money";
import { assertPeriodOpen } from "../periodLockService";
import {
  payrollAccrualPosting,
  payrollInterbranchAdvancePosting,
  postPayrollAccountingEvent,
  type InterbranchAdvanceSplit,
} from "./accounting";
import { buildPayrollLegalPolicyEvidence } from "./legalSnapshot";
import { readPenaltySnapshotsTx } from "./penaltyAllocations";
import {
  advanceWaterfallPriority,
  computeDueAdvanceAmountForPeriod,
  filterDisbursedActiveAdvancesTx,
} from "../advances";
import {
  payrollBreakdown,
  payrollHash,
  periodAccrualDate,
  type PayrollBreakdown,
} from "./helpers";

type PayrollItemRow = typeof payrollItems.$inferSelect;
type PayrollRunRow = typeof payrollRuns.$inferSelect;

export interface PayrollApprovalItem {
  row: PayrollItemRow;
  branchId: number;
  breakdown: PayrollBreakdown;
  snapshotHash: string;
}

function canonicalItem(
  item: PayrollItemRow,
  branchId: number,
  revisionNo: number,
  breakdown: PayrollBreakdown,
  penaltyAllocations: Awaited<ReturnType<typeof readPenaltySnapshotsTx>> extends Map<number, infer T> ? T : never,
) {
  const canonical = {
    version: 1,
    runId: Number(item.runId),
    itemId: Number(item.id),
    employeeId: Number(item.employeeId),
    branchId,
    revisionNo,
    payType: item.payType,
    hours: item.hours == null ? null : String(item.hours),
    gross: money(item.gross).toFixed(2),
    overtime: money(item.overtime).toFixed(2),
    commission: money(item.commission).toFixed(2),
    wageReduction: breakdown.wageReduction.toFixed(2),
    advance: breakdown.advance.toFixed(2),
    incomeTax: breakdown.incomeTax.toFixed(2),
    socialSecurityEmployee: breakdown.socialSecurityEmployee.toFixed(2),
    socialSecurityEmployer: breakdown.socialSecurityEmployer.toFixed(2),
    eosProvision: breakdown.eosProvision.toFixed(2),
    earnedWage: breakdown.earnedWage.toFixed(2),
    net: breakdown.net.toFixed(2),
    expenseTotal: breakdown.expenseTotal.toFixed(2),
  } as const;
  if (Number(item.snapshotVersion ?? 2) >= 3) {
    return {
      ...canonical,
      version: 3 as const,
      spotBonus: money(item.spotBonus).toFixed(2),
      leaveEncashment: money(item.leaveEncashment).toFixed(2),
      penaltyAllocations,
    };
  }
  return item.penaltySnapshotComplete
    ? { ...canonical, version: 2 as const, penaltyAllocations }
    : canonical;
}

function canonicalApproval(input: {
  run: PayrollRunRow;
  revisionNo: number;
  accrualDate: string;
  legalPolicyHash: string;
  items: PayrollApprovalItem[];
}) {
  const base = {
    version: 1,
    runId: Number(input.run.id),
    period: input.run.period,
    revisionNo: input.revisionNo,
    accrualDate: input.accrualDate,
    legalPolicyHash: input.legalPolicyHash,
    employeeCount: Number(input.run.employeeCount),
    totalGross: money(input.run.totalGross).toFixed(2),
    totalOvertime: money(input.run.totalOvertime).toFixed(2),
    totalCommission: money(input.run.totalCommission).toFixed(2),
    totalDeductions: money(input.run.totalDeductions).toFixed(2),
    totalNet: money(input.run.totalNet).toFixed(2),
    terminationWageCoverage: input.run.notes ?? null,
    itemHashes: input.items.map((item) => item.snapshotHash),
  } as const;
  if (Number(input.run.snapshotVersion ?? 2) >= 3) {
    return {
      ...base,
      version: 3 as const,
      snapshotVersion: Number(input.run.snapshotVersion),
    };
  }
  return base;
}

async function insertObligation(
  tx: Tx,
  input: {
    runId: number;
    itemId: number;
    employeeId: number;
    branchId: number;
    revisionNo: number;
    kind: "SALARY_NET" | "INCOME_TAX" | "SOCIAL_SECURITY" | "EOS_PROVISION";
    amount: Decimal;
    dueDate: string;
  },
): Promise<number | null> {
  const amount = round2(input.amount);
  if (amount.isZero()) return null;
  if (amount.isNegative()) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "لا يمكن إنشاء التزام رواتب سالب.",
    });
  }
  const result = await tx.insert(payrollObligations).values({
    runId: input.runId,
    itemId: input.itemId,
    employeeId: input.employeeId,
    branchIdSnapshot: input.branchId,
    revisionNo: input.revisionNo,
    kind: input.kind,
    originalAmount: toDbMoney(amount),
    remainingAmount: toDbMoney(amount),
    dueDate: input.dueDate,
    status: "OPEN",
    sourceType: "PAYROLL_APPROVAL",
    sourceKey: `PAYROLL:OBL:${input.runId}:${input.revisionNo}:${input.itemId}:${input.kind}`,
  });
  return extractInsertId(result);
}

export interface CarryOverUncoveredAdvanceInput {
  advanceId: number;
  employeeId: number;
  statementNote: string;
}

export interface ItemInterbranchAccrualEventInfo {
  event: typeof payrollAccountingEvents.$inferSelect;
  originBranchId: number;
  amount: Decimal;
}

async function settleItemAdvanceTx(
  tx: Tx,
  input: {
    runId: number;
    revisionNo: number;
    itemId: number;
    itemBranchId: number;
    employeeId: number;
    payrollPeriod: string;
    amount: Decimal;
    actorUserId: number;
    occurredAt: Date;
  },
): Promise<{
  localAdvance: Decimal;
  byOriginBranch: Array<{ branchId: number; amount: Decimal }>;
}> {
  let left = round2(input.amount);
  if (left.isZero()) {
    return { localAdvance: money(0), byOriginBranch: [] };
  }
  const rawAdvances = await tx
    .select()
    .from(employeeAdvances)
    .where(
      and(
        eq(employeeAdvances.employeeId, input.employeeId),
        eq(employeeAdvances.status, "ACTIVE"),
        or(
          and(
            eq(employeeAdvances.sourceType, "SALARY_ADVANCE"),
            eq(employeeAdvances.payrollPeriod, input.payrollPeriod),
          ),
          and(
            eq(employeeAdvances.sourceType, "INSTALLMENT_LOAN"),
            or(
              isNull(employeeAdvances.deferredForPeriod),
              sql`${employeeAdvances.deferredForPeriod} <> ${input.payrollPeriod}`,
            ),
            or(
              isNull(employeeAdvances.payrollPeriod),
              sql`${employeeAdvances.payrollPeriod} <= ${input.payrollPeriod}`,
            ),
          ),
          // الدين الآخر ذو المصدر الموثّق يحتفظ بقسطه المخزن. أما التاريخي غير
          // المصنف فلا يدخل راتباً حتى تُطابق ذمته بمصدر موثّق.
          and(
            eq(employeeAdvances.sourceType, "OTHER_DEDUCTION"),
            or(
              isNull(employeeAdvances.payrollPeriod),
              sql`${employeeAdvances.payrollPeriod} <= ${input.payrollPeriod}`,
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(employeeAdvances.id))
    .for("update");
  const advances = await filterDisbursedActiveAdvancesTx(tx, rawAdvances, {
    lockCurrent: true,
  });

  // Lock order in DB stays strictly id ASC; waterfall settlement order in memory:
  // Level 2 (SALARY_ADVANCE) -> Level 3 (INSTALLMENT_LOAN) -> Level 5 (OTHER_DEDUCTION), FIFO within each level.
  const orderedAdvances = [...advances].sort((leftAdv, rightAdv) => {
    const prioDiff =
      advanceWaterfallPriority(leftAdv.sourceType) -
      advanceWaterfallPriority(rightAdv.sourceType);
    if (prioDiff !== 0) return prioDiff;
    return Number(leftAdv.id) - Number(rightAdv.id);
  });

  // تتبّع الرصيد المتبقّي والمستقطع لكل سلفة في الذاكرة لتطبيق التوزيع العادل على الأقساط
  const currentRemaining = new Map<number, Decimal>();
  const toTakeByAdvance = new Map<number, Decimal>();
  for (const adv of orderedAdvances) {
    currentRemaining.set(Number(adv.id), money(adv.remaining));
    toTakeByAdvance.set(Number(adv.id), new Decimal(0));
  }

  // المرحلة الأولى: استقطاع القسط الشهري المستحق لكل سلفة نشطة بعدل ودقة وفق شلال الاستقطاع
  for (const advance of orderedAdvances) {
    if (left.lte(0)) break;
    const rem = currentRemaining.get(Number(advance.id)) ?? money(0);
    if (rem.lte(0)) continue;
    const due = computeDueAdvanceAmountForPeriod(
      {
        sourceType: advance.sourceType,
        remaining: toDbMoney(rem),
        monthlyDeduction: advance.monthlyDeduction,
        installmentsCount: advance.installmentsCount,
        payrollPeriod: advance.payrollPeriod,
        deferredForPeriod: advance.deferredForPeriod,
      },
      input.payrollPeriod,
    );
    const take = round2(Decimal.min(due, left));
    if (take.lte(0)) continue;

    currentRemaining.set(Number(advance.id), round2(rem.minus(take)));
    toTakeByAdvance.set(
      Number(advance.id),
      round2((toTakeByAdvance.get(Number(advance.id)) ?? new Decimal(0)).plus(take)),
    );
    left = round2(left.minus(take));
  }

  // المرحلة الثانية: في حال وجود فائض استقطاع (تعديل يدوي بالزيادة)، يُستوفى وفق شلال الأولوية ثم الأقدم
  if (left.gt(0)) {
    for (const advance of orderedAdvances) {
      if (left.lte(0)) break;
      const rem = currentRemaining.get(Number(advance.id)) ?? money(0);
      if (rem.lte(0)) continue;
      const take = round2(Decimal.min(rem, left));
      if (take.lte(0)) continue;

      currentRemaining.set(Number(advance.id), round2(rem.minus(take)));
      toTakeByAdvance.set(
        Number(advance.id),
        round2((toTakeByAdvance.get(Number(advance.id)) ?? new Decimal(0)).plus(take)),
      );
      left = round2(left.minus(take));
    }
  }

  let localAdvance = money(0);
  const crossByBranch = new Map<number, Decimal>();

  // تنفيذ التسوية الذرية بترتيب id ASC الحتمي: سطر تسوية واحد وتحديث واحد لكل سلفة نشطة
  for (const advance of advances) {
    const totalTake = toTakeByAdvance.get(Number(advance.id)) ?? new Decimal(0);
    if (totalTake.lte(0)) continue;

    const advBranchId = Number(advance.branchId);
    if (advBranchId === input.itemBranchId) {
      localAdvance = round2(localAdvance.plus(totalTake));
    } else {
      crossByBranch.set(
        advBranchId,
        round2((crossByBranch.get(advBranchId) ?? money(0)).plus(totalTake)),
      );
    }

    const after = currentRemaining.get(Number(advance.id)) ?? new Decimal(0);
    await tx
      .update(employeeAdvances)
      .set({
        remaining: toDbMoney(after),
        status: after.isZero() ? "SETTLED" : "ACTIVE",
      })
      .where(eq(employeeAdvances.id, Number(advance.id)));

    await tx.insert(advanceSettlements).values({
      runId: input.runId,
      advanceId: Number(advance.id),
      employeeId: input.employeeId,
      amount: toDbMoney(totalTake),
      revisionNo: input.revisionNo,
      direction: "APPLY",
      sourceKey: `PAYROLL:ADV:${input.runId}:${input.revisionNo}:${input.itemId}:${Number(advance.id)}`,
      createdBy: input.actorUserId,
      occurredAt: input.occurredAt,
    });
  }

  if (left.gt(0)) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "استقطاع السلفة يفوق الرصيد النشط وقت اعتماد المسيّر — أعد المسيّر لمسودة وحدّثه.",
    });
  }

  return {
    localAdvance,
    byOriginBranch: Array.from(crossByBranch.entries())
      .sort(([a], [b]) => a - b)
      .map(([branchId, amount]) => ({ branchId, amount })),
  };
}

export async function approvePayrollAccrualTx(
  tx: Tx,
  input: {
    run: PayrollRunRow;
    items: Array<PayrollItemRow & { currentBranchId: number | null }>;
    actorUserId: number;
    actorIsOwner?: boolean;
    approvedAt: Date;
    carryOverUncoveredAdvances?: CarryOverUncoveredAdvanceInput[];
  },
): Promise<{ approvalSnapshotHash: string; accrualDate: string }> {
  if (input.carryOverUncoveredAdvances && input.carryOverUncoveredAdvances.length > 0) {
    if (input.actorIsOwner === false) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "ترحيل عجز السلفة الشهرية محصور بالمالك",
          why: "لا يملك المستخدم الحالي صلاحية المالك لتحويل الرصيد غير المغطى إلى ذمة مستقلة",
          doThis: "اطلب من مالك النظام اعتماد المسيّر مع بيان الترحيل",
        }),
      });
    }
    for (const co of input.carryOverUncoveredAdvances) {
      const note = co.statementNote?.trim() ?? "";
      if (note.length < 10 || note.length > 255) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "بيان ترحيل عجز السلفة غير مستوفٍ",
            why: `يجب أن يتراوح طول البيان التوثيقي بين 10 و255 حرفاً (الحالي ${note.length})`,
            doThis: "أدخل بياناً واضحاً لا يقل عن 10 أحرف لكل سلفة غير مغطاة",
          }),
        });
      }
    }
  }

  const revisionNo = Number(input.run.revisionNo);
  const accrualDate = periodAccrualDate(input.run.period);
  const occurrence = new Date(`${accrualDate}T12:00:00.000Z`);
  const legalPolicy = await getPayrollLegalSettingsForUpdate(tx);
  const currentLegalPolicy = buildPayrollLegalPolicyEvidence(legalPolicy);
  if (
    input.run.legalPolicySnapshot == null ||
    input.run.legalPolicyHash == null ||
    payrollHash(input.run.legalPolicySnapshot) !== input.run.legalPolicyHash ||
    currentLegalPolicy.hash !== input.run.legalPolicyHash
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "تغيّرت السياسة القانونية بعد توليد المسيّر؛ احذف المسودة وأعد توليدها قبل الاعتماد.",
    });
  }
  const legalPolicySnapshot = input.run.legalPolicySnapshot;
  const legalPolicyHash = input.run.legalPolicyHash;

  const penaltySnapshots = await readPenaltySnapshotsTx(tx, input.items.map((row) => Number(row.id)));
  const frozen: PayrollApprovalItem[] = input.items.map((row) => {
    const branchId = row.branchIdSnapshot ?? row.currentBranchId ?? input.run.branchId;
    if (branchId == null || Number(branchId) <= 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `الموظف #${row.employeeId} بلا فرع؛ لا يمكن اعتماد استحقاق غير منسوب.`,
      });
    }
    const breakdown = payrollBreakdown(row);
    const snapshot = canonicalItem(row, Number(branchId), revisionNo, breakdown, penaltySnapshots.get(Number(row.id)) ?? []);
    return {
      row,
      branchId: Number(branchId),
      breakdown,
      snapshotHash: payrollHash(snapshot),
    };
  });

  const netTotal = frozen.reduce(
    (sum, item) => sum.plus(item.breakdown.net),
    money(0),
  );
  if (!round2(netTotal).eq(round2(money(input.run.totalNet)))) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "إجمالي صافي المسيّر لا يطابق اللقطات المصنفة.",
    });
  }

  const runEmployeeIds = Array.from(
    new Set(frozen.map((item) => Number(item.row.employeeId))),
  );
  const preSettlementMonthlyAdvances =
    runEmployeeIds.length > 0
      ? await tx
          .select({
            id: employeeAdvances.id,
            remaining: employeeAdvances.remaining,
          })
          .from(employeeAdvances)
          .where(
            and(
              inArray(employeeAdvances.employeeId, runEmployeeIds),
              eq(employeeAdvances.sourceType, "SALARY_ADVANCE"),
              eq(employeeAdvances.payrollPeriod, input.run.period),
              eq(employeeAdvances.status, "ACTIVE"),
            ),
          )
      : [];
  const preSettlementRemainingByAdvanceId = new Map<number, Decimal>(
    preSettlementMonthlyAdvances.map((adv) => [
      Number(adv.id),
      money(adv.remaining),
    ]),
  );

  for (const item of frozen) {
    await tx
      .update(payrollItems)
      .set({
        branchIdSnapshot: item.branchId,
        revisionNo,
        snapshotHash: item.snapshotHash,
      })
      .where(eq(payrollItems.id, Number(item.row.id)));

    const advanceSplit = await settleItemAdvanceTx(tx, {
      runId: Number(input.run.id),
      revisionNo,
      itemId: Number(item.row.id),
      itemBranchId: item.branchId,
      employeeId: Number(item.row.employeeId),
      payrollPeriod: input.run.period,
      amount: item.breakdown.advance,
      actorUserId: input.actorUserId,
      occurredAt: input.approvedAt,
    });
    const crossBranchTotal = advanceSplit.byOriginBranch.reduce(
      (sum, row) => round2(sum.plus(row.amount)),
      money(0),
    );

    const common = {
      runId: Number(input.run.id),
      itemId: Number(item.row.id),
      employeeId: Number(item.row.employeeId),
      branchId: item.branchId,
      revisionNo,
      dueDate: accrualDate,
    };
    await insertObligation(tx, {
      ...common,
      kind: "SALARY_NET",
      amount: item.breakdown.net,
    });
    await insertObligation(tx, {
      ...common,
      kind: "INCOME_TAX",
      amount: item.breakdown.incomeTax,
    });
    await insertObligation(tx, {
      ...common,
      kind: "SOCIAL_SECURITY",
      amount: item.breakdown.socialSecurityEmployee.plus(
        item.breakdown.socialSecurityEmployer,
      ),
    });
    await insertObligation(tx, {
      ...common,
      kind: "EOS_PROVISION",
      amount: item.breakdown.eosProvision,
    });

    if (item.breakdown.expenseTotal.gt(0)) {
      const posting = payrollAccrualPosting(item.breakdown, false, {
        localAdvance: advanceSplit.localAdvance,
        crossBranchTotal,
      });
      await postPayrollAccountingEvent(tx, {
        runId: Number(input.run.id),
        branchId: item.branchId,
        revisionNo,
        eventKind: "ACCRUAL",
        sourceKey: `PAYROLL:ACCRUAL:${Number(input.run.id)}:${revisionNo}:${Number(item.row.id)}`,
        sourceHashPayload: {
          kind: "ACCRUAL",
          itemSnapshotHash: item.snapshotHash,
          legalPolicyHash,
        },
        occurredAt: occurrence,
        actorUserId: input.actorUserId,
        entryType: "ADJUST",
        amount: posting.amount,
        postingIntent: posting.intent,
        postingSourceComponents: posting.source,
        notes: `استحقاق راتب — مسيّر ${input.run.period} — موظف #${item.row.employeeId}`,
      });

      for (const cross of advanceSplit.byOriginBranch) {
        if (!cross.amount.gt(0)) continue;
        const ibPosting = payrollInterbranchAdvancePosting(cross.amount, false);
        await postPayrollAccountingEvent(tx, {
          runId: Number(input.run.id),
          branchId: cross.branchId,
          revisionNo,
          eventKind: "ACCRUAL",
          sourceKey: `PAYROLL:ACCRUAL:${Number(input.run.id)}:${revisionNo}:${Number(item.row.id)}:IB:${cross.branchId}`,
          sourceHashPayload: {
            kind: "ACCRUAL_INTERBRANCH_ADVANCE",
            itemSnapshotHash: item.snapshotHash,
            originBranchId: cross.branchId,
            payrollBranchId: item.branchId,
            amount: cross.amount.toFixed(2),
            legalPolicyHash,
          },
          occurredAt: occurrence,
          actorUserId: input.actorUserId,
          entryType: "ADJUST",
          amount: ibPosting.amount,
          postingIntent: ibPosting.intent,
          postingSourceComponents: ibPosting.source,
          notes: `مقاصة استرداد سلفة بين الفروع — مسيّر ${input.run.period} — موظف #${item.row.employeeId} (فرع المنشأ #${cross.branchId} -> فرع المسيّر #${item.branchId})`,
        });
      }
    }
  }

  const rawUnsettledMonthlyAdvances =
    runEmployeeIds.length > 0
      ? (
          await tx
            .select()
            .from(employeeAdvances)
            .where(
              and(
                inArray(employeeAdvances.employeeId, runEmployeeIds),
                eq(employeeAdvances.sourceType, "SALARY_ADVANCE"),
                eq(employeeAdvances.payrollPeriod, input.run.period),
                eq(employeeAdvances.status, "ACTIVE"),
              ),
            )
            .orderBy(asc(employeeAdvances.id))
            .for("update")
        ).filter((adv) => money(adv.remaining).gt(0))
      : [];
  const unsettledMonthlyAdvances = await filterDisbursedActiveAdvancesTx(
    tx,
    rawUnsettledMonthlyAdvances,
    { lockCurrent: true },
  );

  if (unsettledMonthlyAdvances.length > 0) {
    const carryOverByAdvanceId = new Map(
      (input.carryOverUncoveredAdvances ?? []).map((co) => [
        Number(co.advanceId),
        co,
      ]),
    );
    const missingCarryOver = unsettledMonthlyAdvances.find((adv) => {
      const decision = carryOverByAdvanceId.get(Number(adv.id));
      return (
        !decision ||
        Number(decision.employeeId) !== Number(adv.employeeId) ||
        (decision.statementNote?.trim().length ?? 0) < 10
      );
    });
    if (missingCarryOver || input.actorIsOwner === false) {
      const empRows = await tx
        .select({
          id: employees.id,
          firstName: employees.firstName,
          fatherName: employees.fatherName,
          grandfatherName: employees.grandfatherName,
          lastName: employees.lastName,
        })
        .from(employees)
        .where(
          inArray(
            employees.id,
            Array.from(
              new Set(unsettledMonthlyAdvances.map((a) => Number(a.employeeId))),
            ),
          ),
        );
      const empById = new Map(empRows.map((e) => [Number(e.id), e]));
      const shortfallDetails = unsettledMonthlyAdvances.map((adv) => {
        const emp = empById.get(Number(adv.employeeId));
        const empName = emp
          ? [emp.firstName, emp.fatherName, emp.grandfatherName, emp.lastName]
              .filter(Boolean)
              .join(" ")
          : `#${adv.employeeId}`;
        const origAmt = money(adv.amount);
        const remAmt = money(adv.remaining);
        const preRemAmt =
          preSettlementRemainingByAdvanceId.get(Number(adv.id)) ?? remAmt;
        const coveredAmt = Decimal.max(0, round2(preRemAmt.minus(remAmt)));
        return {
          advanceId: Number(adv.id),
          employeeId: Number(adv.employeeId),
          employeeName: empName,
          advanceAmount: toDbMoney(origAmt),
          advanceRemaining: toDbMoney(preRemAmt),
          coveredAmount: toDbMoney(coveredAmt),
          uncoveredShortfall: toDbMoney(remAmt),
        };
      });
      const first = unsettledMonthlyAdvances[0]!;
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن اعتماد مسيّر الرواتب",
          why:
            `بقيت سلفة الشهر ${input.run.period} للموظف #${first.employeeId} ` +
            `برصيد ${first.remaining} د.ع؛ يمنع ترحيلها للشهر التالي` +
            (shortfallDetails.length > 1
              ? ` (إجمالي ${shortfallDetails.length} سلف شهرية غير مغطاة)`
              : ""),
          doThis:
            "سجّل إعادة المبلغ نقداً أو صحّح الحضور/المكافآت والاستقطاعات ثم أعد توليد المسيّر، أو اعتمد ترحيل العجز لذمة مستقلة ببيان توثيقي من المالك",
        }),
        cause: { uncoveredSalaryAdvances: shortfallDetails },
      });
    }

    for (const adv of unsettledMonthlyAdvances) {
      const decision = carryOverByAdvanceId.get(Number(adv.id))!;
      const statementNote = decision.statementNote.trim();
      const uncoveredShortfall = round2(money(adv.remaining));

      await tx
        .update(employeeAdvances)
        .set({ remaining: "0.00", status: "SETTLED" })
        .where(eq(employeeAdvances.id, Number(adv.id)));

      await tx.insert(advanceSettlements).values({
        runId: Number(input.run.id),
        advanceId: Number(adv.id),
        employeeId: Number(adv.employeeId),
        amount: toDbMoney(uncoveredShortfall),
        revisionNo,
        direction: "CARRYOVER_OUT",
        reversalOfId: null,
        sourceKey: `PAYROLL:CARRYOVER:${Number(input.run.id)}:${revisionNo}:${Number(adv.id)}`,
        createdBy: input.actorUserId,
        occurredAt: input.approvedAt,
      });

      const childInsert = await tx.insert(employeeAdvances).values({
        employeeId: Number(adv.employeeId),
        branchId: Number(adv.branchId),
        amount: toDbMoney(uncoveredShortfall),
        remaining: toDbMoney(uncoveredShortfall),
        installmentsCount: 1,
        monthlyDeduction: toDbMoney(uncoveredShortfall),
        sourceType: "OTHER_DEDUCTION",
        payrollPeriod: null,
        status: "ACTIVE",
        originAdvanceId: Number(adv.id),
        receiptId: null,
        grantedAt: input.approvedAt,
        note: statementNote,
        createdBy: input.actorUserId,
      });
      const childAdvanceId = extractInsertId(childInsert);

      await logAuditTx(
        tx,
        { userId: input.actorUserId, branchId: Number(adv.branchId) },
        {
          action: "payroll.advanceShortfall.carryover",
          entityType: "employeeAdvance",
          entityId: childAdvanceId,
          newValue: {
            runId: Number(input.run.id),
            period: input.run.period,
            revisionNo,
            originAdvanceId: Number(adv.id),
            employeeId: Number(adv.employeeId),
            uncoveredShortfall: toDbMoney(uncoveredShortfall),
            statementNote,
          },
        },
      );
    }
  }

  const approvalSnapshotHash = payrollHash(
    canonicalApproval({
      run: input.run,
      revisionNo,
      accrualDate,
      legalPolicyHash,
      items: frozen,
    }),
  );
  await tx
    .update(payrollRuns)
    .set({
      status: "approved",
      accrualDate,
      legalPolicySnapshot,
      legalPolicyHash,
      approvalSnapshotHash,
      approvedAt: input.approvedAt,
      approvedBy: input.actorUserId,
      paidAt: null,
      paidBy: null,
      cancelledAt: null,
      cancelledBy: null,
      cancelReason: null,
    })
    .where(eq(payrollRuns.id, Number(input.run.id)));
  return { approvalSnapshotHash, accrualDate };
}

export function buildPayrollItemSnapshotHash(input: {
  item: PayrollItemRow;
  branchId: number;
  revisionNo: number;
  breakdown: PayrollBreakdown;
  penaltyAllocations?: Awaited<ReturnType<typeof readPenaltySnapshotsTx>> extends Map<number, infer T> ? T : never;
}): string {
  return payrollHash(
    canonicalItem(
      input.item,
      input.branchId,
      input.revisionNo,
      input.breakdown,
      input.penaltyAllocations ?? [],
    ),
  );
}

export async function refreshPayrollRunApprovalSnapshotTx(
  tx: Tx,
  runId: number,
): Promise<void> {
  const [run] = await tx
    .select()
    .from(payrollRuns)
    .where(eq(payrollRuns.id, runId))
    .for("update")
    .limit(1);
  if (
    !run ||
    !run.accrualDate ||
    !run.legalPolicyHash ||
    !run.approvalSnapshotHash
  ) {
    return;
  }
  const items = await tx
    .select()
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.runId, runId),
        eq(payrollItems.revisionNo, Number(run.revisionNo)),
      ),
    )
    .orderBy(asc(payrollItems.id))
    .for("update");
  const penaltySnapshots = await readPenaltySnapshotsTx(
    tx,
    items.map((row) => Number(row.id)),
  );
  const frozen: PayrollApprovalItem[] = items.map((row) => {
    const branchId = Number(row.branchIdSnapshot ?? run.branchId ?? 0);
    const breakdown = payrollBreakdown(row);
    const snapshotHash =
      typeof row.snapshotHash === "string" && row.snapshotHash.length === 64
        ? row.snapshotHash
        : payrollHash(
            canonicalItem(
              row,
              branchId,
              Number(run.revisionNo),
              breakdown,
              penaltySnapshots.get(Number(row.id)) ?? [],
            ),
          );
    return { row, branchId, breakdown, snapshotHash };
  });
  const approvalSnapshotHash = payrollHash(
    canonicalApproval({
      run,
      revisionNo: Number(run.revisionNo),
      accrualDate: String(run.accrualDate),
      legalPolicyHash: run.legalPolicyHash,
      items: frozen,
    }),
  );
  await tx
    .update(payrollRuns)
    .set({ approvalSnapshotHash })
    .where(eq(payrollRuns.id, runId));
}

export async function verifyApprovalSnapshotTx(
  tx: Tx,
  run: PayrollRunRow,
  options?: { readOnly?: boolean },
): Promise<PayrollApprovalItem[]> {
  if (!run.accrualDate || !run.legalPolicyHash || !run.approvalSnapshotHash) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "لقطة اعتماد المسيّر ناقصة؛ لا يمكن عكسه تلقائياً.",
    });
  }
  if (
    run.legalPolicySnapshot == null ||
    payrollHash(run.legalPolicySnapshot) !== run.legalPolicyHash
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "تغيّرت لقطة السياسة القانونية بعد الاعتماد؛ العكس موقوف.",
    });
  }
  const itemQuery = tx
    .select()
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.runId, Number(run.id)),
        eq(payrollItems.revisionNo, Number(run.revisionNo)),
      ),
    )
    .orderBy(asc(payrollItems.id));
  const items = options?.readOnly ? await itemQuery.for("share") : await itemQuery.for("update");
  const penaltySnapshots = await readPenaltySnapshotsTx(tx, items.map((row) => Number(row.id)));
  const frozen = items.map((row) => {
    if (row.branchIdSnapshot == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "لقطة فرع بند الراتب ناقصة.",
      });
    }
    const breakdown = payrollBreakdown(row);
    const snapshotHash = payrollHash(
      canonicalItem(row, Number(row.branchIdSnapshot), Number(run.revisionNo), breakdown, penaltySnapshots.get(Number(row.id)) ?? []),
    );
    if (snapshotHash !== row.snapshotHash) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `تغيّرت لقطة بند الراتب #${row.id} بعد الاعتماد؛ العكس موقوف.`,
      });
    }
    return {
      row,
      branchId: Number(row.branchIdSnapshot),
      breakdown,
      snapshotHash,
    };
  });
  const expected = payrollHash(
    canonicalApproval({
      run,
      revisionNo: Number(run.revisionNo),
      accrualDate: String(run.accrualDate),
      legalPolicyHash: run.legalPolicyHash,
      items: frozen,
    }),
  );
  if (expected !== run.approvalSnapshotHash) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "تغيّرت لقطة اعتماد المسيّر؛ العكس موقوف لحين المراجعة.",
    });
  }
  return frozen;
}

/** v1 with no approval hash remains legacy-unclassified; new claimed snapshots cannot use that fallback. */
export async function verifyApprovalSnapshotIfPresentTx(tx: Tx, run: PayrollRunRow, options?: { readOnly?: boolean }): Promise<boolean> {
  if (run.approvalSnapshotHash) {
    await verifyApprovalSnapshotTx(tx, run, options);
    return true;
  }
  const [claimedItem] = await tx.select({ id: payrollItems.id }).from(payrollItems)
    .where(and(eq(payrollItems.runId, Number(run.id)), eq(payrollItems.penaltySnapshotComplete, true))).for("share").limit(1);
  const [claimedAllocation] = await tx.select({ id: payrollPenaltyAllocations.id }).from(payrollPenaltyAllocations)
    .innerJoin(payrollItems, eq(payrollPenaltyAllocations.itemId, payrollItems.id))
    .where(or(eq(payrollPenaltyAllocations.runId, Number(run.id)), eq(payrollItems.runId, Number(run.id))))
    .for("share").limit(1);
  if (claimedItem || claimedAllocation) throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
    what: "تعذّر التحقق من لقطة الرواتب", why: "يوجد تخصيص عقوبة دون بصمة اعتماد مكتملة",
    doThis: "راجع مصدر الاعتماد والتخصيصات قبل المتابعة",
  }) });
  return false;
}

export async function readItemInterbranchAccrualEventsTx(
  tx: Tx,
  runId: number,
  revisionNo: number,
  itemId: number,
  totalAdvance: Decimal,
): Promise<{
  split: InterbranchAdvanceSplit;
  ibEvents: ItemInterbranchAccrualEventInfo[];
}> {
  const normalizedTotal = round2(totalAdvance);
  if (normalizedTotal.lte(0)) {
    return {
      split: { localAdvance: money(0), crossBranchTotal: money(0) },
      ibEvents: [],
    };
  }
  const ibRows = await tx
    .select()
    .from(payrollAccountingEvents)
    .where(
      sql`${payrollAccountingEvents.sourceKey} LIKE ${`PAYROLL:ACCRUAL:${runId}:${revisionNo}:${itemId}:IB:%`}`,
    )
    .orderBy(asc(payrollAccountingEvents.id))
    .for("update");
  if (ibRows.length === 0) {
    return {
      split: { localAdvance: normalizedTotal, crossBranchTotal: money(0) },
      ibEvents: [],
    };
  }
  const ibEvents: ItemInterbranchAccrualEventInfo[] = [];
  let crossBranchTotal = money(0);
  for (const row of ibRows) {
    const [entry] = await tx
      .select({
        postingIntentJson: accountingEntries.postingIntentJson,
      })
      .from(accountingEntries)
      .where(eq(accountingEntries.dedupeKey, row.sourceKey))
      .limit(1);
    const intentObj = entry?.postingIntentJson as
      | { lines?: Array<{ role?: string; debit?: string }> }
      | null
      | undefined;
    const ibLine = intentObj?.lines?.find(
      (line) => line.role === "INTERBRANCH_CLEARING",
    );
    let crossAmount = round2(money(ibLine?.debit ?? 0));
    if (!crossAmount.gt(0)) {
      const originSettlements = await tx
        .select({ amount: advanceSettlements.amount })
        .from(advanceSettlements)
        .innerJoin(
          employeeAdvances,
          eq(advanceSettlements.advanceId, employeeAdvances.id),
        )
        .where(
          and(
            eq(advanceSettlements.runId, runId),
            eq(advanceSettlements.revisionNo, revisionNo),
            eq(advanceSettlements.direction, "APPLY"),
            eq(employeeAdvances.branchId, Number(row.branchIdSnapshot)),
            sql`${advanceSettlements.sourceKey} LIKE ${`PAYROLL:ADV:${runId}:${revisionNo}:${itemId}:%`}`,
          ),
        );
      crossAmount = originSettlements.reduce(
        (sum, st) => round2(sum.plus(money(st.amount))),
        money(0),
      );
    }
    if (!crossAmount.gt(0)) continue;
    crossBranchTotal = round2(crossBranchTotal.plus(crossAmount));
    ibEvents.push({
      event: row,
      originBranchId: Number(row.branchIdSnapshot),
      amount: crossAmount,
    });
  }
  const localAdvance = Decimal.max(
    0,
    round2(normalizedTotal.minus(crossBranchTotal)),
  );
  return {
    split: { localAdvance, crossBranchTotal },
    ibEvents,
  };
}

export async function reverseItemInterbranchAccrualEventsTx(
  tx: Tx,
  input: {
    runId: number;
    revisionNo: number;
    itemId: number;
    employeeId: number;
    period: string;
    itemSnapshotHash: string | null;
    occurredAt: Date;
    actorUserId: number;
    ibEvents: ItemInterbranchAccrualEventInfo[];
    modeNote: string;
  },
): Promise<void> {
  for (const ib of input.ibEvents) {
    const [already] = await tx
      .select({ id: payrollAccountingEvents.id })
      .from(payrollAccountingEvents)
      .where(eq(payrollAccountingEvents.reversalOfId, Number(ib.event.id)))
      .limit(1);
    if (already) continue;
    const ibRevPosting = payrollInterbranchAdvancePosting(ib.amount, true);
    await postPayrollAccountingEvent(tx, {
      runId: input.runId,
      branchId: ib.originBranchId,
      revisionNo: input.revisionNo,
      eventKind: "ACCRUAL_REVERSAL",
      reversalOfId: Number(ib.event.id),
      sourceKey: `PAYROLL:ACCRUAL-REV:${input.runId}:${input.revisionNo}:${input.itemId}:IB:${ib.originBranchId}`,
      sourceHashPayload: {
        kind: "ACCRUAL_INTERBRANCH_ADVANCE_REVERSAL",
        originalEventHash: ib.event.sourceHash,
        itemSnapshotHash: input.itemSnapshotHash,
        originBranchId: ib.originBranchId,
        amount: ib.amount.toFixed(2),
      },
      occurredAt: input.occurredAt,
      actorUserId: input.actorUserId,
      entryType: "ADJUST",
      amount: ibRevPosting.amount,
      postingIntent: ibRevPosting.intent,
      postingSourceComponents: ibRevPosting.source,
      notes: `عكس مقاصة استرداد سلفة بين الفروع (${input.modeNote}) — مسيّر ${input.period} — موظف #${input.employeeId}`,
    });
  }
}

export async function reverseAdvanceSettlementsTx(
  tx: Tx,
  input: {
    runId: number;
    revisionNo: number;
    employeeId?: number;
    actorUserId: number;
    occurredAt: Date;
  },
): Promise<void> {
  // Preview only discovers the canonical advance ids. Every producer/canceller
  // locks employeeAdvances first (ascending id), then its append-only ledger.
  const applyWhere = and(
    eq(advanceSettlements.runId, input.runId),
    eq(advanceSettlements.revisionNo, input.revisionNo),
    inArray(advanceSettlements.direction, ["APPLY", "CARRYOVER_OUT"]),
    input.employeeId != null
      ? eq(advanceSettlements.employeeId, input.employeeId)
      : undefined,
  );
  const applicationPreview = await tx
    .select({
      advanceId: advanceSettlements.advanceId,
      direction: advanceSettlements.direction,
    })
    .from(advanceSettlements)
    .where(applyWhere);
  const parentAdvanceIds = Array.from(
    new Set(applicationPreview.map((row) => Number(row.advanceId))),
  ).sort((a, b) => a - b);
  const carryoverOriginIds = Array.from(
    new Set(
      applicationPreview
        .filter((row) => row.direction === "CARRYOVER_OUT")
        .map((row) => Number(row.advanceId)),
    ),
  ).sort((a, b) => a - b);
  const childPreview =
    carryoverOriginIds.length > 0
      ? await tx
          .select({ id: employeeAdvances.id })
          .from(employeeAdvances)
          .where(inArray(employeeAdvances.originAdvanceId, carryoverOriginIds))
      : [];
  const advanceIds = Array.from(
    new Set([
      ...parentAdvanceIds,
      ...childPreview.map((row) => Number(row.id)),
    ]),
  ).sort((a, b) => a - b);
  const lockedAdvances = advanceIds.length > 0
    ? await tx
        .select()
        .from(employeeAdvances)
        .where(inArray(employeeAdvances.id, advanceIds))
        .orderBy(asc(employeeAdvances.id))
        .for("update")
    : [];
  const advancesById = new Map(
    lockedAdvances.map((advance) => [Number(advance.id), advance]),
  );
  const childrenByOriginId = new Map<
    number,
    Array<(typeof lockedAdvances)[number]>
  >();
  for (const adv of lockedAdvances) {
    if (adv.originAdvanceId == null) continue;
    const list = childrenByOriginId.get(Number(adv.originAdvanceId)) ?? [];
    list.push(adv);
    childrenByOriginId.set(Number(adv.originAdvanceId), list);
  }
  const applications = await tx
    .select()
    .from(advanceSettlements)
    .where(applyWhere)
    .orderBy(asc(advanceSettlements.advanceId), asc(advanceSettlements.id))
    .for("update");
  if (
    applications.length !== applicationPreview.length ||
    lockedAdvances.length !== advanceIds.length
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "تغيّرت سلف أو تسويات المسيّر أثناء العكس؛ أعد المحاولة.",
    });
  }
  for (const application of applications) {
    const [already] = await tx
      .select({ id: advanceSettlements.id })
      .from(advanceSettlements)
      .where(
        and(
          eq(advanceSettlements.direction, "REVERSE"),
          eq(advanceSettlements.reversalOfId, Number(application.id)),
        ),
      )
      .limit(1);
    if (already) continue;
    const advance = advancesById.get(Number(application.advanceId));
    if (!advance) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تعذّر العثور على السلفة المرتبطة بالعكس.",
      });
    }
    if (application.direction === "CARRYOVER_OUT") {
      const candidateChildren = (
        childrenByOriginId.get(Number(application.advanceId)) ?? []
      ).filter(
        (c) =>
          c.status !== "CANCELLED" &&
          money(c.amount).eq(money(application.amount)),
      );
      const child = candidateChildren.at(-1);
      if (!child) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر عكس ترحيل عجز السلفة",
            why: `لم يُعثر على الذمة الفرعية المرتبطة بالسلفة #${application.advanceId}`,
            doThis: "راجع سجل السلف والذمم قبل إعادة محاولة العكس",
          }),
        });
      }
      if (
        child.status !== "ACTIVE" ||
        !money(child.remaining).eq(money(child.amount))
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر عكس ترحيل عجز السلفة",
            why: `الذمة المرحلة (#${child.id}) استُقطعت أو سُدّدت جزئياً أو كلياً في حركة لاحقة`,
            doThis: "اعكس حركة تحصيل الذمة اللاحقة أولاً ثم أعد المحاولة",
          }),
        });
      }
      await tx
        .update(employeeAdvances)
        .set({
          remaining: "0.00",
          status: "CANCELLED",
          cancelledAt: input.occurredAt,
        })
        .where(eq(employeeAdvances.id, Number(child.id)));
      child.remaining = "0.00";
      child.status = "CANCELLED";
    }
    const restored = round2(
      money(advance.remaining).plus(money(application.amount)),
    );
    if (restored.gt(money(advance.amount))) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "عكس استقطاع السلفة يتجاوز أصل السلفة.",
      });
    }
    await tx
      .update(employeeAdvances)
      .set({ remaining: toDbMoney(restored), status: "ACTIVE" })
      .where(eq(employeeAdvances.id, Number(advance.id)));
    advance.remaining = toDbMoney(restored);
    advance.status = "ACTIVE";
    await tx.insert(advanceSettlements).values({
      runId: input.runId,
      advanceId: Number(application.advanceId),
      employeeId: Number(application.employeeId),
      amount: application.amount,
      revisionNo: input.revisionNo,
      direction: "REVERSE",
      reversalOfId: Number(application.id),
      sourceKey: `PAYROLL:ADV-REV:${input.runId}:${input.revisionNo}:${Number(application.id)}`,
      createdBy: input.actorUserId,
      occurredAt: input.occurredAt,
    });
  }
}

export async function reopenPayrollAccrualTx(
  tx: Tx,
  input: {
    run: PayrollRunRow;
    actorUserId: number;
    occurredAt: Date;
  },
): Promise<void> {
  const runId = Number(input.run.id);
  const revisionNo = Number(input.run.revisionNo);
  if (!input.run.accrualDate) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "تاريخ استحقاق المسيّر مفقود؛ لا يمكن إنشاء قيد العكس.",
    });
  }
  // The reversal corrects the same service period, not the day the operator clicks reopen.
  // Check the financial lock before touching obligations/advances so a closed month is atomic.
  const reversalEntryAt = new Date(`${input.run.accrualDate}T12:00:00.000Z`);
  await assertPeriodOpen(tx, reversalEntryAt);
  const obligations = await tx
    .select()
    .from(payrollObligations)
    .where(
      and(
        eq(payrollObligations.runId, runId),
        eq(payrollObligations.revisionNo, revisionNo),
      ),
    )
    .orderBy(asc(payrollObligations.id))
    .for("update");
  const applied = obligations.find(
    (obligation) =>
      obligation.status !== "REVERSED" &&
      !money(obligation.remainingAmount).eq(money(obligation.originalAmount)),
  );
  if (applied) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "لا يمكن إعادة المسيّر لمسودة قبل إعادة كل راتب/تحويل قانوني فعلياً وإثباته بإيصال.",
    });
  }
  const hasReversedObligation = obligations.some(
    (obligation) => obligation.status === "REVERSED",
  );
  const [existingItemReversal] = await tx
    .select({ id: payrollAccountingEvents.id })
    .from(payrollAccountingEvents)
    .where(
      and(
        eq(payrollAccountingEvents.runId, runId),
        eq(payrollAccountingEvents.revisionNo, revisionNo),
        eq(payrollAccountingEvents.eventKind, "ACCRUAL_REVERSAL"),
      ),
    )
    .limit(1);
  if (hasReversedObligation || existingItemReversal) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن إعادة فتح مسيّر رواتب يحتوي على بنود معكوسة فردياً",
        why: "تم عكس بند موظف واحد أو أكثر في هذه المراجعة مسبقاً، وإعادة الفتح قد تعيد إدراج البند المعكوس في المسودة",
        doThis: "استكمل معالجة البنود المتبقية عبر مسار عكس البند الفردي دون إعادة فتح المسيّر الكامل",
      }),
    });
  }
  const frozen = await verifyApprovalSnapshotTx(tx, input.run);
  const accrualEvents = await tx
    .select()
    .from(payrollAccountingEvents)
    .where(
      and(
        eq(payrollAccountingEvents.runId, runId),
        eq(payrollAccountingEvents.revisionNo, revisionNo),
        eq(payrollAccountingEvents.eventKind, "ACCRUAL"),
      ),
    )
    .orderBy(asc(payrollAccountingEvents.id))
    .for("update");
  const primaryAccrualEvents = accrualEvents.filter(
    (event) => !event.sourceKey.includes(":IB:"),
  );
  const eventsByItem = new Map(
    await Promise.all(
      primaryAccrualEvents.map(async (event) => {
        const directItemId = Number(event.sourceKey.split(":").at(-1));
        if (Number.isInteger(directItemId) && directItemId > 0) {
          return [directItemId, event] as const;
        }
        const [entry] = await tx
          .select({ dedupeKey: accountingEntries.dedupeKey })
          .from(accountingEntries)
          .where(eq(accountingEntries.id, Number(event.accountingEntryId)))
          .limit(1);
        const itemId = Number(entry?.dedupeKey?.split(":").at(-1));
        return [itemId, event] as const;
      }),
    ),
  );

  for (const item of frozen) {
    if (item.breakdown.expenseTotal.isZero()) continue;
    const originalEvent = eventsByItem.get(Number(item.row.id));
    if (!originalEvent) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `حدث استحقاق البند #${item.row.id} مفقود؛ العكس موقوف.`,
      });
    }
    const expectedEventHash = payrollHash({
      kind: "ACCRUAL",
      itemSnapshotHash: item.snapshotHash,
      legalPolicyHash: input.run.legalPolicyHash,
    });
    if (originalEvent.sourceHash !== expectedEventHash) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `بصمة حدث استحقاق البند #${item.row.id} لا تطابق لقطته.`,
      });
    }
    const [already] = await tx
      .select({ id: payrollAccountingEvents.id })
      .from(payrollAccountingEvents)
      .where(eq(payrollAccountingEvents.reversalOfId, Number(originalEvent.id)))
      .limit(1);
    if (already) continue;
    const ibInfo = await readItemInterbranchAccrualEventsTx(
      tx,
      runId,
      revisionNo,
      Number(item.row.id),
      item.breakdown.advance,
    );
    const posting = payrollAccrualPosting(item.breakdown, true, ibInfo.split);
    await postPayrollAccountingEvent(tx, {
      runId,
      branchId: item.branchId,
      revisionNo,
      eventKind: "ACCRUAL_REVERSAL",
      reversalOfId: Number(originalEvent.id),
      sourceKey: `PAYROLL:ACCRUAL-REV:${runId}:${revisionNo}:${Number(item.row.id)}`,
      sourceHashPayload: {
        kind: "ACCRUAL_REVERSAL",
        originalEventHash: originalEvent.sourceHash,
        itemSnapshotHash: item.snapshotHash,
      },
      occurredAt: reversalEntryAt,
      actorUserId: input.actorUserId,
      entryType: "ADJUST",
      amount: posting.amount,
      postingIntent: posting.intent,
      postingSourceComponents: posting.source,
      notes: `عكس استحقاق راتب — مسيّر ${input.run.period} — موظف #${item.row.employeeId}`,
    });
    await reverseItemInterbranchAccrualEventsTx(tx, {
      runId,
      revisionNo,
      itemId: Number(item.row.id),
      employeeId: Number(item.row.employeeId),
      period: input.run.period,
      itemSnapshotHash: item.snapshotHash,
      occurredAt: reversalEntryAt,
      actorUserId: input.actorUserId,
      ibEvents: ibInfo.ibEvents,
      modeNote: "إعادة فتح المسيّر",
    });
  }
  await reverseAdvanceSettlementsTx(tx, {
    runId,
    revisionNo,
    actorUserId: input.actorUserId,
    occurredAt: input.occurredAt,
  });
  if (obligations.length > 0) {
    await tx
      .update(payrollObligations)
      .set({ remainingAmount: "0.00", status: "REVERSED" })
      .where(
        and(
          eq(payrollObligations.runId, runId),
          eq(payrollObligations.revisionNo, revisionNo),
          inArray(payrollObligations.status, ["OPEN", "PARTIAL", "SETTLED"]),
        ),
      );
  }
  // لا نفك ربط العقوبات هنا: بنود المسيّر تبقى كما هي عند إعادة الفتح، وفك المصدر
  // يجعل مسيّراً لاحقاً يلتقط العقوبة نفسها ثانيةً بينما قيمتها باقية في هذا البند.
  const nextRevision = revisionNo + 1;
  await tx
    .update(payrollItems)
    .set({
      revisionNo: nextRevision,
      branchIdSnapshot: null,
      snapshotHash: null,
    })
    .where(
      and(
        eq(payrollItems.runId, runId),
        eq(payrollItems.revisionNo, revisionNo),
      ),
    );
  await tx
    .update(payrollRuns)
    .set({
      status: "draft",
      revisionNo: nextRevision,
      accrualDate: null,
      approvalSnapshotHash: null,
      approvedAt: null,
      approvedBy: null,
      paidAt: null,
      paidBy: null,
    })
    .where(eq(payrollRuns.id, runId));
}
