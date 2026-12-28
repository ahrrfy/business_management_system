import { and, asc, eq, inArray } from "drizzle-orm";
import { employees, payrollItems, payrollRuns } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { money } from "../money";
import { recomputeDraftPayrollItemTx } from "./recomputeDraftItem";

/**
 * مزامنة تلقائية لاستقطاعات السلف لجميع بنود مسيّر الرواتب (حالة draft فقط).
 * يُستدعى داخل معاملة الاعتماد `approveRun` لضمان التقاط أي سلفة مُنحت أو اعتُمدت أو أُلغيت
 * بين وقت توليد المسودة ووقت اعتمادها النهائي.
 * يمر عبر `recomputeDraftPayrollItemTx` حتى يبقى شلال الأولوية (0–5) وتخصيصات العقوبات
 * `payrollPenaltyAllocations` متسقة تماماً دون أي انعكاس أولويات.
 */
export async function syncAllAdvancesForDraftRunTx(tx: Tx, runId: number): Promise<boolean> {
  const [runPreview] = await tx
    .select({
      id: payrollRuns.id,
      status: payrollRuns.status,
      revisionNo: payrollRuns.revisionNo,
    })
    .from(payrollRuns)
    .where(eq(payrollRuns.id, runId))
    .limit(1);

  if (!runPreview || runPreview.status !== "draft") return false;

  const itemPreviews = await tx
    .select({
      id: payrollItems.id,
      employeeId: payrollItems.employeeId,
    })
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.runId, runId),
        eq(payrollItems.revisionNo, Number(runPreview.revisionNo)),
      ),
    )
    .orderBy(asc(payrollItems.employeeId), asc(payrollItems.id));

  if (itemPreviews.length === 0) return false;

  // Strict global lock order: Step 4 employees (id ASC) -> Step 6 payrollRuns -> payrollItems
  const employeeIds = Array.from(
    new Set(itemPreviews.map((i) => Number(i.employeeId))),
  ).sort((a, b) => a - b);
  await tx
    .select({ id: employees.id })
    .from(employees)
    .where(inArray(employees.id, employeeIds))
    .orderBy(asc(employees.id))
    .for("update");

  const [run] = await tx
    .select({
      id: payrollRuns.id,
      status: payrollRuns.status,
      revisionNo: payrollRuns.revisionNo,
    })
    .from(payrollRuns)
    .where(eq(payrollRuns.id, runId))
    .for("update")
    .limit(1);

  if (!run || run.status !== "draft") return false;

  const items = await tx
    .select({
      id: payrollItems.id,
      employeeId: payrollItems.employeeId,
      advanceDeduction: payrollItems.advanceDeduction,
      deductions: payrollItems.deductions,
      wageReduction: payrollItems.wageReduction,
      net: payrollItems.net,
    })
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.runId, runId),
        eq(payrollItems.revisionNo, Number(run.revisionNo)),
      ),
    )
    .orderBy(asc(payrollItems.employeeId), asc(payrollItems.id))
    .for("update");

  if (items.length === 0) return false;

  let hasChanges = false;
  for (const item of items) {
    const res = await recomputeDraftPayrollItemTx(tx, {
      employeeId: Number(item.employeeId),
      runId,
      itemId: Number(item.id),
      preserveStatutory: true,
    });
    const summary = res.items.find((s) => s.itemId === Number(item.id));
    if (
      summary &&
      (!money(summary.advanceDeduction).eq(money(item.advanceDeduction)) ||
        !money(summary.deductions).eq(money(item.deductions)) ||
        !money(summary.wageReduction).eq(money(item.wageReduction)) ||
        !money(summary.net).eq(money(item.net)))
    ) {
      hasChanges = true;
    }
  }

  return hasChanges;
}

/**
 * مزامنة تلقائية فورية لسلفة موظف في أي مسودة مسيّر رواتب مفتوحة عبر
 * المحرك الموحد `recomputeDraftPayrollItemTx` لصون شلال الأولوية 0–5 وتخصيصات العقوبات.
 */
export async function autoSyncEmployeeAdvanceToDraftPayrollTx(
  tx: Tx,
  employeeId: number,
  payrollPeriod?: string,
): Promise<void> {
  await recomputeDraftPayrollItemTx(tx, {
    employeeId,
    period: payrollPeriod,
    preserveStatutory: true,
  });
}
