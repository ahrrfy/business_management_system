// قراءة مسيّرات الرواتب: قائمة المسيّرات ومسيّر واحد ببنوده (مع بيانات الموظف المعروضة).
import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { fullEmployeeName } from "@shared/hr";
import {
  accountingEntries,
  employeeAdvances,
  employees,
  payrollAccountingEvents,
  payrollItems,
  payrollObligations,
  payrollRemittanceRequests,
  payrollRuns,
  receipts,
  users,
} from "../../../drizzle/schema";
import { requireDb } from "../tx";
import { filterDisbursedActiveAdvancesTx } from "../advances";
import { money, round2, toDateStr, toDbMoney } from "../money";
import { readLockedPenaltyBreakdownsTx } from "./penaltyRead";
import {
  buildPayslipDtosForRunTx,
  buildPayslipDtoTx,
  listEmployeePayslips,
} from "./payslipDto";
import {
  assertSalaryReceiptEvidence,
  readSalarySettlementEvidence,
} from "./settlementEvidence";

export { listEmployeePayslips };

/**
 * وقت آخر دفعة راتب فعالة لبند الموظف في مراجعة المسيّر الحالية.
 * لا يُستعمل `payrollRuns.paidAt` هنا لأنه يثبت إغلاق المسيّر ككل، لا قبض هذا الموظف.
 */
export function activeEmployeeSalaryPaidAtSql() {
  return sql<Date | null>`(
    SELECT MAX(payment.\`occurredAt\`)
    FROM \`payrollAccountingEvents\` payment
    INNER JOIN \`payrollObligations\` obligation
      ON obligation.\`id\` = payment.\`obligationId\`
    INNER JOIN \`accountingEntries\` paymentEntry
      ON paymentEntry.\`id\` = payment.\`accountingEntryId\`
    LEFT JOIN \`receipts\` paymentReceipt
      ON paymentReceipt.\`id\` = payment.\`receiptId\`
    WHERE payment.\`runId\` = ${payrollRuns.id}
      AND payment.\`revisionNo\` = ${payrollRuns.revisionNo}
      AND payment.\`payrollAccountingEventKind\` = 'SALARY_PAYMENT'
      AND obligation.\`itemId\` = ${payrollItems.id}
      AND obligation.\`employeeId\` = ${payrollItems.employeeId}
      AND (
        obligation.\`branchIdSnapshot\` = payment.\`branchIdSnapshot\`
        OR (
          CAST(JSON_UNQUOTE(JSON_EXTRACT(payment.\`settlementEvidence\`, '$.branchId')) AS UNSIGNED) = obligation.\`branchIdSnapshot\`
          AND CAST(JSON_UNQUOTE(JSON_EXTRACT(payment.\`settlementEvidence\`, '$.payingBranchId')) AS UNSIGNED) = payment.\`branchIdSnapshot\`
        )
      )
      AND obligation.\`payrollObligationKind\` = 'SALARY_NET'
      AND obligation.\`payrollObligationStatus\` = 'SETTLED'
      AND obligation.\`remainingAmount\` = 0
      AND paymentEntry.\`entryType\` = 'PAYMENT_OUT'
      AND paymentEntry.\`branchId\` = payment.\`branchIdSnapshot\`
      AND (
        paymentEntry.\`postingProfile\` IS NULL
        OR paymentEntry.\`postingProfile\` = 'PAYMENT_OUT_PAYROLL_NET'
      )
      AND (
        (
          payment.\`receiptId\` IS NOT NULL
          AND paymentReceipt.\`id\` IS NOT NULL
          AND paymentReceipt.\`receiptStatus\` = 'COMPLETED'
          AND paymentReceipt.\`receiptApprovalStatus\` = 'APPROVED'
          AND paymentReceipt.\`direction\` = 'OUT'
          AND paymentReceipt.\`amount\` > 0
          AND paymentReceipt.\`branchId\` = payment.\`branchIdSnapshot\`
          AND paymentEntry.\`receiptId\` = paymentReceipt.\`id\`
          AND paymentEntry.\`amount\` = paymentReceipt.\`amount\`
        )
        OR (
          payment.\`receiptId\` IS NULL
          AND paymentEntry.\`receiptId\` IS NULL
          AND paymentEntry.\`amount\` = 0
          AND JSON_UNQUOTE(JSON_EXTRACT(payment.\`settlementEvidence\`, '$.actualPayout')) = '0.00'
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM \`payrollAccountingEvents\` paymentReturn
        WHERE paymentReturn.\`payrollAccountingEventKind\` = 'SALARY_PAYMENT_RETURN'
          AND paymentReturn.\`reversalOfId\` = payment.\`id\`
      )
  )`;
}

export async function listRuns() {
  const db = requireDb();
  const rows = await db
    .select()
    .from(payrollRuns)
    .orderBy(desc(payrollRuns.period), desc(payrollRuns.id));
  const [payments, allItems, revEvents, revObligations] = await Promise.all([
    db
      .select({
        event: payrollAccountingEvents,
        amount: accountingEntries.amount,
        receiptAmount: receipts.amount,
        receipt: receipts,
        receiptStatus: receipts.status,
      })
      .from(payrollAccountingEvents)
      .innerJoin(
        payrollRuns,
        and(
          eq(payrollAccountingEvents.runId, payrollRuns.id),
          eq(payrollAccountingEvents.revisionNo, payrollRuns.revisionNo),
        ),
      )
      .innerJoin(
        accountingEntries,
        eq(payrollAccountingEvents.accountingEntryId, accountingEntries.id),
      )
      .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
      .where(
        and(
          eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT"),
          sql`NOT EXISTS (SELECT 1 FROM payrollAccountingEvents reversed WHERE reversed.reversalOfId = ${payrollAccountingEvents.id})`,
        ),
      ),
    db
      .select()
      .from(payrollItems)
      .innerJoin(
        payrollRuns,
        and(
          eq(payrollItems.runId, payrollRuns.id),
          eq(payrollItems.revisionNo, payrollRuns.revisionNo),
        ),
      ),
    db
      .select({
        runId: payrollAccountingEvents.runId,
        revisionNo: payrollAccountingEvents.revisionNo,
        sourceKey: payrollAccountingEvents.sourceKey,
      })
      .from(payrollAccountingEvents)
      .where(eq(payrollAccountingEvents.eventKind, "ACCRUAL_REVERSAL")),
    db
      .select({
        runId: payrollObligations.runId,
        revisionNo: payrollObligations.revisionNo,
        itemId: payrollObligations.itemId,
        status: payrollObligations.status,
      })
      .from(payrollObligations),
  ]);

  const reversedKeys = new Set(revEvents.map((ev) => ev.sourceKey));
  const obsByItem = new Map<string, string[]>();
  for (const ob of revObligations) {
    if (ob.runId == null || ob.itemId == null) continue;
    const k = `${Number(ob.runId)}:${Number(ob.revisionNo)}:${Number(ob.itemId)}`;
    const arr = obsByItem.get(k) ?? [];
    arr.push(ob.status);
    obsByItem.set(k, arr);
  }

  const itemsByRun = new Map<number, Array<typeof payrollItems.$inferSelect>>();
  for (const joined of allItems) {
    const it = joined.payrollItems;
    const rid = Number(it.runId);
    const list = itemsByRun.get(rid) ?? [];
    list.push(it);
    itemsByRun.set(rid, list);
  }

  return rows.map((run) => {
    const active = payments
      .filter((row) => row.event.runId === run.id)
      .filter((row) => {
        const evidence = readSalarySettlementEvidence(
          row.event.settlementEvidence,
          row.event.sourceHash,
        );
        assertSalaryReceiptEvidence(evidence, {
          event: row.event,
          receipt: row.receipt,
          entryAmount: row.amount,
          reversed: false,
        });
        return (
          row.receiptStatus === "COMPLETED" ||
          (row.event.receiptId == null && evidence != null)
        );
      });

    const revNo = Number(run.revisionNo);
    const runItems = itemsByRun.get(Number(run.id)) ?? [];
    const activeItems = runItems.filter((it) => {
      const k = `${Number(run.id)}:${revNo}:${Number(it.id)}`;
      const statuses = obsByItem.get(k) ?? [];
      const reversed =
        reversedKeys.has(`PAYROLL:ACCRUAL-REV:${k}`) ||
        (statuses.length > 0 && statuses.every((st) => st === "REVERSED"));
      return !reversed;
    });

    const hasItems = runItems.length > 0;
    const itemGross = (it: typeof payrollItems.$inferSelect) =>
      Number(it.snapshotVersion ?? 2) >= 3
        ? money(it.gross)
            .plus(money(it.spotBonus ?? 0))
            .plus(money(it.leaveEncashment ?? 0))
        : money(it.gross);

    return {
      ...run,
      activeEmployeeCount:
        run.status === "cancelled"
          ? 0
          : hasItems
            ? new Set(activeItems.map((it) => Number(it.employeeId))).size
            : Number(run.employeeCount),
      activeTotalGross:
        run.status === "cancelled"
          ? "0.00"
          : hasItems
            ? activeItems
                .reduce((s, it) => s.plus(itemGross(it)), money(0))
                .toFixed(2)
            : money(run.totalGross).toFixed(2),
      activeTotalOvertime:
        run.status === "cancelled"
          ? "0.00"
          : hasItems
            ? activeItems
                .reduce((s, it) => s.plus(money(it.overtime)), money(0))
                .toFixed(2)
            : money(run.totalOvertime).toFixed(2),
      activeTotalCommission:
        run.status === "cancelled"
          ? "0.00"
          : hasItems
            ? activeItems
                .reduce((s, it) => s.plus(money(it.commission)), money(0))
                .toFixed(2)
            : money(run.totalCommission).toFixed(2),
      activeTotalDeductions:
        run.status === "cancelled"
          ? "0.00"
          : hasItems
            ? activeItems
                .reduce((s, it) => s.plus(money(it.deductions)), money(0))
                .toFixed(2)
            : money(run.totalDeductions).toFixed(2),
      activeTotalAdvanceDeduction:
        run.status === "cancelled"
          ? "0.00"
          : hasItems
            ? activeItems
                .reduce((s, it) => s.plus(money(it.advanceDeduction)), money(0))
                .toFixed(2)
            : "0.00",
      activeTotalNet:
        run.status === "cancelled"
          ? "0.00"
          : hasItems
            ? activeItems
                .reduce((s, it) => s.plus(money(it.net)), money(0))
                .toFixed(2)
            : money(run.totalNet).toFixed(2),
      activeTotalIncomeTax:
        run.status === "cancelled"
          ? "0.00"
          : hasItems
            ? activeItems
                .reduce((s, it) => s.plus(money(it.incomeTax)), money(0))
                .toFixed(2)
            : money(run.totalIncomeTax).toFixed(2),
      activeTotalSocialSecurityEmployee:
        run.status === "cancelled"
          ? "0.00"
          : hasItems
            ? activeItems
                .reduce(
                  (s, it) => s.plus(money(it.socialSecurityEmployee)),
                  money(0),
                )
                .toFixed(2)
            : money(run.totalSocialSecurityEmployee).toFixed(2),
      activeTotalSocialSecurityEmployer:
        run.status === "cancelled"
          ? "0.00"
          : hasItems
            ? activeItems
                .reduce(
                  (s, it) => s.plus(money(it.socialSecurityEmployer)),
                  money(0),
                )
                .toFixed(2)
            : money(run.totalSocialSecurityEmployer).toFixed(2),
      activeTotalEndOfServiceAccrual:
        run.status === "cancelled"
          ? "0.00"
          : hasItems
            ? activeItems
                .reduce(
                  (s, it) => s.plus(money(it.endOfServiceAccrual)),
                  money(0),
                )
                .toFixed(2)
            : money(run.totalEndOfServiceAccrual).toFixed(2),
      totalActualSalaryPaid: active
        .reduce((sum, row) => sum.plus(money(row.amount)), money(0))
        .toFixed(2),
      salarySettlementCount: active.length,
    };
  });
}

export async function getRun(id: number) {
  const db = requireDb();
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(payrollRuns)
      .where(eq(payrollRuns.id, id))
      .for("share").limit(1);
    if (!run) return null;
    const items = await tx
      .select({
        ...getTableColumns(payrollItems),
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
        position: employees.position,
        department: employees.department,
        colorTag: employees.colorTag,
        photoUrl: employees.photoUrl,
        employmentStatus: employees.employmentStatus,
        baseSalary: employees.salary,
        preferredPayoutMethod: employees.preferredPayoutMethod,
      })
      .from(payrollItems)
      .leftJoin(employees, eq(payrollItems.employeeId, employees.id))
      .where(
        and(
          eq(payrollItems.runId, id),
          eq(payrollItems.revisionNo, Number(run.revisionNo)),
        ),
      )
      .orderBy(payrollItems.id);
    const obligations = await tx
      .select()
      .from(payrollObligations)
      .where(eq(payrollObligations.runId, id))
      .orderBy(payrollObligations.revisionNo, payrollObligations.id);
    const accountingEvents = await tx
      .select()
      .from(payrollAccountingEvents)
      .where(eq(payrollAccountingEvents.runId, id))
      .orderBy(payrollAccountingEvents.revisionNo, payrollAccountingEvents.id);
    const salaryPayments = await tx
      .select({
        event: payrollAccountingEvents,
        obligation: payrollObligations,
        receipt: receipts,
        settlementEvidence: payrollAccountingEvents.settlementEvidence,
        sourceHash: payrollAccountingEvents.sourceHash,
        occurredAt: payrollAccountingEvents.occurredAt,
        employeeId: payrollObligations.employeeId,
        obligationId: payrollAccountingEvents.obligationId,
        eventId: payrollAccountingEvents.id,
        revisionNo: payrollAccountingEvents.revisionNo,
        receiptId: payrollAccountingEvents.receiptId,
        amount: receipts.amount,
        paymentDate: receipts.voucherDate,
        paymentMethod: receipts.paymentMethod,
        referenceNumber: receipts.referenceNumber,
        receiptStatus: receipts.status,
        createdByName: users.name,
      })
      .from(payrollAccountingEvents)
      .innerJoin(
        payrollObligations,
        eq(payrollAccountingEvents.obligationId, payrollObligations.id),
      )
      .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
      .leftJoin(users, eq(payrollAccountingEvents.createdBy, users.id))
      .where(
        and(
          eq(payrollAccountingEvents.runId, id),
          eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT"),
        ),
      )
      .orderBy(payrollAccountingEvents.revisionNo, payrollAccountingEvents.id);
    const reversedPaymentIds = new Set(
      accountingEvents
        .filter(
          (event) =>
            event.eventKind === "SALARY_PAYMENT_RETURN" &&
            event.reversalOfId != null,
        )
        .map((event) => Number(event.reversalOfId)),
    );
    const penaltyBreakdowns = await readLockedPenaltyBreakdownsTx(tx, [run], items.map((item) => Number(item.id)));
    const payslipByItemId = await buildPayslipDtosForRunTx(tx, { runId: id });
    const activeRevision = Number(run.revisionNo);
    const reversedSourceKeys = new Set(
      accountingEvents
        .filter(
          (event) =>
            event.eventKind === "ACCRUAL_REVERSAL" &&
            Number(event.revisionNo) === activeRevision,
        )
        .map((event) => event.sourceKey),
    );
    const obligationsByItem = new Map<number, typeof obligations>();
    for (const ob of obligations) {
      if (ob.itemId == null || Number(ob.revisionNo) !== activeRevision) continue;
      const list = obligationsByItem.get(Number(ob.itemId)) ?? [];
      list.push(ob);
      obligationsByItem.set(Number(ob.itemId), list);
    }
    const mappedItems = items.map((it) => {
      const penalty = penaltyBreakdowns.get(Number(it.id));
      const itemObs = obligationsByItem.get(Number(it.id)) ?? [];
      const isReversed =
        Number(it.revisionNo) !== activeRevision ||
        reversedSourceKeys.has(
          `PAYROLL:ACCRUAL-REV:${Number(run.id)}:${activeRevision}:${Number(it.id)}`,
        ) ||
        (itemObs.length > 0 && itemObs.every((o) => o.status === "REVERSED"));
      return {
        ...it,
        isReversed,
        employeeName: fullEmployeeName(it),
        penaltyDeduction:
          penalty?.penaltyDeduction ??
          (it.penaltySnapshotComplete ? "0.00" : null),
        penaltyLines: penalty?.penaltyLines ?? [],
        payslip: payslipByItemId.get(Number(it.id))!,
      };
    });
    const activeItems = mappedItems.filter((it) => !it.isReversed);
    const activeEmployeeIds = Array.from(
      new Set(activeItems.map((it) => Number(it.employeeId))),
    );
    const rawActiveMonthlyAdvances =
      run.status === "draft" && activeEmployeeIds.length > 0
        ? await tx
            .select({
              id: employeeAdvances.id,
              receiptId: employeeAdvances.receiptId,
              employeeId: employeeAdvances.employeeId,
              amount: employeeAdvances.amount,
              remaining: employeeAdvances.remaining,
              firstName: employees.firstName,
              fatherName: employees.fatherName,
              grandfatherName: employees.grandfatherName,
              lastName: employees.lastName,
            })
            .from(employeeAdvances)
            .leftJoin(employees, eq(employeeAdvances.employeeId, employees.id))
            .where(
              and(
                inArray(employeeAdvances.employeeId, activeEmployeeIds),
                eq(employeeAdvances.sourceType, "SALARY_ADVANCE"),
                eq(employeeAdvances.payrollPeriod, run.period),
                eq(employeeAdvances.status, "ACTIVE"),
              ),
            )
            .orderBy(employeeAdvances.id)
        : [];
    const activeMonthlyAdvances =
      rawActiveMonthlyAdvances.length > 0
        ? await filterDisbursedActiveAdvancesTx(tx, rawActiveMonthlyAdvances)
        : [];
    const poolByEmp = new Map<number, Decimal>();
    for (const it of activeItems) {
      poolByEmp.set(Number(it.employeeId), money(it.advanceDeduction));
    }
    const uncoveredSalaryAdvances: Array<{
      advanceId: number;
      employeeId: number;
      employeeName: string;
      advanceAmount: string;
      advanceRemaining: string;
      coveredAmount: string;
      uncoveredShortfall: string;
    }> = [];
    for (const adv of activeMonthlyAdvances) {
      const rem = money(adv.remaining);
      if (rem.lte(0)) continue;
      const empId = Number(adv.employeeId);
      const pool = poolByEmp.get(empId) ?? money(0);
      const covered = round2(Decimal.min(rem, pool));
      poolByEmp.set(empId, round2(pool.minus(covered)));
      const shortfall = round2(rem.minus(covered));
      if (shortfall.gt(0)) {
        uncoveredSalaryAdvances.push({
          advanceId: Number(adv.id),
          employeeId: empId,
          employeeName: fullEmployeeName(adv),
          advanceAmount: toDbMoney(money(adv.amount)),
          advanceRemaining: toDbMoney(rem),
          coveredAmount: toDbMoney(covered),
          uncoveredShortfall: toDbMoney(shortfall),
        });
      }
    }
    const itemGross = (it: (typeof mappedItems)[number]) =>
      Number(it.snapshotVersion ?? 2) >= 3
        ? money(it.gross)
            .plus(money(it.spotBonus ?? 0))
            .plus(money(it.leaveEncashment ?? 0))
        : money(it.gross);
    return {
      ...run,
      items: mappedItems,
      uncoveredSalaryAdvances,
      activeTotals: {
        employeeCount: new Set(activeItems.map((it) => Number(it.employeeId))).size,
        totalGross: activeItems
          .reduce((s, it) => s.plus(itemGross(it)), money(0))
          .toFixed(2),
        totalOvertime: activeItems
          .reduce((s, it) => s.plus(money(it.overtime)), money(0))
          .toFixed(2),
        totalCommission: activeItems
          .reduce((s, it) => s.plus(money(it.commission)), money(0))
          .toFixed(2),
        totalDeductions: activeItems
          .reduce((s, it) => s.plus(money(it.deductions)), money(0))
          .toFixed(2),
        totalAdvanceDeduction: activeItems
          .reduce((s, it) => s.plus(money(it.advanceDeduction)), money(0))
          .toFixed(2),
        totalNet: activeItems
          .reduce((s, it) => s.plus(money(it.net)), money(0))
          .toFixed(2),
        totalIncomeTax: activeItems
          .reduce((s, it) => s.plus(money(it.incomeTax)), money(0))
          .toFixed(2),
        totalSocialSecurityEmployee: activeItems
          .reduce((s, it) => s.plus(money(it.socialSecurityEmployee)), money(0))
          .toFixed(2),
        totalSocialSecurityEmployer: activeItems
          .reduce((s, it) => s.plus(money(it.socialSecurityEmployer)), money(0))
          .toFixed(2),
        totalEndOfServiceAccrual: activeItems
          .reduce((s, it) => s.plus(money(it.endOfServiceAccrual)), money(0))
          .toFixed(2),
      },
      obligations,
      accountingEvents,
      employeePaymentSnapshots: salaryPayments.map((payment) => {
        const evidence = readSalarySettlementEvidence(
          payment.settlementEvidence,
          payment.sourceHash,
        );
        assertSalaryReceiptEvidence(evidence, {
          event: payment.event,
          receipt: payment.receipt,
          obligation: payment.obligation,
          reversed: reversedPaymentIds.has(payment.eventId),
        });
        if (!payment.receiptId && !evidence)
          throw new Error("دليل تسوية الراتب بلا إيصال مفقود");
        return {
          employeeId:
            payment.employeeId == null ? null : Number(payment.employeeId),
          obligationId: Number(payment.obligationId),
          eventId: Number(payment.eventId),
          revisionNo: Number(payment.revisionNo),
          active:
            (payment.receiptStatus === "COMPLETED" ||
              (!payment.receiptId && evidence != null)) &&
            !reversedPaymentIds.has(Number(payment.eventId)),
          amount: evidence?.actualPayout ?? payment.amount!,
          entitlementSettled: evidence?.entitlementSettled ?? null,
          signedDifference: evidence?.signedDifference ?? null,
          classification: evidence?.classification ?? "LEGACY_UNCLASSIFIED",
          evidenceVersion: evidence?.version ?? null,
          paymentDate: evidence
            ? new Date(`${evidence.paymentYmd}T00:00:00.000Z`)
            : (payment.paymentDate ?? payment.occurredAt),
          paymentMethod: evidence?.method ?? payment.paymentMethod!,
          referenceNumber: evidence
            ? evidence.referenceNumber
            : payment.referenceNumber,
          receiptId: payment.receiptId == null ? null : Number(payment.receiptId),
          employeeBranchId:
            payment.obligation.branchIdSnapshot == null
              ? null
              : Number(payment.obligation.branchIdSnapshot),
          payingBranchId:
            evidence?.payingBranchId ??
            (payment.event.branchIdSnapshot == null
              ? null
              : Number(payment.event.branchIdSnapshot)),
          createdByName: payment.createdByName ?? null,
        };
      }),
    };
  });
}

const FINANCIAL_MOVEMENT_KINDS = [
  "SALARY_PAYMENT",
  "SALARY_PAYMENT_RETURN",
  "TAX_REMITTANCE",
  "SOCIAL_SECURITY_REMITTANCE",
  "REMITTANCE_RETURN",
] as const;

export async function getPayrollFinancialLedger(input?: { period?: string }) {
  const db = requireDb();
  const filters = [
    inArray(payrollAccountingEvents.eventKind, [...FINANCIAL_MOVEMENT_KINDS]),
    input?.period
      ? sql`(
          ${payrollRuns.period} = ${input.period}
          OR DATE_FORMAT(COALESCE(${receipts.voucherDate}, ${receipts.createdAt}, ${payrollAccountingEvents.occurredAt}), '%Y-%m') = ${input.period}
        )`
      : undefined,
  ].filter(Boolean) as ReturnType<typeof eq>[];
  const rows = await db
    .select({
      event: payrollAccountingEvents,
      obligation: payrollObligations,
      receipt: receipts,
      settlementEvidence: payrollAccountingEvents.settlementEvidence,
      sourceHash: payrollAccountingEvents.sourceHash,
      movementType: payrollAccountingEvents.eventKind,
      runId: payrollAccountingEvents.runId,
      runPeriod: payrollRuns.period,
      employeeId: payrollObligations.employeeId,
      employeeFirstName: employees.firstName,
      employeeFatherName: employees.fatherName,
      employeeGrandfatherName: employees.grandfatherName,
      employeeLastName: employees.lastName,
      remittanceRequestId: payrollAccountingEvents.remittanceRequestId,
      remittanceKind: payrollRemittanceRequests.kind,
      authorityName: payrollRemittanceRequests.authorityName,
      eventId: payrollAccountingEvents.id,
      reversalOfId: payrollAccountingEvents.reversalOfId,
      amount: accountingEntries.amount,
      receiptAmount: receipts.amount,
      paymentDate: receipts.voucherDate,
      receiptCreatedAt: receipts.createdAt,
      paymentMethod: receipts.paymentMethod,
      referenceNumber: receipts.referenceNumber,
      receiptId: receipts.id,
      receiptStatus: receipts.status,
      createdBy: payrollAccountingEvents.createdBy,
      createdByName: users.name,
      occurredAt: payrollAccountingEvents.occurredAt,
    })
    .from(payrollAccountingEvents)
    .innerJoin(
      accountingEntries,
      eq(payrollAccountingEvents.accountingEntryId, accountingEntries.id),
    )
    .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
    .leftJoin(
      payrollObligations,
      eq(payrollAccountingEvents.obligationId, payrollObligations.id),
    )
    .leftJoin(employees, eq(payrollObligations.employeeId, employees.id))
    .leftJoin(payrollRuns, eq(payrollAccountingEvents.runId, payrollRuns.id))
    .leftJoin(
      payrollRemittanceRequests,
      eq(
        payrollAccountingEvents.remittanceRequestId,
        payrollRemittanceRequests.id,
      ),
    )
    .leftJoin(users, eq(payrollAccountingEvents.createdBy, users.id))
    .where(and(...filters))
    .orderBy(desc(receipts.voucherDate), desc(payrollAccountingEvents.id));
  const reversals = await db
    .select({ reversalOfId: payrollAccountingEvents.reversalOfId })
    .from(payrollAccountingEvents)
    .where(
      inArray(payrollAccountingEvents.eventKind, [
        "SALARY_PAYMENT_RETURN",
        "REMITTANCE_RETURN",
      ]),
    );
  const reversedIds = new Set(
    reversals
      .filter((row) => row.reversalOfId != null)
      .map((row) => Number(row.reversalOfId)),
  );
  return rows.map((row) => {
    const evidence = readSalarySettlementEvidence(
      row.settlementEvidence,
      row.sourceHash,
    );
    assertSalaryReceiptEvidence(evidence, {
      event: row.event,
      receipt: row.receipt,
      obligation: row.obligation,
      entryAmount: row.amount,
      reversed: reversedIds.has(row.eventId),
    });
    const paymentDate = evidence
      ? new Date(`${evidence.paymentYmd}T00:00:00.000Z`)
      : (row.paymentDate ?? row.receiptCreatedAt ?? row.occurredAt);
    const isOutgoing =
      row.movementType === "SALARY_PAYMENT" ||
      row.movementType === "TAX_REMITTANCE" ||
      row.movementType === "SOCIAL_SECURITY_REMITTANCE";
    return {
      movementType:
        row.movementType as (typeof FINANCIAL_MOVEMENT_KINDS)[number],
      runId: row.runId == null ? null : Number(row.runId),
      period: row.runPeriod ?? toDateStr(new Date(paymentDate)).slice(0, 7),
      employeeId: row.employeeId == null ? null : Number(row.employeeId),
      employeeName:
        row.employeeId == null
          ? null
          : fullEmployeeName({
              firstName: row.employeeFirstName,
              fatherName: row.employeeFatherName,
              grandfatherName: row.employeeGrandfatherName,
              lastName: row.employeeLastName,
            }),
      remittanceRequestId:
        row.remittanceRequestId == null
          ? null
          : Number(row.remittanceRequestId),
      remittanceKind: row.remittanceKind,
      authorityName: row.authorityName,
      eventId: Number(row.eventId),
      reversalOfId: row.reversalOfId == null ? null : Number(row.reversalOfId),
      active:
        (row.receiptStatus === "COMPLETED" ||
          (row.receiptId == null && evidence != null)) &&
        (!isOutgoing || !reversedIds.has(Number(row.eventId))),
      amount: evidence?.actualPayout ?? row.amount,
      entitlementSettled: evidence?.entitlementSettled ?? null,
      signedDifference: evidence?.signedDifference ?? null,
      classification: evidence?.classification ?? "LEGACY_UNCLASSIFIED",
      evidenceVersion: evidence?.version ?? null,
      paymentDate,
      method: evidence?.method ?? row.paymentMethod,
      referenceNumber: evidence
        ? evidence.referenceNumber
        : row.referenceNumber,
      receiptId: row.receiptId == null ? null : Number(row.receiptId),
      createdBy: Number(row.createdBy),
      createdByName: row.createdByName,
      occurredAt: row.occurredAt,
    };
  });
}

export async function getMyPayslip(userId: number, runId: number) {
  const db = requireDb();
  return db.transaction(async (tx) => {
    const [emp] = await tx
      .select({
        id: employees.id,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
        position: employees.position,
        department: employees.department,
        branchId: employees.branchId,
      })
      .from(employees)
      .where(eq(employees.userId, userId))
      .for("share")
      .limit(1);

    if (!emp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر الوصول إلى قسيمة الراتب",
          why: "حساب المستخدم الحالي غير مربوط بملف موظف في النظام",
          doThis: "يرجى مراجعة مسؤول الموارد البشرية لربط حسابك بسجلك الوظيفي",
        }),
      });
    }

    const [run] = await tx
      .select()
      .from(payrollRuns)
      .where(
        and(
          eq(payrollRuns.id, runId),
          inArray(payrollRuns.status, ["approved", "paid"]),
        ),
      )
      .for("share")
      .limit(1);
    if (!run) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر عرض قسيمة الراتب",
          why: "لم يعد مسيّر الفترة المطلوب متاحاً",
          doThis: "تحقّق من الفترة أو راجع الموارد البشرية لتحديد المسيّر الصحيح",
        }),
      });
    }

    const [row] = await tx
      .select({
        id: payrollItems.id,
        runId: payrollRuns.id,
        period: payrollRuns.period,
        runStatus: payrollRuns.status,
        accrualDate: payrollRuns.accrualDate,
        paidAt: activeEmployeeSalaryPaidAtSql(),
        revisionNo: payrollRuns.revisionNo,
        legalPolicyHash: payrollRuns.legalPolicyHash,
        approvalSnapshotHash: payrollRuns.approvalSnapshotHash,
        snapshotHash: payrollItems.snapshotHash,
        payType: payrollItems.payType,
        hours: payrollItems.hours,
        gross: payrollItems.gross,
        allowances: payrollItems.allowances,
        overtime: payrollItems.overtime,
        commission: payrollItems.commission,
        deductions: payrollItems.deductions,
        penaltySnapshotComplete: payrollItems.penaltySnapshotComplete,
        advanceDeduction: payrollItems.advanceDeduction,
        socialSecurityEmployee: payrollItems.socialSecurityEmployee,
        socialSecurityEmployer: payrollItems.socialSecurityEmployer,
        endOfServiceAccrual: payrollItems.endOfServiceAccrual,
        incomeTax: payrollItems.incomeTax,
        net: payrollItems.net,
        note: payrollItems.note,
        branchIdSnapshot: payrollItems.branchIdSnapshot,
      })
      .from(payrollItems)
      .innerJoin(payrollRuns, eq(payrollItems.runId, payrollRuns.id))
      .where(
        and(
          eq(payrollItems.runId, runId),
          eq(payrollItems.employeeId, emp.id),
          eq(payrollItems.revisionNo, payrollRuns.revisionNo),
        ),
      )
      .limit(1);

    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "قسيمة الراتب غير متوفرة",
          why: "لم يُعثر على بند راتب يخصك ضمن مسيّر الرواتب المحدد",
          doThis: "تأكد من اختيار مسيّر الفترة المعتمدة أو راجع قسم الموارد البشرية",
        }),
      });
    }

    const payslip = await buildPayslipDtoTx(tx, {
      runId,
      employeeId: Number(emp.id),
    });
    if (payslip.isReversed) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "قسيمة الراتب غير متوفرة",
          why: "عُكس استحقاق هذا البند في مسيّر الرواتب المحدد",
          doThis: "راجع قسم الموارد البشرية للاطلاع على البند المحدّث",
        }),
      });
    }

    return {
      employee: emp,
      item: {
        ...row,
        socialSecurityEmployeeRate: payslip.socialSecurityEmployeeRate,
        penaltyDeduction: payslip.penaltyDeductionKnown
          ? payslip.penaltyDeductionAmount
          : null,
        penaltyLines: payslip.penaltyLines.map((pl) => ({
          penaltyId: pl.penaltyId,
          decisionNumber: pl.decisionNumber,
          decisionDate: pl.decisionDate ?? "",
          amount: pl.amount,
        })),
        settledZeroNetAt: payslip.settledZeroNetAt,
      },
      payslip,
    };
  });
}

export async function listMyPayslips(userId: number) {
  const db = requireDb();
  const [emp] = await db
    .select({ id: employees.id })
    .from(employees)
    .where(eq(employees.userId, userId))
    .limit(1);
  if (!emp) return [];
  const rows = await db
    .select({
      runId: payrollRuns.id,
      period: payrollRuns.period,
      runStatus: payrollRuns.status,
      accrualDate: payrollRuns.accrualDate,
      net: payrollItems.net,
      advanceDeduction: payrollItems.advanceDeduction,
      runPaidAt: payrollRuns.paidAt,
      runApprovedAt: payrollRuns.approvedAt,
      paidAt: activeEmployeeSalaryPaidAtSql(),
    })
    .from(payrollItems)
    .innerJoin(
      payrollRuns,
      and(
        eq(payrollItems.runId, payrollRuns.id),
        eq(payrollItems.revisionNo, payrollRuns.revisionNo),
      ),
    )
    .where(
      and(
        eq(payrollItems.employeeId, emp.id),
        inArray(payrollRuns.status, ["approved", "paid"]),
        sql`NOT EXISTS (
          SELECT 1 FROM \`payrollAccountingEvents\` rev
          WHERE rev.\`runId\` = ${payrollRuns.id}
            AND rev.\`revisionNo\` = ${payrollRuns.revisionNo}
            AND rev.\`payrollAccountingEventKind\` = 'ACCRUAL_REVERSAL'
            AND rev.\`sourceKey\` = CONCAT('PAYROLL:ACCRUAL-REV:', ${payrollRuns.id}, ':', ${payrollRuns.revisionNo}, ':', ${payrollItems.id})
        )`,
      ),
    )
    .orderBy(desc(payrollRuns.period), desc(payrollRuns.id))
    .limit(24);

  return rows.map((r) => {
    const isZeroNet = money(r.net).isZero();
    const settledZeroNetAt =
      isZeroNet && r.runStatus === "paid"
        ? (r.runPaidAt ?? r.runApprovedAt ?? null)
        : null;
    return {
      runId: r.runId,
      period: r.period,
      runStatus: r.runStatus,
      accrualDate: r.accrualDate,
      net: r.net,
      paidAt: r.paidAt ?? settledZeroNetAt,
      settledZeroNetAt,
      settledByAdvancesFully:
        settledZeroNetAt != null && money(r.advanceDeduction).gt(0),
    };
  });
}

/**
 * المستفيدون النشطون الفعليون لإشعارات اعتماد/صرف المسيّر (يستبعد البنود المعكوسة
 * والموظفين المنتهية خدمتهم والحسابات المعطلة).
 */
export async function listActivePayrollNotificationRecipients(
  runId: number,
  stage: "approved" | "paid",
  options?: { employeeIds?: number[] },
): Promise<Array<{ employeeId: number; userId: number }>> {
  if (options?.employeeIds && options.employeeIds.length === 0) {
    return [];
  }
  const db = requireDb();
  const rows = await db
    .select({
      itemId: payrollItems.id,
      employeeId: payrollItems.employeeId,
      userId: employees.userId,
      net: payrollItems.net,
    })
    .from(payrollItems)
    .innerJoin(
      payrollRuns,
      and(
        eq(payrollItems.runId, payrollRuns.id),
        eq(payrollItems.revisionNo, payrollRuns.revisionNo),
      ),
    )
    .innerJoin(employees, eq(payrollItems.employeeId, employees.id))
    .innerJoin(users, eq(employees.userId, users.id))
    .where(
      and(
        eq(payrollItems.runId, runId),
        options?.employeeIds
          ? inArray(payrollItems.employeeId, options.employeeIds)
          : undefined,
        inArray(payrollRuns.status, ["approved", "paid"]),
        eq(employees.isActive, true),
        sql`${employees.employmentStatus} <> 'terminated'`,
        eq(users.isActive, true),
        sql`NOT EXISTS (
          SELECT 1 FROM \`payrollAccountingEvents\` rev
          WHERE rev.\`runId\` = ${payrollRuns.id}
            AND rev.\`revisionNo\` = ${payrollRuns.revisionNo}
            AND rev.\`payrollAccountingEventKind\` = 'ACCRUAL_REVERSAL'
            AND rev.\`sourceKey\` = CONCAT('PAYROLL:ACCRUAL-REV:', ${payrollRuns.id}, ':', ${payrollRuns.revisionNo}, ':', ${payrollItems.id})
        )`,
        stage === "paid"
          ? sql`(
              ${payrollItems.net} <= 0
              OR EXISTS (
                SELECT 1 FROM \`payrollObligations\` ob
                WHERE ob.\`runId\` = ${payrollRuns.id}
                  AND ob.\`revisionNo\` = ${payrollRuns.revisionNo}
                  AND ob.\`itemId\` = ${payrollItems.id}
                  AND ob.\`payrollObligationKind\` = 'SALARY_NET'
                  AND ob.\`payrollObligationStatus\` = 'SETTLED'
              )
            )`
          : undefined,
      ),
    );

  const byUser = new Map<number, { employeeId: number; userId: number }>();
  for (const r of rows) {
    if (r.userId == null) continue;
    byUser.set(Number(r.userId), {
      employeeId: Number(r.employeeId),
      userId: Number(r.userId),
    });
  }
  return Array.from(byUser.values());
}
