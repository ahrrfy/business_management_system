import { and, eq, inArray } from "drizzle-orm";
import Decimal from "decimal.js";
import { payrollItems, payrollRuns } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { money, round2, toDbMoney } from "../money";
import {
  computeNet,
  effectivePayrollItemGross,
  recomputeRunTotals,
} from "./helpers";
import { suggestDeductionsTx } from "../advances";
import { recomputeDraftPayrollItemTx } from "./recomputeDraftItem";

/**
 * REPEATABLE READ keeps the transaction's first plain snapshot even after a
 * row-lock wait. Totals used by a financial writer must therefore come from a
 * current locking read, including unchanged items committed while it waited.
 */
async function recomputeRunTotalsCurrentTx(tx: Tx, runId: number): Promise<void> {
  await recomputeRunTotals(tx, runId, { lockForUpdate: true });
}

function computeCandidateAdvanceDeduction(
  item: {
    snapshotVersion: number | null;
    gross: string;
    spotBonus: string | null;
    leaveEncashment: string | null;
    overtime: string;
    commission: string;
    deductions: string;
    wageReduction: string;
    advanceDeduction: string;
    socialSecurityEmployee: string;
    incomeTax: string;
  },
  suggestedAdvance: Decimal,
) {
  const statutoryDeduction = round2(
    money(item.socialSecurityEmployee).plus(money(item.incomeTax)),
  );
  const wageReduction = money(item.wageReduction);
  const oldAdvance = money(item.advanceDeduction);
  const manualExtraDeduction = Decimal.max(
    0,
    round2(
      money(item.deductions)
        .minus(oldAdvance)
        .minus(statutoryDeduction)
        .minus(wageReduction),
    ),
  );
  const effectiveGross = effectivePayrollItemGross(item);
  const grossEarned = round2(
    effectiveGross.plus(money(item.overtime)).plus(money(item.commission)),
  );
  const absorbableWage = Decimal.max(
    0,
    round2(
      grossEarned
        .minus(wageReduction)
        .minus(statutoryDeduction)
        .minus(manualExtraDeduction),
    ),
  );
  const newAdvanceDeduction = round2(
    Decimal.min(suggestedAdvance, absorbableWage),
  );
  return {
    statutoryDeduction,
    wageReduction,
    oldAdvance,
    manualExtraDeduction,
    effectiveGross,
    newAdvanceDeduction,
  };
}

/**
 * مزامنة تلقائية لاستقطاعات السلف لجميع بنود مسيّر الرواتب (حالة draft فقط).
 * يُستدعى داخل معاملة الاعتماد `approveRun` (التي تحمل قفل Step 4 `employees FOR UPDATE` مسبقاً)
 * لضمان التقاط أي سلفة مُنحت أو اعتُمدت أو أُلغيت بين توليد المسودة واعتمادها دون كسر ترتيب الأقفال.
 * عند تغيّر استقطاع السلفة لبند v2 حديث (`penaltySnapshotComplete === true`) يمر عبر
 * `recomputeDraftPayrollItemTx` لصون شلال الأولوية (0–5) وتخصيصات العقوبات؛ وعند عدم تغيّر السلفة
 * لا يُحدث أي تعديل فلا يمسّ لقطات v1 التاريخية ولا تخصيصات الأشهر المعاد فتحها.
 */
export async function syncAllAdvancesForDraftRunTx(
  tx: Tx,
  runId: number,
): Promise<boolean> {
  const [run] = await tx
    .select({
      id: payrollRuns.id,
      status: payrollRuns.status,
      period: payrollRuns.period,
      revisionNo: payrollRuns.revisionNo,
    })
    .from(payrollRuns)
    .where(eq(payrollRuns.id, runId))
    .for("update")
    .limit(1);

  if (!run || run.status !== "draft") return false;

  const items = await tx
    .select()
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.runId, runId),
        eq(payrollItems.revisionNo, Number(run.revisionNo)),
      ),
    )
    .orderBy(payrollItems.id)
    .for("update");

  if (items.length === 0) return false;

  const employeeIds = items.map((i) => Number(i.employeeId));
  const advanceMap = await suggestDeductionsTx(tx, employeeIds, run.period, {
    lockCurrent: true,
  });

  let hasChanges = false;
  let needsLegacyTotalsRecompute = false;

  for (const item of items) {
    const empId = Number(item.employeeId);
    const suggestedAdvance =
      advanceMap.get(empId)?.suggested ?? new Decimal(0);
    const calc = computeCandidateAdvanceDeduction(item, suggestedAdvance);

    if (!calc.newAdvanceDeduction.eq(calc.oldAdvance)) {
      if (Boolean(item.penaltySnapshotComplete)) {
        await recomputeDraftPayrollItemTx(tx, {
          employeeId: empId,
          runId,
          itemId: Number(item.id),
          preserveStatutory: true,
          employeeAlreadyLocked: true,
        });
      } else {
        const newDeductions = round2(
          calc.newAdvanceDeduction
            .plus(calc.statutoryDeduction)
            .plus(calc.wageReduction)
            .plus(calc.manualExtraDeduction),
        );
        const newNet = computeNet(
          calc.effectiveGross,
          money(item.overtime),
          money(item.commission),
          newDeductions,
        );
        await tx
          .update(payrollItems)
          .set({
            advanceDeduction: toDbMoney(calc.newAdvanceDeduction),
            deductions: toDbMoney(newDeductions),
            net: toDbMoney(newNet),
          })
          .where(eq(payrollItems.id, Number(item.id)));
        needsLegacyTotalsRecompute = true;
      }
      hasChanges = true;
    }
  }

  if (needsLegacyTotalsRecompute) {
    await recomputeRunTotalsCurrentTx(tx, runId);
  }

  return hasChanges;
}

/**
 * مزامنة تلقائية فورية لسلفة موظف في أي مسودة مسيّر رواتب مفتوحة.
 * المُستدعي يملك قفل `employees(employeeId) FOR UPDATE` مسبقاً ⇒ نقفل `payrollRuns -> payrollItems -> advances`.
 * للبنود الحديثة (`penaltySnapshotComplete === true`) نمرّ عبر `recomputeDraftPayrollItemTx`
 * لصون شلال الأولوية (0–5) وتخصيصات العقوبات مع `employeeAlreadyLocked: true`.
 */
export async function autoSyncEmployeeAdvanceToDraftPayrollTx(
  tx: Tx,
  employeeId: number,
  payrollPeriod?: string,
): Promise<void> {
  const draftRuns = await tx
    .select({
      id: payrollRuns.id,
      period: payrollRuns.period,
      revisionNo: payrollRuns.revisionNo,
    })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.status, "draft"),
        payrollPeriod != null
          ? eq(payrollRuns.period, payrollPeriod)
          : undefined,
      ),
    )
    .orderBy(payrollRuns.id)
    .for("update");

  if (draftRuns.length === 0) return;

  const lockedItems = await tx
    .select({
      itemId: payrollItems.id,
      runId: payrollItems.runId,
      revisionNo: payrollItems.revisionNo,
      employeeId: payrollItems.employeeId,
      snapshotVersion: payrollItems.snapshotVersion,
      penaltySnapshotComplete: payrollItems.penaltySnapshotComplete,
      gross: payrollItems.gross,
      spotBonus: payrollItems.spotBonus,
      leaveEncashment: payrollItems.leaveEncashment,
      overtime: payrollItems.overtime,
      commission: payrollItems.commission,
      deductions: payrollItems.deductions,
      wageReduction: payrollItems.wageReduction,
      advanceDeduction: payrollItems.advanceDeduction,
      socialSecurityEmployee: payrollItems.socialSecurityEmployee,
      incomeTax: payrollItems.incomeTax,
    })
    .from(payrollItems)
    .where(
      inArray(
        payrollItems.runId,
        draftRuns.map((run) => Number(run.id)),
      ),
    )
    .orderBy(payrollItems.runId, payrollItems.id)
    .for("update");

  const legacyAffectedRuns = new Set<number>();

  for (const run of draftRuns) {
    const draftItems = lockedItems.filter(
      (item) =>
        Number(item.runId) === Number(run.id) &&
        Number(item.revisionNo) === Number(run.revisionNo) &&
        Number(item.employeeId) === employeeId,
    );
    if (draftItems.length === 0) continue;
    const advanceMap = await suggestDeductionsTx(tx, [employeeId], run.period, {
      lockCurrent: true,
    });
    const suggestedAdvance =
      advanceMap.get(employeeId)?.suggested ?? new Decimal(0);

    for (const item of draftItems) {
      const calc = computeCandidateAdvanceDeduction(item, suggestedAdvance);
      if (!calc.newAdvanceDeduction.eq(calc.oldAdvance)) {
        if (Boolean(item.penaltySnapshotComplete)) {
          await recomputeDraftPayrollItemTx(tx, {
            employeeId,
            runId: Number(run.id),
            itemId: Number(item.itemId),
            preserveStatutory: true,
            employeeAlreadyLocked: true,
          });
        } else {
          const newDeductions = round2(
            calc.newAdvanceDeduction
              .plus(calc.statutoryDeduction)
              .plus(calc.wageReduction)
              .plus(calc.manualExtraDeduction),
          );
          const newNet = computeNet(
            calc.effectiveGross,
            money(item.overtime),
            money(item.commission),
            newDeductions,
          );
          await tx
            .update(payrollItems)
            .set({
              advanceDeduction: toDbMoney(calc.newAdvanceDeduction),
              deductions: toDbMoney(newDeductions),
              net: toDbMoney(newNet),
            })
            .where(eq(payrollItems.id, Number(item.itemId)));
          legacyAffectedRuns.add(Number(run.id));
        }
      }
    }
  }

  for (const runId of Array.from(legacyAffectedRuns)) {
    await recomputeRunTotalsCurrentTx(tx, runId);
  }
}
