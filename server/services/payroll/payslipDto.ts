import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, desc, eq, getTableColumns, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  advanceSourceTypeLabel,
  fullEmployeeName,
  getScheduleWorkingDates,
  payTypeLabel,
  type HrWorkSchedule,
  type PayslipAdvanceLine,
  type PayslipDto,
  type PayslipPenaltyLine,
  type PayslipPriorDirectPayoutLine,
  type PayslipSpotBonusLine,
  type PayslipStatusKey,
} from "@shared/hr";
import { formatArabicMoneyWords } from "@shared/tafqit";
import {
  accountingEntries,
  advanceSettlements,
  attendance,
  auditLogs,
  branches,
  employeeAdvanceHistoricalRecoveries,
  employeeAdvanceRepaymentAllocations,
  employeeAdvances,
  employeePenalties,
  employeeSpotBonuses,
  employees,
  leaveRequests,
  payrollAccountingEvents,
  payrollItems,
  payrollObligations,
  payrollPenaltyAllocations,
  payrollRuns,
  receipts,
  terminationAdvanceAllocations,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import {
  advanceWaterfallPriority,
  computeDueAdvanceAmountForPeriod,
  filterDisbursedActiveAdvancesTx,
} from "../advances";
import {
  LEAVE_ENCASHMENT_TYPE,
  parseLeaveEncashmentEnvelope,
} from "../hr/leaveEncashmentEnvelope";
import { money, round2, toDateStr, toDbMoney } from "../money";
import { requireDb } from "../tx";
import { readLockedPenaltyBreakdownsTx } from "./penaltyRead";
import {
  assertSalaryReceiptEvidence,
  readSalarySettlementEvidence,
} from "./settlementEvidence";

const ZERO_NET_ACTION = "payroll.penalty.zero_net_settled";

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  let val = raw;
  if (typeof val === "string") {
    try {
      val = JSON.parse(val);
    } catch {
      return null;
    }
  }
  return val && typeof val === "object" ? (val as Record<string, unknown>) : null;
}

function toYmdOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : toDateStr(d);
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  return Number.isNaN(value.getTime()) ? null : value.toISOString();
}

export async function buildPayslipDtosForRunTx(
  tx: Tx,
  input: {
    runId: number;
    employeeId?: number;
  },
): Promise<Map<number, PayslipDto>> {
  const [run] = await tx
    .select()
    .from(payrollRuns)
    .where(eq(payrollRuns.id, input.runId))
    .for("share")
    .limit(1);

  if (!run) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر عرض قسيمة الراتب",
        why: "لم يُعثر على مسيّر الرواتب المطلوب",
        doThis: "تحقّق من الفترة أو راجع قسم الموارد البشرية",
      }),
    });
  }

  const activeRevision = Number(run.revisionNo);
  const itemRows = await tx
    .select({
      item: getTableColumns(payrollItems),
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      position: employees.position,
      department: employees.department,
      empBranchId: employees.branchId,
      empSalary: employees.salary,
      empAllowances: employees.allowances,
      empHireDate: employees.hireDate,
      empTerminationDate: employees.terminationDate,
      empWorkSchedule: employees.workSchedule,
    })
    .from(payrollItems)
    .leftJoin(employees, eq(payrollItems.employeeId, employees.id))
    .where(
      and(
        eq(payrollItems.runId, input.runId),
        eq(payrollItems.revisionNo, activeRevision),
        input.employeeId != null
          ? eq(payrollItems.employeeId, input.employeeId)
          : undefined,
      ),
    )
    .orderBy(asc(payrollItems.id));

  if (itemRows.length === 0) {
    return new Map<number, PayslipDto>();
  }

  const itemIds = itemRows.map((r) => Number(r.item.id));
  const employeeIds = Array.from(
    new Set(itemRows.map((r) => Number(r.item.employeeId))),
  );

  const branchIds = Array.from(
    new Set(
      itemRows
        .flatMap((r) => [r.item.branchIdSnapshot, r.empBranchId, run.branchId])
        .filter((id): id is number => id != null && Number(id) > 0)
        .map(Number),
    ),
  );
  const branchRows = branchIds.length
    ? await tx
        .select({ id: branches.id, name: branches.name })
        .from(branches)
        .where(inArray(branches.id, branchIds))
    : [];
  const branchNameById = new Map(
    branchRows.map((b) => [Number(b.id), b.name]),
  );

  // Penalty breakdowns (validates run snapshot when run.status !== 'draft')
  const penaltyBreakdowns = await readLockedPenaltyBreakdownsTx(
    tx,
    [run],
    itemIds,
  );

  // Enrich penalty metadata (reason, penaltyType, deductionAmount, waivedAmount, cumulative settled/applied)
  const allPenaltyIds = Array.from(
    new Set(
      Array.from(penaltyBreakdowns.values()).flatMap((pb) =>
        pb.penaltyLines.map((pl) => Number(pl.penaltyId)),
      ),
    ),
  );
  const penaltyMetaRows = allPenaltyIds.length
    ? await tx
        .select()
        .from(employeePenalties)
        .where(inArray(employeePenalties.id, allPenaltyIds))
    : [];
  const penaltyMetaById = new Map(
    penaltyMetaRows.map((p) => [Number(p.id), p]),
  );

  const allPenaltyAllocRows = allPenaltyIds.length
    ? await tx
        .select({
          id: payrollPenaltyAllocations.id,
          penaltyId: payrollPenaltyAllocations.penaltyId,
          allocRunId: payrollPenaltyAllocations.runId,
          allocItemId: payrollPenaltyAllocations.itemId,
          terminationId: payrollPenaltyAllocations.terminationId,
          direction: payrollPenaltyAllocations.direction,
          reversalOfId: payrollPenaltyAllocations.reversalOfId,
          amount: payrollPenaltyAllocations.amount,
          runPeriod: payrollRuns.period,
          runStatus: payrollRuns.status,
          runRevisionNo: payrollRuns.revisionNo,
          itemRevisionNo: payrollItems.revisionNo,
        })
        .from(payrollPenaltyAllocations)
        .leftJoin(payrollRuns, eq(payrollPenaltyAllocations.runId, payrollRuns.id))
        .leftJoin(payrollItems, eq(payrollPenaltyAllocations.itemId, payrollItems.id))
        .where(inArray(payrollPenaltyAllocations.penaltyId, allPenaltyIds))
    : [];
  const reversedPenAllocIds = new Set(
    allPenaltyAllocRows
      .filter((a) => a.direction === "REVERSE" && a.reversalOfId != null)
      .map((a) => Number(a.reversalOfId)),
  );

  // Obligations & accounting events for this run
  const [obligations, accountingEvents, salaryPaymentRows, zeroNetAuditRows] =
    await Promise.all([
      tx
        .select()
        .from(payrollObligations)
        .where(
          and(
            eq(payrollObligations.runId, input.runId),
            eq(payrollObligations.revisionNo, activeRevision),
            inArray(payrollObligations.itemId, itemIds),
          ),
        ),
      tx
        .select()
        .from(payrollAccountingEvents)
        .where(eq(payrollAccountingEvents.runId, input.runId))
        .orderBy(asc(payrollAccountingEvents.id)),
      tx
        .select({
          event: payrollAccountingEvents,
          obligation: payrollObligations,
          entry: accountingEntries,
          receipt: receipts,
        })
        .from(payrollAccountingEvents)
        .innerJoin(
          payrollObligations,
          eq(payrollAccountingEvents.obligationId, payrollObligations.id),
        )
        .innerJoin(
          accountingEntries,
          eq(payrollAccountingEvents.accountingEntryId, accountingEntries.id),
        )
        .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
        .where(
          and(
            eq(payrollAccountingEvents.runId, input.runId),
            eq(payrollAccountingEvents.revisionNo, activeRevision),
            eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT"),
            inArray(payrollObligations.itemId, itemIds),
          ),
        )
        .orderBy(asc(payrollAccountingEvents.id)),
      tx
        .select({
          entityId: auditLogs.entityId,
          newValue: auditLogs.newValue,
          createdAt: auditLogs.createdAt,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, ZERO_NET_ACTION),
            eq(auditLogs.entityType, "payrollItem"),
            inArray(
              auditLogs.entityId,
              itemIds.map((id) => String(id)),
            ),
          ),
        )
        .orderBy(asc(auditLogs.id)),
    ]);

  const reversedPaymentIds = new Set(
    accountingEvents
      .filter(
        (ev) =>
          ev.eventKind === "SALARY_PAYMENT_RETURN" && ev.reversalOfId != null,
      )
      .map((ev) => Number(ev.reversalOfId)),
  );
  const reversedSourceKeys = new Set(
    accountingEvents
      .filter(
        (ev) =>
          ev.eventKind === "ACCRUAL_REVERSAL" &&
          Number(ev.revisionNo) === activeRevision,
      )
      .map((ev) => ev.sourceKey),
  );

  const obligationsByItem = new Map<number, typeof obligations>();
  for (const ob of obligations) {
    if (ob.itemId == null) continue;
    const list = obligationsByItem.get(Number(ob.itemId)) ?? [];
    list.push(ob);
    obligationsByItem.set(Number(ob.itemId), list);
  }

  const activePaymentByItemId = new Map<
    number,
    {
      actualPayout: string;
      entitlementSettled: string | null;
      signedDifference: string;
      paymentMethod: "CASH" | "CARD" | "TRANSFER" | "WALLET";
      cashBucket: "TREASURY" | "DRAWER" | null;
      referenceNumber: string | null;
      receiptId: number | null;
      paidAtYmd: string;
    }
  >();

  for (const row of salaryPaymentRows) {
    const isRev = reversedPaymentIds.has(Number(row.event.id));
    if (isRev) continue;
    if (
      row.obligation.itemId == null ||
      row.obligation.kind !== "SALARY_NET" ||
      row.obligation.status !== "SETTLED" ||
      !money(row.obligation.remainingAmount).isZero()
    ) {
      continue;
    }

    let evidence: ReturnType<typeof readSalarySettlementEvidence> = null;
    try {
      evidence = readSalarySettlementEvidence(
        row.event.settlementEvidence,
        row.event.sourceHash,
      );
      assertSalaryReceiptEvidence(evidence, {
        event: row.event,
        receipt: row.receipt,
        obligation: row.obligation,
        entryAmount: row.entry.amount,
        reversed: false,
      });
    } catch {
      continue;
    }

    const expectedEventBranchId =
      evidence?.payingBranchId ?? Number(row.obligation.branchIdSnapshot);
    if (Number(row.event.branchIdSnapshot) !== Number(expectedEventBranchId)) {
      continue;
    }

    const validReceiptBacked =
      row.receipt != null &&
      row.event.receiptId != null &&
      Number(row.receipt.id) === Number(row.event.receiptId) &&
      row.receipt.status === "COMPLETED" &&
      row.receipt.approvalStatus === "APPROVED" &&
      row.receipt.direction === "OUT" &&
      money(row.receipt.amount).gt(0) &&
      Number(row.receipt.branchId) === Number(row.event.branchIdSnapshot) &&
      row.entry.entryType === "PAYMENT_OUT" &&
      Number(row.entry.receiptId) === Number(row.receipt.id) &&
      money(row.entry.amount).eq(money(row.receipt.amount));
    const validZeroRoundingBacked =
      row.event.receiptId == null &&
      row.receipt == null &&
      evidence != null &&
      money(evidence.actualPayout).isZero();

    if (!validReceiptBacked && !validZeroRoundingBacked) continue;

    const method = (evidence?.method ??
      row.receipt?.paymentMethod ??
      "CASH") as "CASH" | "CARD" | "TRANSFER" | "WALLET";
    const cashBucket = (evidence?.cashBucket ??
      (row.receipt?.cashBucket === "TREASURY" ||
      row.receipt?.cashBucket === "DRAWER"
        ? row.receipt.cashBucket
        : null)) as "TREASURY" | "DRAWER" | null;
    const actualPayout = toDbMoney(
      money(evidence?.actualPayout ?? row.receipt?.amount ?? 0),
    );
    const entitlement =
      evidence?.entitlementSettled != null
        ? toDbMoney(money(evidence.entitlementSettled))
        : null;
    const signedDiff =
      evidence?.signedDifference != null
        ? toDbMoney(money(evidence.signedDifference))
        : entitlement != null
          ? toDbMoney(money(actualPayout).minus(money(entitlement)))
          : "0.00";
    const paidAtYmd =
      evidence?.paymentYmd ??
      toYmdOrNull(row.receipt?.voucherDate ?? row.event.occurredAt) ??
      run.period + "-28";

    activePaymentByItemId.set(Number(row.obligation.itemId), {
      actualPayout,
      entitlementSettled: entitlement,
      signedDifference: signedDiff,
      paymentMethod: method,
      cashBucket,
      referenceNumber:
        evidence?.referenceNumber ?? row.receipt?.referenceNumber ?? null,
      receiptId:
        row.event.receiptId == null ? null : Number(row.event.receiptId),
      paidAtYmd,
    });
  }

  const zeroNetAuditAtByItemId = new Map<number, string>();
  for (const log of zeroNetAuditRows) {
    const parsed = parseJsonObject(log.newValue);
    if (
      parsed &&
      Number(parsed.runId) === Number(run.id) &&
      Number(parsed.revisionNo) === activeRevision
    ) {
      const iso = toIsoOrNull(log.createdAt);
      if (iso) zeroNetAuditAtByItemId.set(Number(log.entityId), iso);
    }
  }

  // Spot bonuses (both PAYROLL_ADDITION linked to run OR draft eligible, and CASH_TREASURY direct payouts in period)
  const [spotBonusRows, encashmentLeaveRows] = await Promise.all([
    tx
      .select({
        bonus: employeeSpotBonuses,
        receiptVoucherNumber: receipts.voucherNumber,
        receiptRef: receipts.referenceNumber,
        receiptStatus: receipts.status,
        receiptVoucherDate: receipts.voucherDate,
        receiptCreatedAt: receipts.createdAt,
      })
      .from(employeeSpotBonuses)
      .leftJoin(receipts, eq(employeeSpotBonuses.voucherId, receipts.id))
      .where(inArray(employeeSpotBonuses.employeeId, employeeIds))
      .orderBy(asc(employeeSpotBonuses.id)),
    tx
      .select({
        leave: leaveRequests,
      })
      .from(leaveRequests)
      .where(
        and(
          inArray(leaveRequests.employeeId, employeeIds),
          eq(leaveRequests.leaveType, LEAVE_ENCASHMENT_TYPE),
          eq(leaveRequests.status, "approved"),
        ),
      )
      .orderBy(asc(leaveRequests.id)),
  ]);

  const directEncashmentReceiptIds = Array.from(
    new Set(
      encashmentLeaveRows
        .map((r) => parseLeaveEncashmentEnvelope(r.leave.reason)?.receiptId)
        .filter((id): id is number => id != null && id > 0),
    ),
  );
  const directEncReceipts = directEncashmentReceiptIds.length
    ? await tx
        .select()
        .from(receipts)
        .where(inArray(receipts.id, directEncashmentReceiptIds))
    : [];
  const directEncReceiptById = new Map(
    directEncReceipts.map((r) => [Number(r.id), r]),
  );

  // Attendance summary for header (workedDays / scheduledDays / overtimeHours)
  const [py, pm] = run.period.split("-").map(Number);
  const periodStart = `${run.period}-01`;
  const periodEnd = new Date(Date.UTC(py, pm, 0)).toISOString().slice(0, 10);
  const attRows = await tx
    .select({
      employeeId: attendance.employeeId,
      date: attendance.attendanceDate,
      status: attendance.status,
      hours: attendance.hours,
    })
    .from(attendance)
    .where(
      and(
        inArray(attendance.employeeId, employeeIds),
        gte(attendance.attendanceDate, periodStart),
        lte(attendance.attendanceDate, periodEnd),
      ),
    );
  const attByEmp = new Map<number, typeof attRows>();
  for (const r of attRows) {
    const eid = Number(r.employeeId);
    const list = attByEmp.get(eid) ?? [];
    list.push(r);
    attByEmp.set(eid, list);
  }

  // Advance settlements & employeeAdvances reconstruction
  const empAdvanceRows = await tx
    .select({
      advance: employeeAdvances,
      voucherNumber: receipts.voucherNumber,
      referenceNumber: receipts.referenceNumber,
    })
    .from(employeeAdvances)
    .leftJoin(receipts, eq(employeeAdvances.receiptId, receipts.id))
    .where(inArray(employeeAdvances.employeeId, employeeIds))
    .orderBy(asc(employeeAdvances.id));

  const allEmpAdvanceIds = empAdvanceRows.map((r) => Number(r.advance.id));
  const [allSettlements, allRepayAllocs, allTermAllocs, allHistRecovs] =
    allEmpAdvanceIds.length
      ? await Promise.all([
          tx
            .select({
              settlement: advanceSettlements,
              runPeriod: payrollRuns.period,
            })
            .from(advanceSettlements)
            .innerJoin(payrollRuns, eq(advanceSettlements.runId, payrollRuns.id))
            .where(inArray(advanceSettlements.advanceId, allEmpAdvanceIds))
            .orderBy(asc(advanceSettlements.id)),
          tx
            .select()
            .from(employeeAdvanceRepaymentAllocations)
            .where(
              inArray(
                employeeAdvanceRepaymentAllocations.advanceId,
                allEmpAdvanceIds,
              ),
            )
            .orderBy(asc(employeeAdvanceRepaymentAllocations.id)),
          tx
            .select()
            .from(terminationAdvanceAllocations)
            .where(
              inArray(terminationAdvanceAllocations.advanceId, allEmpAdvanceIds),
            )
            .orderBy(asc(terminationAdvanceAllocations.id)),
          tx
            .select()
            .from(employeeAdvanceHistoricalRecoveries)
            .where(
              inArray(
                employeeAdvanceHistoricalRecoveries.advanceId,
                allEmpAdvanceIds,
              ),
            )
            .orderBy(asc(employeeAdvanceHistoricalRecoveries.id)),
        ])
      : [[], [], [], []];

  const reversedSettlementIds = new Set(
    allSettlements
      .filter(
        (r) =>
          r.settlement.direction === "REVERSE" &&
          r.settlement.reversalOfId != null,
      )
      .map((r) => Number(r.settlement.reversalOfId)),
  );
  const reversedRepayAllocIds = new Set(
    allRepayAllocs
      .filter((r) => r.direction === "REVERSE" && r.reversalOfId != null)
      .map((r) => Number(r.reversalOfId)),
  );
  const reversedTermAllocIds = new Set(
    allTermAllocs
      .filter((r) => r.direction === "REVERSE" && r.reversalOfId != null)
      .map((r) => Number(r.reversalOfId)),
  );
  const reversedHistRecovIds = new Set(
    allHistRecovs
      .filter((r) => r.direction === "REVERSE" && r.reversalOfId != null)
      .map((r) => Number(r.reversalOfId)),
  );

  const childAdvancesByOriginId = new Map<
    number,
    Array<(typeof empAdvanceRows)[number]["advance"]>
  >();
  const advanceRowById = new Map<
    number,
    (typeof empAdvanceRows)[number]
  >();
  for (const row of empAdvanceRows) {
    advanceRowById.set(Number(row.advance.id), row);
    if (row.advance.originAdvanceId != null && row.advance.status !== "CANCELLED") {
      const origId = Number(row.advance.originAdvanceId);
      const list = childAdvancesByOriginId.get(origId) ?? [];
      list.push(row.advance);
      childAdvancesByOriginId.set(origId, list);
    }
  }

  const draftDisbursedActiveAdvanceIds =
    run.status === "draft"
      ? new Set(
          (
            await filterDisbursedActiveAdvancesTx(
              tx,
              empAdvanceRows
                .filter((r) => r.advance.status === "ACTIVE")
                .map((r) => ({
                  id: Number(r.advance.id),
                  receiptId:
                    r.advance.receiptId != null
                      ? Number(r.advance.receiptId)
                      : null,
                })),
            )
          ).map((a) => Number(a.id)),
        )
      : new Set<number>();

  const legalSettings = (
    run.legalPolicySnapshot as {
      settings?: { socialSecurityEmployeeRate?: string | number | null };
    } | null
  )?.settings;
  const socialSecurityEmployeeRate =
    legalSettings?.socialSecurityEmployeeRate != null
      ? String(legalSettings.socialSecurityEmployeeRate)
      : null;

  const result = new Map<number, PayslipDto>();

  for (const joined of itemRows) {
    const it = joined.item;
    const itemId = Number(it.id);
    const empId = Number(it.employeeId);
    const snapshotVersion = Number(it.snapshotVersion ?? run.snapshotVersion ?? 2);
    const itemObs = obligationsByItem.get(itemId) ?? [];
    const isReversed =
      reversedSourceKeys.has(
        `PAYROLL:ACCRUAL-REV:${Number(run.id)}:${activeRevision}:${itemId}`,
      ) ||
      (itemObs.length > 0 && itemObs.every((o) => o.status === "REVERSED"));

    const empName = fullEmployeeName(joined);
    const resolvedBranchId =
      it.branchIdSnapshot != null
        ? Number(it.branchIdSnapshot)
        : joined.empBranchId != null
          ? Number(joined.empBranchId)
          : null;
    const resolvedBranchName =
      resolvedBranchId != null
        ? (branchNameById.get(resolvedBranchId) ?? `فرع #${resolvedBranchId}`)
        : null;

    const payType = (it.payType === "hourly" ? "hourly" : "monthly") as
      | "monthly"
      | "hourly";
    const contractSalary =
      it.contractSalarySnapshot != null
        ? toDbMoney(money(it.contractSalarySnapshot))
        : joined.empSalary != null
          ? toDbMoney(money(joined.empSalary))
          : "0.00";
    const contractAllowances =
      payType === "hourly"
        ? "0.00"
        : joined.empAllowances != null
          ? toDbMoney(money(joined.empAllowances))
          : toDbMoney(money(it.allowances));

    // Worked days / scheduled days
    const hireStart =
      joined.empHireDate && String(joined.empHireDate) > periodStart
        ? String(joined.empHireDate)
        : periodStart;
    const termEnd =
      joined.empTerminationDate && String(joined.empTerminationDate) < periodEnd
        ? String(joined.empTerminationDate)
        : periodEnd;
    const schedDates =
      termEnd >= hireStart
        ? getScheduleWorkingDates(
            hireStart,
            termEnd,
            (joined.empWorkSchedule as HrWorkSchedule | null) ?? null,
          )
        : [];
    const empAtt = attByEmp.get(empId) ?? [];
    const presentDays = empAtt.filter(
      (a) => a.status === "PRESENT" || a.status === "LATE" || a.status === "LEAVE",
    ).length;
    const scheduledDays = schedDates.length > 0 ? schedDates.length : null;
    const workedDays =
      empAtt.length > 0
        ? presentDays
        : scheduledDays != null && payType === "monthly" && money(it.gross).gt(0)
          ? Math.max(
              0,
              scheduledDays -
                (money(it.leaveDeduction).gt(0) && money(contractSalary).gt(0)
                  ? Math.round(
                      money(it.leaveDeduction)
                        .div(money(contractSalary).div(30))
                        .toNumber(),
                    )
                  : 0),
            )
          : null;

    // Linked PAYROLL_ADDITION spot bonuses for this run
    const empBonuses = spotBonusRows.filter(
      (r) => Number(r.bonus.employeeId) === empId,
    );
    const linkedRunBonuses = empBonuses.filter(
      (r) =>
        r.bonus.disbursementType === "PAYROLL_ADDITION" &&
        r.bonus.status !== "CANCELLED" &&
        r.bonus.returnedAt == null &&
        (Number(r.bonus.payrollRunId) === Number(run.id) ||
          (run.status === "draft" &&
            r.bonus.payrollRunId == null &&
            r.bonus.status === "APPROVED")),
    );
    const linkedBonusSum = round2(
      linkedRunBonuses.reduce(
        (s, r) => s.plus(money(r.bonus.amount)),
        new Decimal(0),
      ),
    );

    const spotBonusLines: PayslipSpotBonusLine[] = linkedRunBonuses.map((r) => ({
      id: Number(r.bonus.id),
      decisionRef: r.bonus.decisionNumber ?? null,
      reason: r.bonus.reason,
      amount: toDbMoney(money(r.bonus.amount)),
    }));

    // Earnings breakdown: backward-compatible for snapshotVersion === 2 vs >= 3
    const rawGross = round2(money(it.gross));
    let regularGross = rawGross;
    let spotBonusAmount = round2(money(it.spotBonus ?? 0));
    const leaveEncashmentAmount =
      snapshotVersion >= 3 ? round2(money(it.leaveEncashment ?? 0)) : money(0);

    if (snapshotVersion < 3) {
      // In snapshotVersion = 2, PAYROLL_ADDITION spot bonuses were embedded inside item.gross
      const subtractableBonus = Decimal.min(rawGross, linkedBonusSum);
      regularGross = Decimal.max(0, round2(rawGross.minus(subtractableBonus)));
      spotBonusAmount = subtractableBonus;
    } else if (spotBonusAmount.gt(0) && spotBonusLines.length === 0) {
      spotBonusLines.push({
        id: 0,
        decisionRef: null,
        reason: "مكافأة مدرجة في مسيّر الرواتب",
        amount: toDbMoney(spotBonusAmount),
      });
    }

    const allowancesEarned =
      payType === "hourly"
        ? money(0)
        : Decimal.min(regularGross, Decimal.max(0, round2(money(it.allowances))));
    const baseEarned = Decimal.max(
      0,
      round2(regularGross.minus(allowancesEarned)),
    );
    const overtimeAmount = round2(money(it.overtime));
    const commissionAmount = round2(money(it.commission));
    const grossEarnedTotal = round2(
      baseEarned
        .plus(allowancesEarned)
        .plus(spotBonusAmount)
        .plus(leaveEncashmentAmount)
        .plus(overtimeAmount)
        .plus(commissionAmount),
    );

    // Penalty lines & deduction separation
    const penalty = penaltyBreakdowns.get(itemId);
    const penaltyDeductionKnown =
      penalty?.penaltyDeduction != null || Boolean(it.penaltySnapshotComplete);
    const penaltyDeductionDec =
      penalty?.penaltyDeduction != null
        ? round2(money(penalty.penaltyDeduction))
        : money(0);

    const penaltyLines: PayslipPenaltyLine[] = (
      penalty?.penaltyLines ?? []
    ).map((pl) => {
      const meta = penaltyMetaById.get(Number(pl.penaltyId));
      let remainingAfter: string | null = null;
      if (meta) {
        const effOrig = Decimal.max(
          0,
          round2(
            money(meta.deductionAmount).minus(money(meta.waivedAmount ?? 0)),
          ),
        );
        const appliedUpToRun = round2(
          allPenaltyAllocRows
            .filter((a) => {
              if (Number(a.penaltyId) !== Number(pl.penaltyId)) return false;
              if (a.direction !== "APPLY") return false;
              if (reversedPenAllocIds.has(Number(a.id))) {
                return false;
              }
              if (a.allocRunId != null) {
                if (a.runStatus === "cancelled") return false;
                if (
                  a.itemRevisionNo != null &&
                  a.runRevisionNo != null &&
                  Number(a.itemRevisionNo) !== Number(a.runRevisionNo)
                ) {
                  return false;
                }
                const p = a.runPeriod ?? "";
                if (
                  p > run.period ||
                  (p === run.period && Number(a.allocRunId) > Number(run.id))
                ) {
                  return false;
                }
              }
              return true;
            })
            .reduce((s, a) => s.plus(money(a.amount)), new Decimal(0)),
        );
        remainingAfter = toDbMoney(
          Decimal.max(0, round2(effOrig.minus(appliedUpToRun))),
        );
      }
      return {
        penaltyId: Number(pl.penaltyId),
        decisionNumber: pl.decisionNumber,
        decisionDate:
          (pl as { decisionDate?: string | null }).decisionDate ??
          meta?.decisionDate ??
          null,
        penaltyType: meta?.penaltyType ?? null,
        reason: meta?.reason ?? null,
        amount: toDbMoney(money(pl.amount)),
        remainingAfter,
      };
    });

    const leaveDeductionDec = round2(money(it.leaveDeduction ?? 0));
    const suspensionDeductionDec = round2(money(it.suspensionDeduction ?? 0));
    const advanceDeductionDec = round2(money(it.advanceDeduction ?? 0));
    const socialSecEmpDec = round2(money(it.socialSecurityEmployee ?? 0));
    const incomeTaxDec = round2(money(it.incomeTax ?? 0));
    const totalDeductionsDec = round2(money(it.deductions ?? 0));

    const classifiedNonManual = round2(
      leaveDeductionDec
        .plus(suspensionDeductionDec)
        .plus(penaltyDeductionDec)
        .plus(advanceDeductionDec)
        .plus(socialSecEmpDec)
        .plus(incomeTaxDec),
    );
    const manualWageReductionDec = Decimal.max(
      0,
      round2(totalDeductionsDec.minus(classifiedNonManual)),
    );

    // Advance settlement lines
    const advanceLines: PayslipAdvanceLine[] = [];
    if (run.status === "draft") {
      let left = advanceDeductionDec;
      const empDisbursedActive = empAdvanceRows.filter(
        (r) =>
          Number(r.advance.employeeId) === empId &&
          r.advance.status === "ACTIVE" &&
          draftDisbursedActiveAdvanceIds.has(Number(r.advance.id)),
      );
      const empDueAdvances = empDisbursedActive
        .filter((r) =>
          r.advance.sourceType === "SALARY_ADVANCE"
            ? r.advance.payrollPeriod === run.period
            : r.advance.sourceType === "INSTALLMENT_LOAN"
              ? (r.advance.deferredForPeriod == null ||
                  r.advance.deferredForPeriod !== run.period) &&
                (r.advance.payrollPeriod == null ||
                  r.advance.payrollPeriod <= run.period)
              : r.advance.sourceType === "OTHER_DEDUCTION" &&
                (r.advance.payrollPeriod == null ||
                  r.advance.payrollPeriod <= run.period),
        )
        .sort((a, b) => {
          const pd =
            advanceWaterfallPriority(a.advance.sourceType) -
            advanceWaterfallPriority(b.advance.sourceType);
          return pd !== 0 ? pd : Number(a.advance.id) - Number(b.advance.id);
        });

      for (const r of empDueAdvances) {
        const adv = r.advance;
        const prevBal = round2(money(adv.remaining));
        if (prevBal.lte(0)) continue;
        const due = computeDueAdvanceAmountForPeriod(
          {
            sourceType: adv.sourceType,
            remaining: toDbMoney(prevBal),
            monthlyDeduction: adv.monthlyDeduction,
            installmentsCount: adv.installmentsCount,
            payrollPeriod: adv.payrollPeriod,
            deferredForPeriod: adv.deferredForPeriod,
          },
          run.period,
        );
        const take = left.gt(0) ? round2(Decimal.min(due, left)) : money(0);
        const unabsorbed = Decimal.max(0, round2(due.minus(take)));
        if (take.lte(0) && unabsorbed.lte(0)) continue;
        left = round2(left.minus(take));
        const remAfter = Decimal.max(0, round2(prevBal.minus(take)));
        const instCount = Math.max(1, Number(adv.installmentsCount ?? 1));
        const priorCount = allSettlements.filter(
          (st) =>
            Number(st.settlement.advanceId) === Number(adv.id) &&
            st.settlement.direction === "APPLY" &&
            !reversedSettlementIds.has(Number(st.settlement.id)),
        ).length;
        const instIdx =
          instCount > 1 ? Math.min(instCount, priorCount + 1) : null;
        advanceLines.push({
          advanceId: Number(adv.id),
          sourceType: adv.sourceType,
          label:
            instCount > 1 && instIdx != null
              ? `${advanceSourceTypeLabel(adv.sourceType)} ${instIdx}/${instCount}`
              : advanceSourceTypeLabel(adv.sourceType),
          voucherNumber: r.voucherNumber ?? null,
          installmentsCount: instCount,
          installmentIndex: instIdx,
          previousBalance: toDbMoney(prevBal),
          deductedNow: toDbMoney(take),
          remainingBalance: toDbMoney(remAfter),
          carryoverAmount: toDbMoney(unabsorbed),
          carryoverNote: unabsorbed.gt(0)
            ? "مؤجل / غير مستوعب بالكامل في راتب هذا الشهر"
            : null,
        });
      }

      // قروض مقسّطة نشطة ومصروفة ومؤجّلة صراحةً لهذا الشهر — تظهر للموظف بوضوح دون استقطاع
      const empDeferredLoans = empDisbursedActive
        .filter(
          (r) =>
            r.advance.sourceType === "INSTALLMENT_LOAN" &&
            r.advance.deferredForPeriod === run.period &&
            money(r.advance.remaining).gt(0),
        )
        .sort((a, b) => Number(a.advance.id) - Number(b.advance.id));
      for (const r of empDeferredLoans) {
        const adv = r.advance;
        const prevBal = round2(money(adv.remaining));
        const monthlyInstallment =
          adv.monthlyDeduction != null && money(adv.monthlyDeduction).gt(0)
            ? round2(Decimal.min(prevBal, money(adv.monthlyDeduction)))
            : prevBal;
        const instCount = Math.max(1, Number(adv.installmentsCount ?? 1));
        const priorCount = allSettlements.filter(
          (st) =>
            Number(st.settlement.advanceId) === Number(adv.id) &&
            st.settlement.direction === "APPLY" &&
            !reversedSettlementIds.has(Number(st.settlement.id)),
        ).length;
        const instIdx =
          instCount > 1 ? Math.min(instCount, priorCount + 1) : null;
        advanceLines.push({
          advanceId: Number(adv.id),
          sourceType: adv.sourceType,
          label:
            instCount > 1 && instIdx != null
              ? `${advanceSourceTypeLabel(adv.sourceType)} ${instIdx}/${instCount}`
              : advanceSourceTypeLabel(adv.sourceType),
          voucherNumber: r.voucherNumber ?? null,
          installmentsCount: instCount,
          installmentIndex: instIdx,
          previousBalance: toDbMoney(prevBal),
          deductedNow: "0.00",
          remainingBalance: toDbMoney(prevBal),
          carryoverAmount: toDbMoney(monthlyInstallment),
          carryoverNote: `قسط مؤجّل عن شهر ${run.period}`,
        });
      }
    } else if (!isReversed) {
      // Approved / Paid run: reconstruct exact balances from append-only subledgers
      const thisRunSettlements = allSettlements.filter(
        (st) =>
          Number(st.settlement.employeeId) === empId &&
          Number(st.settlement.runId) === Number(run.id) &&
          Number(st.settlement.revisionNo) === activeRevision &&
          (st.settlement.direction === "APPLY" ||
            st.settlement.direction === "CARRYOVER_OUT") &&
          !reversedSettlementIds.has(Number(st.settlement.id)),
      );
      const groupedByAdv = new Map<
        number,
        { apply: Decimal; carryover: Decimal; cutoff: Date | null }
      >();
      for (const st of thisRunSettlements) {
        const advId = Number(st.settlement.advanceId);
        const cur = groupedByAdv.get(advId) ?? {
          apply: new Decimal(0),
          carryover: new Decimal(0),
          cutoff: st.settlement.occurredAt ?? run.approvedAt ?? null,
        };
        if (st.settlement.direction === "APPLY") {
          cur.apply = round2(cur.apply.plus(money(st.settlement.amount)));
        } else if (st.settlement.direction === "CARRYOVER_OUT") {
          cur.carryover = round2(
            cur.carryover.plus(money(st.settlement.amount)),
          );
        }
        groupedByAdv.set(advId, cur);
      }

      for (const [advId, grp] of Array.from(groupedByAdv.entries())) {
        const advRow = advanceRowById.get(advId);
        if (!advRow) continue;
        const adv = advRow.advance;
        const cutoffTime = grp.cutoff ? grp.cutoff.getTime() : null;

        const priorPayrollSettlements = allSettlements.filter((st) => {
          if (Number(st.settlement.advanceId) !== advId) return false;
          if (
            st.settlement.direction !== "APPLY" &&
            st.settlement.direction !== "CARRYOVER_OUT"
          ) {
            return false;
          }
          if (reversedSettlementIds.has(Number(st.settlement.id))) return false;
          if (Number(st.settlement.runId) === Number(run.id)) return false;
          return (
            st.runPeriod < run.period ||
            (st.runPeriod === run.period &&
              Number(st.settlement.runId) < Number(run.id))
          );
        });
        const priorPayrollSum = priorPayrollSettlements.reduce(
          (s, st) => s.plus(money(st.settlement.amount)),
          new Decimal(0),
        );
        const priorRepaySum = allRepayAllocs
          .filter(
            (ra) =>
              Number(ra.advanceId) === advId &&
              ra.direction === "APPLY" &&
              !reversedRepayAllocIds.has(Number(ra.id)) &&
              (cutoffTime == null || ra.createdAt.getTime() <= cutoffTime),
          )
          .reduce((s, ra) => s.plus(money(ra.amount)), new Decimal(0));
        const priorTermSum = allTermAllocs
          .filter(
            (ta) =>
              Number(ta.advanceId) === advId &&
              ta.direction === "APPLY" &&
              !reversedTermAllocIds.has(Number(ta.id)) &&
              (cutoffTime == null || ta.occurredAt.getTime() <= cutoffTime),
          )
          .reduce((s, ta) => s.plus(money(ta.amount)), new Decimal(0));
        const priorHistSum = allHistRecovs
          .filter(
            (hr) =>
              Number(hr.advanceId) === advId &&
              hr.direction === "APPLY" &&
              !reversedHistRecovIds.has(Number(hr.id)) &&
              (cutoffTime == null || hr.createdAt.getTime() <= cutoffTime),
          )
          .reduce((s, hr) => s.plus(money(hr.amount)), new Decimal(0));

        const priorReductions = round2(
          priorPayrollSum
            .plus(priorRepaySum)
            .plus(priorTermSum)
            .plus(priorHistSum),
        );
        const previousBalance = Decimal.max(
          grp.apply.plus(grp.carryover),
          round2(money(adv.amount).minus(priorReductions)),
        );
        const remainingBalance = Decimal.max(
          0,
          round2(previousBalance.minus(grp.apply)),
        );
        const instCount = Math.max(1, Number(adv.installmentsCount ?? 1));
        const priorApplyCount = priorPayrollSettlements.filter(
          (st) => st.settlement.direction === "APPLY",
        ).length;
        const instIdx =
          instCount > 1 ? Math.min(instCount, priorApplyCount + 1) : null;

        let carryoverNote: string | null = null;
        if (grp.carryover.gt(0)) {
          const children = childAdvancesByOriginId.get(advId) ?? [];
          const matchingChild =
            children.find((c) => money(c.amount).eq(grp.carryover)) ??
            children.at(-1);
          carryoverNote = matchingChild?.note ?? null;
        }

        advanceLines.push({
          advanceId: advId,
          sourceType: adv.sourceType,
          label:
            instCount > 1 && instIdx != null
              ? `${advanceSourceTypeLabel(adv.sourceType)} ${instIdx}/${instCount}`
              : advanceSourceTypeLabel(adv.sourceType),
          voucherNumber: advRow.voucherNumber ?? null,
          installmentsCount: instCount,
          installmentIndex: instIdx,
          previousBalance: toDbMoney(previousBalance),
          deductedNow: toDbMoney(grp.apply),
          remainingBalance: toDbMoney(remainingBalance),
          carryoverAmount: toDbMoney(grp.carryover),
          carryoverNote,
        });
      }
    }

    // Net & Payout Rail + IL-08 Zero-Net Closure
    const accountingNetDec = round2(money(it.net));
    const activePayment = !isReversed
      ? (activePaymentByItemId.get(itemId) ?? null)
      : null;

    let cashRoundingDiff = "0.00";
    let netPaidAmount = toDbMoney(accountingNetDec);
    let paymentMethod: "CASH" | "CARD" | "TRANSFER" | "WALLET" | null = null;
    let cashBucket: "TREASURY" | "DRAWER" | null = null;
    let paymentReference: string | null = null;
    let receiptId: number | null = null;
    let paidAt: string | null = null;
    let settledZeroNetAt: string | null = null;

    if (activePayment) {
      cashRoundingDiff = activePayment.signedDifference;
      netPaidAmount = activePayment.actualPayout;
      paymentMethod = activePayment.paymentMethod;
      cashBucket = activePayment.cashBucket;
      paymentReference = activePayment.referenceNumber;
      receiptId = activePayment.receiptId;
      paidAt = activePayment.paidAtYmd;
      if (money(activePayment.actualPayout).isZero()) {
        settledZeroNetAt = activePayment.paidAtYmd;
      }
    } else if (!isReversed && accountingNetDec.isZero()) {
      const zeroAuditAt = zeroNetAuditAtByItemId.get(itemId) ?? null;
      if (zeroAuditAt) {
        settledZeroNetAt = zeroAuditAt;
      } else if (run.status === "paid") {
        settledZeroNetAt =
          toIsoOrNull(run.paidAt) ??
          toIsoOrNull(run.approvedAt) ??
          `${run.period}-28T00:00:00.000Z`;
      }
    }

    const settledByAdvancesFully =
      !isReversed &&
      accountingNetDec.isZero() &&
      advanceDeductionDec.gt(0) &&
      settledZeroNetAt != null;

    let statusKey: PayslipStatusKey;
    let statusLabel: string;
    if (isReversed) {
      statusKey = "reversed";
      statusLabel = "معكوس";
    } else if (run.status === "cancelled") {
      statusKey = "cancelled";
      statusLabel = "ملغى";
    } else if (settledZeroNetAt != null && accountingNetDec.isZero()) {
      statusKey = "settled_zero_net";
      statusLabel = advanceDeductionDec.gt(0)
        ? "مسوّى بالكامل عبر السلف المستلمة (0 د.ع نقداً)"
        : "مسوّى بالكامل عبر الاستقطاعات (0 د.ع نقداً)";
    } else if (activePayment) {
      statusKey = "paid";
      statusLabel = money(activePayment.actualPayout).isZero()
        ? "تسوية تقريب بلا صرف نقدي"
        : "مدفوع";
    } else if (run.status === "draft") {
      statusKey = "draft";
      statusLabel = "مسوّدة";
    } else {
      statusKey = "approved";
      statusLabel = "معتمد";
    }

    const tafqitTarget =
      activePayment != null ? netPaidAmount : toDbMoney(accountingNetDec);
    const tafqitWords = formatArabicMoneyWords(tafqitTarget);

    // Below-the-line priorDirectPayouts during run.period (outside payroll run!)
    const priorDirectPayouts: PayslipPriorDirectPayoutLine[] = [];
    for (const r of empBonuses) {
      if (
        r.bonus.disbursementType !== "CASH_TREASURY" ||
        r.bonus.status !== "PAID" ||
        r.bonus.returnedAt != null ||
        r.receiptStatus !== "COMPLETED"
      ) {
        continue;
      }
      const ymd = toYmdOrNull(
        r.receiptVoucherDate ?? r.bonus.paidAt ?? r.receiptCreatedAt,
      );
      if (!ymd || ymd.slice(0, 7) !== run.period) continue;
      priorDirectPayouts.push({
        kind: "SPOT_BONUS",
        voucherNumber: r.receiptVoucherNumber ?? null,
        referenceNumber: r.receiptRef ?? null,
        amount: toDbMoney(money(r.bonus.amount)),
        reason: r.bonus.reason,
        paidAt: ymd,
      });
    }

    for (const r of encashmentLeaveRows) {
      if (Number(r.leave.employeeId) !== empId) continue;
      const env = parseLeaveEncashmentEnvelope(r.leave.reason);
      if (
        !env ||
        env.disbursementType !== "DIRECT_PAYOUT" ||
        env.receiptId == null ||
        env.cancelledAt != null
      ) {
        continue;
      }
      const rec = directEncReceiptById.get(env.receiptId);
      if (!rec || rec.status !== "COMPLETED") continue;
      const ymd = toYmdOrNull(
        rec.voucherDate ?? rec.executedAt ?? env.paidAt ?? rec.createdAt,
      );
      if (!ymd || ymd.slice(0, 7) !== run.period) continue;
      priorDirectPayouts.push({
        kind: "LEAVE_ENCASHMENT",
        voucherNumber: rec.voucherNumber ?? null,
        referenceNumber: rec.referenceNumber ?? null,
        amount: toDbMoney(money(env.amount)),
        reason: env.userReason || "بدل تعويض إجازات فوري",
        paidAt: ymd,
      });
    }

    priorDirectPayouts.sort((a, b) => a.paidAt.localeCompare(b.paidAt));

    result.set(itemId, {
      runId: Number(run.id),
      itemId,
      revisionNo: activeRevision,
      snapshotVersion,
      period: run.period,
      accrualDate: run.accrualDate ? String(run.accrualDate) : null,
      runStatus: run.status,
      isReversed,
      statusKey,
      statusLabel,
      employeeId: empId,
      employeeName: empName,
      branchId: resolvedBranchId,
      branchName: resolvedBranchName,
      department: joined.department ?? null,
      jobTitle: joined.position ?? null,
      payType,
      payTypeLabel: payTypeLabel(payType),
      contractSalary,
      contractAllowances,
      workedHours: it.hours != null ? String(it.hours) : null,
      workedDays,
      scheduledDays,
      overtimeHours: null,

      baseEarned: toDbMoney(baseEarned),
      allowancesEarned: toDbMoney(allowancesEarned),
      overtimeAmount: toDbMoney(overtimeAmount),
      spotBonusAmount: toDbMoney(spotBonusAmount),
      spotBonusLines,
      leaveEncashmentAmount: toDbMoney(leaveEncashmentAmount),
      commissionAmount: toDbMoney(commissionAmount),
      grossEarnedTotal: toDbMoney(grossEarnedTotal),

      leaveDeductionAmount: toDbMoney(leaveDeductionDec),
      suspensionDeductionAmount: toDbMoney(suspensionDeductionDec),
      manualWageReductionAmount: toDbMoney(manualWageReductionDec),
      socialSecurityEmployee: toDbMoney(socialSecEmpDec),
      socialSecurityEmployeeRate,
      incomeTax: toDbMoney(incomeTaxDec),
      penaltyDeductionAmount: toDbMoney(penaltyDeductionDec),
      penaltyDeductionKnown,
      penaltyLines,
      advanceDeductionAmount: toDbMoney(advanceDeductionDec),
      advanceLines,
      totalDeductionsAndAdvances: toDbMoney(totalDeductionsDec),

      accountingNet: toDbMoney(accountingNetDec),
      cashRoundingDiff,
      netPaidAmount,
      tafqitWords,
      paymentMethod,
      cashBucket,
      paymentReference,
      receiptId,
      paidAt,
      settledZeroNetAt,
      settledByAdvancesFully,
      note: it.note ?? null,

      priorDirectPayouts,
    });
  }

  return result;
}

export async function buildPayslipDtoTx(
  tx: Tx,
  input: {
    runId: number;
    employeeId: number;
  },
): Promise<PayslipDto> {
  const map = await buildPayslipDtosForRunTx(tx, input);
  const dto = Array.from(map.values())[0];
  if (!dto) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "قسيمة الراتب غير متوفرة",
        why: "لم يُعثر على بند راتب يخص الموظف ضمن مسيّر الرواتب المحدد",
        doThis: "تأكد من اختيار مسيّر الفترة المعتمدة أو راجع قسم الموارد البشرية",
      }),
    });
  }
  return dto;
}

export async function listEmployeePayslips(
  employeeId: number,
  scopedBranchId?: number,
): Promise<PayslipDto[]> {
  const db = requireDb();
  return db.transaction(async (tx) => {
    const [emp] = await tx
      .select({ id: employees.id, branchId: employees.branchId })
      .from(employees)
      .where(eq(employees.id, employeeId))
      .for("share")
      .limit(1);
    if (!emp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر عرض قسائم رواتب الموظف",
          why: "الموظف المطلوب غير موجود في النظام",
          doThis: "تحقّق من سجل الموظف وأعد المحاولة",
        }),
      });
    }
    if (scopedBranchId != null && Number(emp.branchId) !== scopedBranchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح بعرض قسائم رواتب هذا الموظف",
          why: "الموظف يتبع فرعاً خارج نطاق صلاحياتك",
          doThis: "اختر موظفاً ضمن فرعك أو راجع الإدارة العامة",
        }),
      });
    }

    const candidateRuns = await tx
      .select({ runId: payrollRuns.id })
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
          eq(payrollItems.employeeId, employeeId),
          inArray(payrollRuns.status, ["approved", "paid"]),
        ),
      )
      .orderBy(desc(payrollRuns.period), desc(payrollRuns.id))
      .limit(24);

    const out: PayslipDto[] = [];
    for (const r of candidateRuns) {
      const dto = await buildPayslipDtoTx(tx, {
        runId: Number(r.runId),
        employeeId,
      });
      if (!dto.isReversed) out.push(dto);
    }
    return out;
  });
}
