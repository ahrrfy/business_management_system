// تحرير بند مسيّر رواتب — يعمل فقط أثناء الحالة draft؛ يعيد حساب الضمان والضريبة وشلال الاستقطاعات ومجاميع المسيّر.
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, eq, inArray } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  employeeAdvances,
  employeeLoanRequests,
  employeePenalties,
  employees,
  employeeSpotBonuses,
  leaveRequests,
  payrollItems,
  payrollPenaltyAllocations,
  payrollRuns,
  users,
} from "../../../drizzle/schema";
import { computeDueAdvanceAmountForPeriod } from "../advances";
import { LEAVE_ENCASHMENT_TYPE } from "../hr/leaveEncashmentEnvelope";
import { money, round2, toDbMoney } from "../money";
import {
  computeLegalComponents,
  getPayrollLegalSettings,
} from "../payrollLegalService";
import { lockFinancialPostingGate } from "../reports/monthCloseGate";
import { type Actor, withTx } from "../tx";
import {
  computeNet,
  effectivePayrollItemGross,
  resolvePenaltyDeductionCap,
} from "./helpers";
import { buildPayrollLegalPolicyEvidence } from "./legalSnapshot";
import { assertNoOpenAttendanceForEmployeesTx } from "./openAttendanceGuard";
import {
  assertRunPenaltyAllocationsTx,
  readPenaltySourcesTx,
} from "./penaltyAllocations";
import { getRun } from "./queries";
import {
  prelockDraftPayrollRunsForEmployeeTx,
  recomputeDraftPayrollItemTx,
} from "./recomputeDraftItem";
import type { UpdateItemInput } from "./types";

export async function updateItem(
  itemId: number,
  input: UpdateItemInput,
  actor?: Actor,
) {
  return withTx(async (tx) => {
    const [preview] = await tx
      .select({
        runId: payrollItems.runId,
        employeeId: payrollItems.employeeId,
      })
      .from(payrollItems)
      .where(eq(payrollItems.id, itemId))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "بند المسيّر غير موجود",
      });
    }

    const [runPreview] = await tx
      .select({
        id: payrollRuns.id,
        branchId: payrollRuns.branchId,
        period: payrollRuns.period,
      })
      .from(payrollRuns)
      .where(eq(payrollRuns.id, Number(preview.runId)))
      .limit(1);
    if (!runPreview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تعديل بند الراتب",
          why: "مسيّر الرواتب المرتبط بالبند غير موجود",
          doThis: "حدّث قائمة مسيّرات الرواتب ثم أعد المحاولة",
        }),
      });
    }

    // Step 1: monthCloseSequence FOR SHARE (matches approveRun; never branches X since updateItem is non-cash)
    await lockFinancialPostingGate(tx);

    // Step 3: users FOR SHARE
    if (actor?.userId && actor.userId > 0) {
      await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, actor.userId))
        .for("share")
        .limit(1);
    }

    // Step 4: employees(employeeId) FOR UPDATE FIRST
    const [empRow] = await tx
      .select({
        id: employees.id,
        employmentStatus: employees.employmentStatus,
        terminationDate: employees.terminationDate,
      })
      .from(employees)
      .where(eq(employees.id, Number(preview.employeeId)))
      .for("update")
      .limit(1);
    if (!empRow) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تعديل بند الراتب",
          why: "الموظف المرتبط بالبند غير موجود في قاعدة البيانات",
          doThis: "تحقّق من بطاقة الموظف أو حدّث شاشة المسيّر",
        }),
      });
    }

    // Step 5: payrollLegalSettings
    const legalSettings = await getPayrollLegalSettings(tx);
    const currentLegalEvidence = buildPayrollLegalPolicyEvidence(legalSettings);

    // Step 6: payrollRuns FOR UPDATE -> payrollItems FOR UPDATE
    await prelockDraftPayrollRunsForEmployeeTx(
      tx,
      Number(preview.employeeId),
      runPreview.period,
    );
    const [run] = await tx
      .select()
      .from(payrollRuns)
      .where(eq(payrollRuns.id, Number(preview.runId)))
      .for("update")
      .limit(1);
    if (!run) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "المسيّر غير موجود",
      });
    }
    const [item] = await tx
      .select()
      .from(payrollItems)
      .where(eq(payrollItems.id, itemId))
      .for("update")
      .limit(1);
    if (
      !item ||
      Number(item.runId) !== Number(run.id) ||
      Number(item.employeeId) !== Number(preview.employeeId) ||
      Number(item.revisionNo) !== Number(run.revisionNo)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تغيّر بند المسيّر أثناء بدء التعديل — أعد المحاولة.",
      });
    }
    if (run.status !== "draft") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن تعديل البنود إلا والمسيّر مسودة",
      });
    }

    // SP-03: فحص البصمات المفتوحة من جدول الحضور مباشرةً بدلاً من الاعتماد على نص "تنبيه:"
    await assertNoOpenAttendanceForEmployeesTx(
      tx,
      [Number(item.employeeId)],
      run.period,
      "لا يمكن تعديل بند المسيّر",
    );

    const hasAmountChange =
      input.overtime != null ||
      input.deductions != null ||
      input.manualWageReduction != null;

    // Step 7.2 & 7.2b: قفل المكافآت الفورية وتعويضات الإجازات بالترتيب الرتيب نفسه المعتمد في recomputeDraftPayrollItemTx
    await tx
      .select({ id: employeeSpotBonuses.id })
      .from(employeeSpotBonuses)
      .where(
        and(
          eq(employeeSpotBonuses.employeeId, Number(item.employeeId)),
          eq(employeeSpotBonuses.disbursementType, "PAYROLL_ADDITION"),
        ),
      )
      .orderBy(asc(employeeSpotBonuses.id))
      .for("update");
    await tx
      .select({ id: leaveRequests.id })
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.employeeId, Number(item.employeeId)),
          eq(leaveRequests.leaveType, LEAVE_ENCASHMENT_TYPE),
        ),
      )
      .orderBy(asc(leaveRequests.id))
      .for("update");

    // Step 7.3 -> Step 7.4: employeePenalties FOR UPDATE قبل payrollPenaltyAllocations FOR UPDATE
    if (!item.penaltySnapshotComplete && hasAmountChange) {
      const [legacy] = await tx
        .select({ id: employeePenalties.id })
        .from(employeePenalties)
        .where(
          and(
            eq(employeePenalties.payrollRunId, Number(run.id)),
            eq(employeePenalties.employeeId, Number(item.employeeId)),
          ),
        )
        .orderBy(asc(employeePenalties.id))
        .for("update")
        .limit(1);
      if (legacy) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تعديل بند الراتب",
            why: `العقوبة #${legacy.id} مرتبطة بالمسودة دون مقدار تخصيص مثبت`,
            doThis: "احذف المسودة غير المعتمدة وأعد توليدها قبل تعديل المبالغ",
          }),
        });
      }
    }
    const penaltySources = await readPenaltySourcesTx(
      tx,
      [Number(item.employeeId)],
      run.period,
      true,
      Number(run.id),
    );
    const allocations = await tx
      .select({ amount: payrollPenaltyAllocations.amount })
      .from(payrollPenaltyAllocations)
      .where(eq(payrollPenaltyAllocations.itemId, itemId))
      .orderBy(asc(payrollPenaltyAllocations.id))
      .for("update");
    const penaltyPart = round2(
      allocations.reduce((sum, row) => sum.plus(money(row.amount)), money(0)),
    );
    await assertRunPenaltyAllocationsTx(tx, Number(run.id));

    // Step 7.5 -> Step 7.6: employeeLoanRequests FOR SHARE قبل employeeAdvances FOR UPDATE
    await tx
      .select({ id: employeeLoanRequests.id })
      .from(employeeLoanRequests)
      .where(
        and(
          eq(employeeLoanRequests.employeeId, Number(item.employeeId)),
          inArray(employeeLoanRequests.status, ["PENDING", "APPROVED"]),
        ),
      )
      .orderBy(asc(employeeLoanRequests.id))
      .for("share");
    const priorityAdvances = await tx
      .select()
      .from(employeeAdvances)
      .where(
        and(
          eq(employeeAdvances.employeeId, Number(item.employeeId)),
          eq(employeeAdvances.status, "ACTIVE"),
        ),
      )
      .orderBy(asc(employeeAdvances.id))
      .for("update");

    const overtime =
      input.overtime != null ? money(input.overtime) : money(item.overtime);
    if (overtime.isNegative()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "العمل الإضافي لا يكون سالباً",
      });
    }

    const advancePart = round2(money(item.advanceDeduction));
    const statutoryPart = round2(
      money(item.socialSecurityEmployee).plus(money(item.incomeTax)),
    );
    const leaveDeduction = round2(money(item.leaveDeduction));
    const suspensionDeduction = round2(money(item.suspensionDeduction));
    const priorNonPenaltyReduction = Decimal.max(
      0,
      round2(money(item.wageReduction).minus(penaltyPart)),
    );
    const priorManualWageReduction = Decimal.max(
      0,
      round2(
        priorNonPenaltyReduction
          .minus(leaveDeduction)
          .minus(suspensionDeduction),
      ),
    );

    let targetManualWageReduction: Decimal;
    if (input.manualWageReduction != null) {
      const manualVal = money(input.manualWageReduction);
      if (manualVal.isNegative()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا يمكن حفظ الاستقطاع اليدوي",
            why: "قيمة الاستقطاع اليدوي المُدخلة سالبة",
            doThis: "أدخل مبلغ استقطاع صفرياً أو موجباً ثم أعد المحاولة",
          }),
        });
      }
      targetManualWageReduction = round2(manualVal);
    } else if (input.deductions != null) {
      const deductions = money(input.deductions);
      if (deductions.isNegative()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "الاستقطاع لا يكون سالباً",
        });
      }
      const baseFloor = round2(
        advancePart.plus(statutoryPart).plus(penaltyPart),
      );
      if (deductions.lt(baseFloor)) {
        if (penaltyPart.gt(0)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "لا يمكن تخفيض الاستقطاع دون المبلغ المثبت",
              why: `يتضمن البند عقوبات مخصصة بمبلغ ${toDbMoney(penaltyPart)} إضافةً للسلفة والاستقطاعات القانونية`,
              doThis: "راجع العقوبة وأعد توليد المسودة قبل تغييرها",
            }),
          });
        }
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: statutoryPart.gt(0)
            ? `الاستقطاع لا يقلّ عن الاستقطاعات المولَّدة إلزاميّاً (سلفة ${toDbMoney(advancePart)} + قانونية ${toDbMoney(statutoryPart)}) — لتغييرها ألغِ المسودة وعدِّل الإعدادات/السلفة ثم أعد التوليد`
            : `الاستقطاع لا يقلّ عن استقطاع السلفة المولَّد (${toDbMoney(advancePart)}) — لتغييره ألغِ المسودة وعدِّل السلفة ثم أعد التوليد`,
        });
      }
      const fullFloor = round2(
        baseFloor.plus(leaveDeduction).plus(suspensionDeduction),
      );
      if (deductions.lt(fullFloor)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا يمكن تخفيض الاستقطاع دون خصم الإجازة أو الإيقاف المثبت",
            why: `يتضمن البند استقطاعات إجازة/إيقاف بمبلغ ${toDbMoney(leaveDeduction.plus(suspensionDeduction))} د.ع لا تُحذف يدوياً`,
            doThis: "عدّل طلب الإجازة أو قرار الإيقاف وأعد توليد المسودة",
          }),
        });
      }
      targetManualWageReduction = Decimal.max(
        0,
        round2(deductions.minus(fullFloor)),
      );
    } else {
      targetManualWageReduction = priorManualWageReduction;
    }

    const effectiveGross = effectivePayrollItemGross(item);
    const candidateLevel0 = round2(
      leaveDeduction.plus(suspensionDeduction).plus(targetManualWageReduction),
    );
    const monthly = item.payType === "monthly";
    const isZeroBaseTerminated =
      money(item.gross).isZero() &&
      (empRow.employmentStatus === "terminated" ||
        (empRow.terminationDate != null &&
          String(empRow.terminationDate).slice(0, 7) <= run.period));
    const basicForLegal = monthly
      ? Decimal.max(
          0,
          round2(money(item.gross).minus(money(item.allowances))),
        )
      : round2(money(item.gross));
    const preserveLegacyV2Statutory =
      Number(run.snapshotVersion ?? 2) <= 2 &&
      input.manualWageReduction == null;
    const statutoryInputsUnchanged =
      preserveLegacyV2Statutory ||
      (candidateLevel0.eq(priorNonPenaltyReduction) &&
        run.legalPolicyHash != null &&
        run.legalPolicyHash === currentLegalEvidence.hash);
    const candidateLegal = isZeroBaseTerminated
      ? {
          socialSecurityEmployee: money(0),
          incomeTax: money(0),
        }
      : statutoryInputsUnchanged
        ? {
            socialSecurityEmployee: round2(money(item.socialSecurityEmployee)),
            incomeTax: round2(money(item.incomeTax)),
          }
        : effectiveGross.lte(0)
          ? {
              socialSecurityEmployee: money(0),
              incomeTax: money(0),
            }
          : computeLegalComponents(legalSettings, {
              basic: Decimal.max(0, round2(basicForLegal.minus(candidateLevel0))),
              gross: Decimal.max(0, round2(effectiveGross.minus(candidateLevel0))),
              dailyRate: round2(basicForLegal.div(30)),
            });
    const candidateStatutory = round2(
      candidateLegal.socialSecurityEmployee.plus(candidateLegal.incomeTax),
    );

    const priorityAdvanceDue = round2(
      priorityAdvances
        .filter(
          (adv) =>
            adv.sourceType === "SALARY_ADVANCE" ||
            adv.sourceType === "INSTALLMENT_LOAN",
        )
        .reduce(
          (sum, adv) =>
            sum.plus(computeDueAdvanceAmountForPeriod(adv, run.period)),
          money(0),
        ),
    );
    const capBase = Decimal.max(
      0,
      round2(
        effectiveGross
          .plus(overtime)
          .plus(money(item.commission))
          .minus(candidateStatutory)
          .minus(candidateLevel0),
      ),
    );
    const priorityTaken = round2(Decimal.min(capBase, priorityAdvanceDue));
    const remainingForPenalty = Decimal.max(
      0,
      round2(capBase.minus(priorityTaken)),
    );
    if (
      resolvePenaltyDeductionCap({
        remainingWage: remainingForPenalty,
        absorbableWage: capBase,
        rawPenalty: penaltyPart,
        enforceTenPercentPenaltyCap: legalSettings.enforceTenPercentPenaltyCap,
      }).lt(penaltyPart)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن حفظ تغيير الأجر",
          why: "يصبح استقطاع العقوبة المثبت أعلى من الحد المطبق في النظام",
          doThis: "أعد توليد المسودة بعد تصحيح الأجر والقرار",
        }),
      });
    }
    if (item.penaltySnapshotComplete && hasAmountChange) {
      const stillDue = penaltySources.reduce(
        (sum, source) => sum.plus(source.remaining).plus(source.futureReserved),
        money(0),
      );
      const expected = resolvePenaltyDeductionCap({
        remainingWage: remainingForPenalty,
        absorbableWage: capBase,
        rawPenalty: round2(stillDue.plus(penaltyPart)),
        enforceTenPercentPenaltyCap: legalSettings.enforceTenPercentPenaltyCap,
      });
      if (!expected.eq(penaltyPart)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تعديل بند الراتب",
            why: "سيغيّر الأجر أو الاستقطاع مقدار العقوبة الواجب التقاطها لهذه الفترة",
            doThis:
              "احذف المسودة وأعد توليد المسيّر بعد تصحيح مصادر الأجر والعقوبات",
          }),
        });
      }
    }

    const candidateTotalDeductions = round2(
      candidateLevel0
        .plus(penaltyPart)
        .plus(candidateStatutory)
        .plus(advancePart),
    );
    const candidateNet = computeNet(
      effectiveGross,
      overtime,
      money(item.commission),
      candidateTotalDeductions,
    );
    if (candidateNet.isNegative()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "لا يمكن أن يكون صافي راتب أي موظف سالباً — خفّض الاستقطاع إلى حد الأجر المستحق.",
      });
    }

    await tx
      .update(payrollItems)
      .set({
        overtime: toDbMoney(overtime),
        note:
          input.note !== undefined ? input.note?.trim() || null : item.note,
      })
      .where(eq(payrollItems.id, itemId));

    await recomputeDraftPayrollItemTx(tx, {
      employeeId: Number(item.employeeId),
      runId: Number(run.id),
      itemId,
      manualWageReduction: targetManualWageReduction,
      preserveStatutory: preserveLegacyV2Statutory,
    });

    if (actor) {
      // The last person who changes a financial amount becomes the maker for SOD purposes.
      await tx
        .update(payrollRuns)
        .set({ createdBy: actor.userId })
        .where(eq(payrollRuns.id, Number(item.runId)));
    }
    return Number(item.runId);
  }).then((runId) => getRun(runId));
}
