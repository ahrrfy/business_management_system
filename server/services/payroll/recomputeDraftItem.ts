import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  commissionRuns,
  employeeAdvances,
  employeeLoanRequests,
  employeePenalties,
  employees,
  employeeSpotBonuses,
  hrAttendanceSettings,
  leaveRequests,
  payrollItems,
  payrollObligations,
  payrollPenaltyAllocations,
  payrollRuns,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { rethrowIfTransactionFatal } from "../../lib/txFatalError";
import { logger } from "../../logger";
import {
  computeDueAdvanceAmountForPeriod,
  filterDisbursedActiveAdvancesTx,
} from "../advances";
import { hoursForDay, type WorkSchedule } from "../hr/attendancePay";
import { money, round2, toDbMoney, type DecimalInput } from "../money";
import {
  computeLegalComponents,
  getPayrollLegalSettings,
} from "../payrollLegalService";
import {
  computeEmployeePenaltyDailyRate,
  computeNet,
  effectivePayrollItemGross,
  expandSpans,
  periodAccrualDate,
  recomputeRunTotals,
  resolvePenaltyDeductionCap,
} from "./helpers";
import { buildPayrollLegalPolicyEvidence } from "./legalSnapshot";
import {
  decodeTerminationWageCoverage,
  encodeTerminationWageCoverage,
} from "./terminationCoverage";
import { extractInsertId } from "../../lib/insertId";
import {
  allocatePenaltyCap,
  readReversedPenaltyItemKeysTx,
  savePenaltyAllocationsTx,
  type PenaltySource,
} from "./penaltyAllocations";
import {
  encodeLeaveEncashmentEnvelope,
  LEAVE_ENCASHMENT_TYPE,
  parseLeaveEncashmentEnvelope,
} from "../hr/leaveEncashmentEnvelope";
import {
  projectIntraMonthWageSegmentsTx,
  resolveEmployeeWageOnDate,
} from "../hr/payrollWageBasis";

const ZERO = new Decimal(0);

export interface RecomputeDraftPayrollItemInput {
  employeeId: number;
  period?: string;
  runId?: number;
  itemId?: number;
  /** Optional explicit override for manual non-leave, non-suspension wage reduction. */
  manualWageReduction?: DecimalInput;
  /** Legacy v2 updateItem preserves pre-existing statutory deductions when manualWageReduction is not explicitly requested. */
  preserveStatutory?: boolean;
  /** Caller already holds Step 4 `employees(employeeId) FOR UPDATE` (e.g. inside `approveRun` / `activateAdvance`). */
  employeeAlreadyLocked?: boolean;
}

export interface RecomputedDraftPayrollItemSummary {
  runId: number;
  itemId: number;
  period: string;
  advanceDeduction: string;
  penaltyDeduction: string;
  wageReduction: string;
  statutoryDeduction: string;
  deductions: string;
  net: string;
}

/**
 * Acquires Step 6 locks (`payrollRuns FOR UPDATE` -> `payrollItems FOR UPDATE`) right after
 * Step 4 (`employees FOR UPDATE`) and BEFORE Step 7 (`employeeLoanRequests` / `employeeAdvances`),
 * guaranteeing strictly monotonic lock acquisition across multi-step HR transactions.
 */
export async function prelockDraftPayrollRunsForEmployeeTx(
  tx: Tx,
  employeeId: number,
  period?: string | null,
  options?: { noWait?: boolean },
): Promise<number[]> {
  const lockOpts = options?.noWait ? ({ noWait: true } as const) : undefined;
  const selectDistinctOrSelect =
    typeof tx.selectDistinct === "function"
      ? tx.selectDistinct.bind(tx)
      : tx.select.bind(tx);
  const itemCandidates = await selectDistinctOrSelect({ id: payrollRuns.id })
    .from(payrollRuns)
    .innerJoin(
      payrollItems,
      and(
        eq(payrollItems.runId, payrollRuns.id),
        eq(payrollItems.employeeId, employeeId),
      ),
    )
    .where(
      and(
        eq(payrollRuns.status, "draft"),
        period != null ? eq(payrollRuns.period, period) : undefined,
      ),
    )
    .orderBy(asc(payrollRuns.id));

  const periodCandidates =
    period != null
      ? await tx
          .select({ id: payrollRuns.id })
          .from(payrollRuns)
          .where(
            and(
              eq(payrollRuns.status, "draft"),
              eq(payrollRuns.period, period),
            ),
          )
          .orderBy(asc(payrollRuns.id))
      : [];

  const candidateIds = Array.from(
    new Set([
      ...itemCandidates.map((r) => Number(r.id)),
      ...periodCandidates.map((r) => Number(r.id)),
    ]),
  ).sort((a, b) => a - b);

  if (candidateIds.length === 0) return [];

  const runs = await tx
    .select({ id: payrollRuns.id })
    .from(payrollRuns)
    .where(
      and(
        inArray(payrollRuns.id, candidateIds),
        eq(payrollRuns.status, "draft"),
      ),
    )
    .orderBy(asc(payrollRuns.id))
    .for("update", lockOpts);

  if (runs.length === 0) return [];
  const runIds = runs.map((r) => Number(r.id));

  await tx
    .select({ id: payrollItems.id })
    .from(payrollItems)
    .where(inArray(payrollItems.runId, runIds))
    .orderBy(asc(payrollItems.runId), asc(payrollItems.id))
    .for("update", lockOpts);

  return runIds;
}

function isPayrollAllocationActive(
  row: {
    runId: number | string | null;
    revisionNo: number | string | null;
    itemId: number | string | null;
    runStatus: string | null;
    obligationStatus: string | null;
  },
  reversedItemKeys: Set<string>,
): boolean {
  if (row.runId == null || row.itemId == null) return false;
  if (row.runStatus === "cancelled") return false;
  if (row.obligationStatus === "REVERSED") return false;
  return !reversedItemKeys.has(
    `PAYROLL:ACCRUAL-REV:${Number(row.runId)}:${Number(row.revisionNo ?? 0)}:${Number(row.itemId)}`,
  );
}

async function lockAndReadPenaltySourcesForDraftItemTx(
  tx: Tx,
  employeeId: number,
  runId: number,
  itemId: number,
  period: string,
): Promise<{
  sources: PenaltySource[];
  previouslyAllocatedOnItem: Decimal;
  hasAnySuspensionRecord: boolean;
  activeSuspensionSpans: Array<{ from: string; to: string }>;
}> {
  const periodStart = `${period}-01`;
  const periodEnd = periodAccrualDate(period);
  // Step 7 strict lock order: employeePenalties (ORDER BY id ASC) -> payrollPenaltyAllocations (ORDER BY id ASC)
  const allPenalties = await tx
    .select({
      id: employeePenalties.id,
      employeeId: employeePenalties.employeeId,
      penaltyType: employeePenalties.penaltyType,
      decisionNumber: employeePenalties.decisionNumber,
      decisionDate: employeePenalties.decisionDate,
      deductionAmount: employeePenalties.deductionAmount,
      waivedAmount: employeePenalties.waivedAmount,
      suspensionFrom: employeePenalties.suspensionFrom,
      suspensionTo: employeePenalties.suspensionTo,
      status: employeePenalties.status,
      payrollRunId: employeePenalties.payrollRunId,
    })
    .from(employeePenalties)
    .where(eq(employeePenalties.employeeId, employeeId))
    .orderBy(asc(employeePenalties.id))
    .for("update");

  const hasAnySuspensionRecord = allPenalties.some(
    (p) => p.penaltyType === "SUSPENSION",
  );
  const activeSuspensionSpans = allPenalties
    .filter(
      (p) =>
        p.penaltyType === "SUSPENSION" &&
        (p.status === "APPROVED" || p.status === "APPLIED") &&
        p.suspensionFrom != null &&
        p.suspensionTo != null &&
        String(p.suspensionFrom).slice(0, 10) <= periodEnd &&
        String(p.suspensionTo).slice(0, 10) >= periodStart,
    )
    .map((p) => ({
      from: String(p.suspensionFrom).slice(0, 10),
      to: String(p.suspensionTo).slice(0, 10),
    }));

  const rawPenalties = allPenalties.filter(
    (p) =>
      p.penaltyType !== "SUSPENSION" &&
      (p.status === "APPROVED" || p.status === "APPLIED") &&
      money(p.deductionAmount).gt(0) &&
      String(p.decisionDate).slice(0, 7) <= period,
  );

  const existingItemAllocations = await tx
    .select({
      id: payrollPenaltyAllocations.id,
      amount: payrollPenaltyAllocations.amount,
    })
    .from(payrollPenaltyAllocations)
    .where(eq(payrollPenaltyAllocations.itemId, itemId))
    .orderBy(asc(payrollPenaltyAllocations.id))
    .for("update");

  const previouslyAllocatedOnItem = round2(
    existingItemAllocations.reduce(
      (sum, row) => sum.plus(money(row.amount)),
      ZERO,
    ),
  );

  if (rawPenalties.length === 0) {
    return {
      sources: [],
      previouslyAllocatedOnItem,
      hasAnySuspensionRecord,
      activeSuspensionSpans,
    };
  }

  const penaltyIds = rawPenalties.map((p) => Number(p.id));
  await tx
    .select({ id: payrollPenaltyAllocations.id })
    .from(payrollPenaltyAllocations)
    .where(inArray(payrollPenaltyAllocations.penaltyId, penaltyIds))
    .orderBy(asc(payrollPenaltyAllocations.id))
    .for("update");

  const joinedAllocations = await tx
    .select({
      id: payrollPenaltyAllocations.id,
      penaltyId: payrollPenaltyAllocations.penaltyId,
      runId: payrollPenaltyAllocations.runId,
      itemId: payrollPenaltyAllocations.itemId,
      terminationId: payrollPenaltyAllocations.terminationId,
      direction: payrollPenaltyAllocations.direction,
      amount: payrollPenaltyAllocations.amount,
      revisionNo: payrollItems.revisionNo,
      period: payrollRuns.period,
      runStatus: payrollRuns.status,
      obligationStatus: payrollObligations.status,
    })
    .from(payrollPenaltyAllocations)
    .leftJoin(payrollRuns, eq(payrollPenaltyAllocations.runId, payrollRuns.id))
    .leftJoin(payrollItems, eq(payrollPenaltyAllocations.itemId, payrollItems.id))
    .leftJoin(
      payrollObligations,
      and(
        eq(payrollObligations.itemId, payrollItems.id),
        eq(payrollObligations.runId, payrollRuns.id),
        eq(payrollObligations.revisionNo, payrollItems.revisionNo),
        eq(payrollObligations.kind, "SALARY_NET"),
      ),
    )
    .where(inArray(payrollPenaltyAllocations.penaltyId, penaltyIds))
    .orderBy(asc(payrollPenaltyAllocations.id));

  const reversedItemKeys = await readReversedPenaltyItemKeysTx(
    tx,
    joinedAllocations
      .map((a) => (a.runId == null ? 0 : Number(a.runId)))
      .filter((id) => id > 0),
    true,
  );

  // Sort in business allocation order (decisionDate ASC, id ASC) in memory after locking by id ASC
  const orderedPenalties = [...rawPenalties].sort((left, right) => {
    const dLeft = String(left.decisionDate);
    const dRight = String(right.decisionDate);
    if (dLeft !== dRight) return dLeft.localeCompare(dRight);
    return Number(left.id) - Number(right.id);
  });

  const sources: PenaltySource[] = [];
  for (const source of orderedPenalties) {
    const pAllocs = joinedAllocations.filter(
      (a) => Number(a.penaltyId) === Number(source.id),
    );
    const activePayrollAllocs = pAllocs.filter((a) =>
      isPayrollAllocationActive(a, reversedItemKeys),
    );
    const hasFuture = activePayrollAllocs.some(
      (a) => a.period != null && String(a.period) > period,
    );
    const hasCurrent = activePayrollAllocs.some(
      (a) => Number(a.runId) === runId,
    );
    if (hasFuture && !hasCurrent) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر إعادة احتساب استقطاع العقوبة في المسودة",
          why: `العقوبة #${source.id} محجوزة مسبقاً في مسيّر شهر لاحق`,
          doThis: "راجع المسيّر اللاحق واحذف مسودته أولاً إن لزم",
        }),
      });
    }

    const eligibleApproved =
      source.status === "APPROVED" &&
      (source.payrollRunId == null || Number(source.payrollRunId) === runId);
    const eligibleSplitApplied =
      source.status === "APPLIED" && hasCurrent && hasFuture;
    if (!eligibleApproved && !eligibleSplitApplied) {
      continue;
    }

    const allocatedOtherRuns = activePayrollAllocs
      .filter((a) => Number(a.runId) !== runId)
      .reduce((sum, a) => sum.plus(money(a.amount)), ZERO);

    const allocatedTerminations = pAllocs
      .filter((a) => a.terminationId != null)
      .reduce(
        (sum, a) =>
          a.direction === "REVERSE"
            ? sum.minus(money(a.amount))
            : sum.plus(money(a.amount)),
        ZERO,
      );

    const original = round2(
      Decimal.max(
        0,
        money(source.deductionAmount).minus(money(source.waivedAmount ?? 0)),
      ),
    );
    const allocatedElsewhere = Decimal.max(
      0,
      round2(allocatedOtherRuns.plus(allocatedTerminations)),
    );
    const remaining = Decimal.max(0, round2(original.minus(allocatedElsewhere)));

    sources.push({
      id: Number(source.id),
      employeeId: Number(source.employeeId),
      decisionNumber: source.decisionNumber,
      decisionDate: String(source.decisionDate),
      original,
      remaining,
      futureReserved: round2(
        activePayrollAllocs
          .filter((a) => a.period != null && String(a.period) > period)
          .reduce((sum, a) => sum.plus(money(a.amount)), ZERO),
      ),
      capturedRunIds: activePayrollAllocs
        .filter((a) => Number(a.runId) !== runId)
        .map((a) => Number(a.runId)),
    });
  }

  return {
    sources,
    previouslyAllocatedOnItem,
    hasAnySuspensionRecord,
    activeSuspensionSpans,
  };
}

/**
 * الدالة الذرّية الموحّدة لمزامنة وإعادة احتساب بند مسودة مسيّر الرواتب (`draft`):
 * تطبق شلال الأولوية الخماسي (المستوى 0..5) وتحدّث الضمان والضريبة والعقوبات والسلف ومجاميع المسيّر
 * تحت قانون الترتيب الكلي الصارم للأقفال.
 */
export async function recomputeDraftPayrollItemTx(
  tx: Tx,
  input: RecomputeDraftPayrollItemInput,
): Promise<{
  updated: boolean;
  items: RecomputedDraftPayrollItemSummary[];
}> {
  const employeeId = Number(input.employeeId);
  if (!Number.isInteger(employeeId) || employeeId <= 0) {
    return { updated: false, items: [] };
  }

  // Step 4: employees(employeeId) FOR UPDATE (skip redundant FOR UPDATE when caller already holds the Step 4 lock)
  const empBaseQuery = tx
    .select({
      id: employees.id,
      branchId: employees.branchId,
      payType: employees.payType,
      salary: employees.salary,
      allowances: employees.allowances,
      dayRates: employees.dayRates,
      workSchedule: employees.workSchedule,
      attendanceExempt: employees.attendanceExempt,
      hireDate: employees.hireDate,
      terminationDate: employees.terminationDate,
      employmentStatus: employees.employmentStatus,
    })
    .from(employees)
    .where(eq(employees.id, employeeId));
  const [emp] = await (input.employeeAlreadyLocked
    ? empBaseQuery.limit(1)
    : empBaseQuery.for("update").limit(1));
  if (!emp) {
    return { updated: false, items: [] };
  }

  // Step 5: Read payrollLegalSettings + hrAttendanceSettings (plain read — avoids locking conflict with approvePayrollAccrualTx)
  const legalSettings = await getPayrollLegalSettings(tx);
  const currentLegalEvidence = buildPayrollLegalPolicyEvidence(legalSettings);
  const enforceTenPercentPenaltyCap = Boolean(
    legalSettings.enforceTenPercentPenaltyCap,
  );
  const [attSettingsRow] = await tx
    .select({ attendancePayEnabled: hrAttendanceSettings.attendancePayEnabled })
    .from(hrAttendanceSettings)
    .where(eq(hrAttendanceSettings.id, 1))
    .limit(1);
  const attendancePayOn = Boolean(attSettingsRow?.attendancePayEnabled);

  // Step 6: payrollRuns(id ASC) FOR UPDATE -> ALL payrollItems(runId ASC, id ASC) FOR UPDATE
  const matchingDraftRuns = await tx
    .select({ id: payrollRuns.id })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.status, "draft"),
        input.runId != null ? eq(payrollRuns.id, input.runId) : undefined,
        input.period != null ? eq(payrollRuns.period, input.period) : undefined,
      ),
    )
    .orderBy(asc(payrollRuns.id));

  if (matchingDraftRuns.length === 0) {
    return { updated: false, items: [] };
  }

  const matchingDraftRunIds = matchingDraftRuns.map((r) => Number(r.id));
  const empItemRows = await tx
    .select({ runId: payrollItems.runId })
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.employeeId, employeeId),
        inArray(payrollItems.runId, matchingDraftRunIds),
        input.itemId != null ? eq(payrollItems.id, input.itemId) : undefined,
      ),
    );

  const candidateRunIds =
    empItemRows.length > 0
      ? Array.from(new Set(empItemRows.map((r) => Number(r.runId)))).sort(
          (a, b) => a - b,
        )
      : input.itemId == null && (input.runId != null || input.period != null)
        ? matchingDraftRunIds
        : [];

  if (candidateRunIds.length === 0) {
    return { updated: false, items: [] };
  }

  const draftRuns = await tx
    .select({
      id: payrollRuns.id,
      period: payrollRuns.period,
      branchId: payrollRuns.branchId,
      revisionNo: payrollRuns.revisionNo,
      status: payrollRuns.status,
      snapshotVersion: payrollRuns.snapshotVersion,
      legalPolicyHash: payrollRuns.legalPolicyHash,
      notes: payrollRuns.notes,
    })
    .from(payrollRuns)
    .where(
      and(
        inArray(payrollRuns.id, candidateRunIds),
        eq(payrollRuns.status, "draft"),
      ),
    )
    .orderBy(asc(payrollRuns.id))
    .for("update");

  if (draftRuns.length === 0) {
    return { updated: false, items: [] };
  }

  const runIds = draftRuns.map((r) => Number(r.id));
  const allLockedRunItems = await tx
    .select()
    .from(payrollItems)
    .where(inArray(payrollItems.runId, runIds))
    .orderBy(asc(payrollItems.runId), asc(payrollItems.id))
    .for("update");

  // Step 7.1: commissionRuns (ORDER BY id ASC)
  const targetPeriods = Array.from(new Set(draftRuns.map((r) => r.period)));
  if (targetPeriods.length > 0) {
    await tx
      .select({ id: commissionRuns.id })
      .from(commissionRuns)
      .where(
        and(
          inArray(commissionRuns.period, targetPeriods),
          eq(commissionRuns.status, "approved"),
        ),
      )
      .orderBy(asc(commissionRuns.id))
      .for("share");
  }

  // Step 7.2: employeeSpotBonuses (ORDER BY id ASC FOR UPDATE)
  const allEmpSpotBonuses = await tx
    .select({
      id: employeeSpotBonuses.id,
      amount: employeeSpotBonuses.amount,
      status: employeeSpotBonuses.status,
      payrollRunId: employeeSpotBonuses.payrollRunId,
      approvedAt: employeeSpotBonuses.approvedAt,
    })
    .from(employeeSpotBonuses)
    .where(
      and(
        eq(employeeSpotBonuses.employeeId, employeeId),
        eq(employeeSpotBonuses.disbursementType, "PAYROLL_ADDITION"),
      ),
    )
    .orderBy(asc(employeeSpotBonuses.id))
    .for("update");

  // Step 7.2b: leaveRequests (LEAVE_ENCASHMENT) FOR UPDATE (ORDER BY id ASC)
  const allEmpLeaveEncashments = await tx
    .select({
      id: leaveRequests.id,
      status: leaveRequests.status,
      reason: leaveRequests.reason,
    })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.employeeId, employeeId),
        eq(leaveRequests.leaveType, LEAVE_ENCASHMENT_TYPE),
      ),
    )
    .orderBy(asc(leaveRequests.id))
    .for("update");

  // SP-01: If a draft run (snapshotVersion >= 3) has no item yet for a non-future-hire terminated employee
  // who now has an eligible APPROVED PAYROLL_ADDITION bonus or leave encashment, materialize a zero-base item cleanly.
  for (const run of draftRuns) {
    if (Number(run.snapshotVersion ?? 2) < 3 || input.itemId != null) continue;
    const hasItem = allLockedRunItems.some(
      (row) =>
        Number(row.runId) === Number(run.id) &&
        Number(row.revisionNo) === Number(run.revisionNo) &&
        Number(row.employeeId) === employeeId,
    );
    if (hasItem) continue;
    const periodEndYmd = periodAccrualDate(run.period);
    if (
      emp.hireDate != null &&
      String(emp.hireDate).slice(0, 10) > periodEndYmd
    ) {
      continue;
    }
    const eligibleSum = round2(
      allEmpSpotBonuses
        .filter((b) => {
          if (b.status !== "APPROVED") return false;
          if (b.payrollRunId != null && Number(b.payrollRunId) !== Number(run.id))
            return false;
          if (b.approvedAt == null) return true;
          const baghdadYm = new Date(b.approvedAt.getTime() + 3 * 3_600_000)
            .toISOString()
            .slice(0, 7);
          return baghdadYm <= run.period;
        })
        .reduce((sum, b) => sum.plus(money(b.amount)), ZERO),
    );
    const eligibleEncSum = round2(
      allEmpLeaveEncashments
        .filter((enc) => {
          if (enc.status !== "approved") return false;
          const env = parseLeaveEncashmentEnvelope(enc.reason);
          if (!env || env.disbursementType !== "PAYROLL_ADDITION") return false;
          if (env.payrollRunId != null && Number(env.payrollRunId) !== Number(run.id))
            return false;
          return env.payrollPeriod == null || env.payrollPeriod <= run.period;
        })
        .reduce((sum, enc) => {
          const env = parseLeaveEncashmentEnvelope(enc.reason);
          return sum.plus(money(env?.amount ?? 0));
        }, ZERO),
    );
    const combinedZeroBase = round2(eligibleSum.plus(eligibleEncSum));
    if (combinedZeroBase.lte(0)) continue;
    const noteParts: string[] = [];
    if (eligibleSum.gt(0)) noteParts.push(`مكافأة فورية: ${toDbMoney(eligibleSum)} د.ع`);
    if (eligibleEncSum.gt(0)) noteParts.push(`تعويض إجازات: ${toDbMoney(eligibleEncSum)} د.ع`);
    const insertedRes = await tx.insert(payrollItems).values({
      runId: Number(run.id),
      employeeId,
      branchIdSnapshot:
        emp.branchId != null
          ? Number(emp.branchId)
          : run.branchId != null
            ? Number(run.branchId)
            : null,
      revisionNo: Number(run.revisionNo),
      snapshotVersion: 3,
      payType: emp.payType === "hourly" ? "hourly" : "monthly",
      hours: null,
      gross: "0.00",
      spotBonus: toDbMoney(eligibleSum),
      leaveEncashment: toDbMoney(eligibleEncSum),
      leaveDeduction: "0.00",
      suspensionDeduction: "0.00",
      allowances: "0.00",
      overtime: "0.00",
      commission: "0.00",
      deductions: "0.00",
      wageReduction: "0.00",
      penaltySnapshotComplete: true,
      advanceDeduction: "0.00",
      socialSecurityEmployee: "0.00",
      incomeTax: "0.00",
      socialSecurityEmployer: "0.00",
      endOfServiceAccrual: "0.00",
      net: toDbMoney(combinedZeroBase),
      note: noteParts.join(" — ").slice(0, 255) || null,
    });
    const insertedId = extractInsertId(insertedRes);
    const [insertedRow] = await tx
      .select()
      .from(payrollItems)
      .where(eq(payrollItems.id, insertedId))
      .for("update")
      .limit(1);
    if (insertedRow) {
      allLockedRunItems.push(insertedRow);
    }
  }

  const runById = new Map(draftRuns.map((r) => [Number(r.id), r]));
  const targetItems = allLockedRunItems.filter((row) => {
    const run = runById.get(Number(row.runId));
    if (!run || Number(row.revisionNo) !== Number(run.revisionNo)) return false;
    return (
      Number(row.employeeId) === employeeId &&
      (input.itemId == null || Number(row.id) === Number(input.itemId))
    );
  });
  if (targetItems.length === 0) {
    return { updated: false, items: [] };
  }

  const summaries: RecomputedDraftPayrollItemSummary[] = [];
  const touchedRunIds = new Set<number>();

  for (const item of targetItems) {
    const run = runById.get(Number(item.runId));
    if (!run) continue;
    const runId = Number(run.id);
    const itemId = Number(item.id);
    const period = run.period;
    const snapshotVersion = Number(item.snapshotVersion ?? 2);

    // Spot bonus sync for snapshotVersion >= 3 when employeeSpotBonuses rows exist
    let spotBonus =
      snapshotVersion >= 3 ? round2(money(item.spotBonus)) : ZERO;
    if (snapshotVersion >= 3 && allEmpSpotBonuses.length > 0) {
      const eligibleBonuses = allEmpSpotBonuses.filter((b) => {
        if (b.status !== "APPROVED") return false;
        if (b.payrollRunId != null && Number(b.payrollRunId) !== runId) {
          return false;
        }
        if (b.approvedAt == null) return true;
        const baghdadYm = new Date(
          b.approvedAt.getTime() + 3 * 3_600_000,
        )
          .toISOString()
          .slice(0, 7);
        return baghdadYm <= period;
      });
      const staleLinkedIds = allEmpSpotBonuses
        .filter(
          (b) => Number(b.payrollRunId) === runId && b.status !== "APPROVED",
        )
        .map((b) => Number(b.id));
      const hadStaleLinked = staleLinkedIds.length > 0;
      if (hadStaleLinked) {
        await tx
          .update(employeeSpotBonuses)
          .set({ payrollRunId: null })
          .where(inArray(employeeSpotBonuses.id, staleLinkedIds));
        for (const row of allEmpSpotBonuses) {
          if (staleLinkedIds.includes(Number(row.id))) {
            row.payrollRunId = null;
          }
        }
      }
      const unlinkedIds = eligibleBonuses
        .filter((b) => b.payrollRunId == null)
        .map((b) => Number(b.id));
      if (unlinkedIds.length > 0) {
        await tx
          .update(employeeSpotBonuses)
          .set({ payrollRunId: runId })
          .where(inArray(employeeSpotBonuses.id, unlinkedIds));
        for (const row of eligibleBonuses) {
          if (row.payrollRunId == null) row.payrollRunId = runId;
        }
      }
      const hadAnyLinkedOrEligible =
        hadStaleLinked ||
        eligibleBonuses.length > 0 ||
        allEmpSpotBonuses.some((b) => Number(b.payrollRunId) === runId);
      if (hadAnyLinkedOrEligible) {
        spotBonus = round2(
          eligibleBonuses.reduce((sum, b) => sum.plus(money(b.amount)), ZERO),
        );
      }
      if (run.notes != null && run.notes !== "") {
        try {
          const cov = decodeTerminationWageCoverage(run.notes, period);
          const idx = cov.findIndex((c) => c.employeeId === employeeId);
          if (idx >= 0 && cov[idx]!.payrollSpotBonus !== toDbMoney(spotBonus)) {
            cov[idx] = {
              ...cov[idx]!,
              payrollSpotBonus: toDbMoney(spotBonus),
            };
            const updatedNotes = encodeTerminationWageCoverage(period, cov);
            await tx
              .update(payrollRuns)
              .set({ notes: updatedNotes })
              .where(eq(payrollRuns.id, runId));
            run.notes = updatedNotes;
          }
        } catch {
          // Non-coverage notes remain untouched
        }
      }
    }

    // Leave encashment sync for snapshotVersion >= 3 when LEAVE_ENCASHMENT rows exist
    let leaveEncashment =
      snapshotVersion >= 3 ? round2(money(item.leaveEncashment)) : ZERO;
    if (snapshotVersion >= 3 && allEmpLeaveEncashments.length > 0) {
      let hadStaleLinkedEnc = false;
      const eligibleEncRows: Array<{
        row: (typeof allEmpLeaveEncashments)[number];
        env: NonNullable<ReturnType<typeof parseLeaveEncashmentEnvelope>>;
      }> = [];
      for (const encRow of allEmpLeaveEncashments) {
        const env = parseLeaveEncashmentEnvelope(encRow.reason);
        if (!env || env.disbursementType !== "PAYROLL_ADDITION") continue;
        if (Number(env.payrollRunId) === runId && encRow.status !== "approved") {
          hadStaleLinkedEnc = true;
          const unlinkedReason = encodeLeaveEncashmentEnvelope({
            ...env,
            payrollRunId: null,
          });
          await tx
            .update(leaveRequests)
            .set({ reason: unlinkedReason })
            .where(eq(leaveRequests.id, encRow.id));
          encRow.reason = unlinkedReason;
          continue;
        }
        if (encRow.status !== "approved") continue;
        if (env.payrollRunId != null && Number(env.payrollRunId) !== runId) {
          continue;
        }
        if (env.payrollPeriod != null && env.payrollPeriod > period) {
          continue;
        }
        eligibleEncRows.push({ row: encRow, env });
      }
      for (const eligible of eligibleEncRows) {
        if (eligible.env.payrollRunId == null) {
          const linkedReason = encodeLeaveEncashmentEnvelope({
            ...eligible.env,
            payrollRunId: runId,
          });
          await tx
            .update(leaveRequests)
            .set({ reason: linkedReason })
            .where(eq(leaveRequests.id, eligible.row.id));
          eligible.row.reason = linkedReason;
        }
      }
      const hadAnyLinkedOrEligibleEnc =
        hadStaleLinkedEnc ||
        eligibleEncRows.length > 0 ||
        allEmpLeaveEncashments.some((encRow) => {
          const env = parseLeaveEncashmentEnvelope(encRow.reason);
          return env != null && Number(env.payrollRunId) === runId;
        });
      if (hadAnyLinkedOrEligibleEnc || allEmpLeaveEncashments.length > 0) {
        leaveEncashment = round2(
          eligibleEncRows.reduce(
            (sum, entry) => sum.plus(money(entry.env.amount)),
            ZERO,
          ),
        );
      }
    }

    // Step 7.3 & 7.4: employeePenalties -> payrollPenaltyAllocations (ORDER BY id ASC)
    const {
      sources: penaltySources,
      previouslyAllocatedOnItem,
      hasAnySuspensionRecord,
      activeSuspensionSpans,
    } = await lockAndReadPenaltySourcesForDraftItemTx(
      tx,
      employeeId,
      runId,
      itemId,
      period,
    );

    // Step 7.5 & 7.6: employeeLoanRequests -> employeeAdvances (ORDER BY id ASC)
    await tx
      .select({ id: employeeLoanRequests.id })
      .from(employeeLoanRequests)
      .where(
        and(
          eq(employeeLoanRequests.employeeId, employeeId),
          inArray(employeeLoanRequests.status, ["PENDING", "APPROVED"]),
        ),
      )
      .orderBy(asc(employeeLoanRequests.id))
      .for("share");

    const rawActiveAdvances = await tx
      .select()
      .from(employeeAdvances)
      .where(
        and(
          eq(employeeAdvances.employeeId, employeeId),
          eq(employeeAdvances.status, "ACTIVE"),
        ),
      )
      .orderBy(asc(employeeAdvances.id))
      .for("update");
    const activeAdvances = await filterDisbursedActiveAdvancesTx(
      tx,
      rawActiveAdvances,
      { lockCurrent: true },
    );

    const priorEffectiveGross = effectivePayrollItemGross({
      snapshotVersion,
      gross: item.gross,
      spotBonus: item.spotBonus,
      leaveEncashment: item.leaveEncashment,
    });
    const effectiveGross = effectivePayrollItemGross({
      snapshotVersion,
      gross: item.gross,
      spotBonus: toDbMoney(spotBonus),
      leaveEncashment: toDbMoney(leaveEncashment),
    });
    const overtime = round2(money(item.overtime));
    const commission = round2(money(item.commission));
    const grossEarned = round2(effectiveGross.plus(overtime).plus(commission));

    const monthly = item.payType === "monthly";
    const isZeroBaseTerminated =
      money(item.gross).isZero() &&
      (emp.employmentStatus === "terminated" ||
        (emp.terminationDate != null &&
          String(emp.terminationDate).slice(0, 7) <= period));
    const onAttendancePath =
      monthly && attendancePayOn && !emp.attendanceExempt && !isZeroBaseTerminated;

    // ── Level 0: Non-earned wage reductions (before statutory tax/SS) ──
    const leaveDeduction = round2(money(item.leaveDeduction));
    const priorSuspensionDeduction = round2(money(item.suspensionDeduction));
    let suspensionDeduction = priorSuspensionDeduction;
    if (
      snapshotVersion >= 3 &&
      monthly &&
      !isZeroBaseTerminated &&
      !onAttendancePath &&
      hasAnySuspensionRecord
    ) {
      const periodStart = `${period}-01`;
      const periodEnd = periodAccrualDate(period);
      const empHireStr = emp.hireDate ? String(emp.hireDate).slice(0, 10) : null;
      const empTermStr = emp.terminationDate
        ? String(emp.terminationDate).slice(0, 10)
        : null;
      const employmentStart =
        empHireStr && empHireStr > periodStart ? empHireStr : periodStart;
      const employmentEnd =
        empTermStr && empTermStr < periodEnd ? empTermStr : periodEnd;
      if (activeSuspensionSpans.length === 0 || employmentEnd < employmentStart) {
        suspensionDeduction = ZERO;
      } else {
        const leaveRows = await tx
          .select({
            fromDate: leaveRequests.fromDate,
            toDate: leaveRequests.toDate,
          })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.employeeId, employeeId),
              ne(leaveRequests.leaveType, LEAVE_ENCASHMENT_TYPE),
              eq(leaveRequests.paid, false),
              eq(leaveRequests.status, "approved"),
              sql`${leaveRequests.fromDate} <= ${periodEnd} AND ${leaveRequests.toDate} >= ${periodStart}`,
            ),
          );
        const unpaidLeaveSet = expandSpans(
          leaveRows.map((lr) => ({
            from: String(lr.fromDate).slice(0, 10),
            to: String(lr.toDate).slice(0, 10),
          })),
          employmentStart,
          employmentEnd,
        );
        let empSegments: Awaited<
          ReturnType<typeof projectIntraMonthWageSegmentsTx<typeof emp>>
        >["segmentsByEmployee"] extends Map<number, infer V>
          ? V
          : never = [];
        try {
          const projectedSegs = await projectIntraMonthWageSegmentsTx(
            tx,
            [emp],
            periodStart,
            periodEnd,
          );
          empSegments = projectedSegs.segmentsByEmployee.get(Number(emp.id)) ?? [];
        } catch (err) {
          rethrowIfTransactionFatal(err);
          if (!(err instanceof TRPCError)) throw err;
          logger.warn(
            { err: err.message, code: err.code, employeeId: Number(emp.id), periodStart, periodEnd },
            "payroll.recomputeDraftItem: تعذّر إسقاط شرائح الأجر الشهرية — متابعة بملف الموظف",
          );
          empSegments = [];
        }
        const hasMultiSegs = empSegments.length > 1;
        const empSchedule =
          emp.workSchedule && typeof emp.workSchedule === "object"
            ? (emp.workSchedule as WorkSchedule)
            : null;
        const netSuspDates = Array.from(
          expandSpans(activeSuspensionSpans, employmentStart, employmentEnd),
        ).filter((ymd) => {
          if (unpaidLeaveSet.has(ymd)) return false;
          const dayEmp = hasMultiSegs
            ? (resolveEmployeeWageOnDate(empSegments, ymd) ?? emp)
            : emp;
          const sched =
            dayEmp.workSchedule && typeof dayEmp.workSchedule === "object"
              ? (dayEmp.workSchedule as WorkSchedule)
              : empSchedule;
          return !sched || hoursForDay(sched, ymd).gt(0);
        });
        const netSuspDays = netSuspDates.length;
        const suspDailyRate = computeEmployeePenaltyDailyRate(emp, periodStart);
        const rawSuspDeduction =
          netSuspDays > 0
            ? hasMultiSegs
              ? round2(
                  netSuspDates.reduce((sum, ymd) => {
                    const dayEmp = resolveEmployeeWageOnDate(empSegments, ymd) ?? emp;
                    return sum.plus(computeEmployeePenaltyDailyRate(dayEmp, ymd));
                  }, ZERO),
                )
              : round2(suspDailyRate.times(netSuspDays))
            : ZERO;
        const remainingGrossAfterLeave = Decimal.max(
          0,
          round2(money(item.gross).minus(leaveDeduction)),
        );
        suspensionDeduction =
          netSuspDays > 0
            ? Decimal.min(remainingGrossAfterLeave, rawSuspDeduction)
            : ZERO;
      }
    }

    const priorNonPenaltyWageReduction = Decimal.max(
      0,
      round2(money(item.wageReduction).minus(previouslyAllocatedOnItem)),
    );
    const manualWageReduction =
      input.manualWageReduction != null
        ? Decimal.max(0, round2(money(input.manualWageReduction)))
        : Decimal.max(
            0,
            round2(
              priorNonPenaltyWageReduction
                .minus(leaveDeduction)
                .minus(priorSuspensionDeduction),
            ),
          );
    const level0WageReduction = Decimal.min(
      grossEarned,
      round2(
        leaveDeduction.plus(suspensionDeduction).plus(manualWageReduction),
      ),
    );

    // ── Level 1: Statutory deductions on post-Level-0 taxable/insurable wage ──
    const statutoryInputsUnchanged =
      Boolean(input.preserveStatutory) ||
      (effectiveGross.eq(priorEffectiveGross) &&
        level0WageReduction.eq(priorNonPenaltyWageReduction) &&
        run.legalPolicyHash != null &&
        run.legalPolicyHash === currentLegalEvidence.hash);
    const basicForLegal = monthly
      ? Decimal.max(0, round2(money(item.gross).minus(money(item.allowances))))
      : round2(money(item.gross));
    const earnedGrossForLegal = Decimal.max(
      0,
      round2(effectiveGross.minus(level0WageReduction)),
    );
    const earnedBasicForLegal = Decimal.max(
      0,
      round2(basicForLegal.minus(level0WageReduction)),
    );
    const eosDailyRate = round2(basicForLegal.div(30));
    const legal = isZeroBaseTerminated
      ? {
          socialSecurityEmployee: ZERO,
          socialSecurityEmployer: ZERO,
          incomeTax: ZERO,
          endOfServiceAccrual: ZERO,
        }
      : statutoryInputsUnchanged
        ? {
            socialSecurityEmployee: round2(money(item.socialSecurityEmployee)),
            socialSecurityEmployer: round2(money(item.socialSecurityEmployer)),
            incomeTax: round2(money(item.incomeTax)),
            endOfServiceAccrual: round2(money(item.endOfServiceAccrual)),
          }
        : effectiveGross.lte(0)
          ? {
              socialSecurityEmployee: ZERO,
              socialSecurityEmployer: ZERO,
              incomeTax: ZERO,
              endOfServiceAccrual: ZERO,
            }
          : computeLegalComponents(legalSettings, {
              basic: earnedBasicForLegal,
              gross: earnedGrossForLegal,
              dailyRate: eosDailyRate,
            });
    const statutoryDeduction = round2(
      legal.socialSecurityEmployee.plus(legal.incomeTax),
    );

    // ── Absorbable Wage ──
    const absorbableWage = Decimal.max(
      0,
      round2(
        grossEarned.minus(level0WageReduction).minus(statutoryDeduction),
      ),
    );
    let remainingWage = absorbableWage;

    // ── Level 2: SALARY_ADVANCE for `period` (100% of remaining) ──
    const salaryAdvanceDue = round2(
      activeAdvances
        .filter((adv) => adv.sourceType === "SALARY_ADVANCE")
        .reduce(
          (sum, adv) =>
            sum.plus(computeDueAdvanceAmountForPeriod(adv, period)),
          ZERO,
        ),
    );
    const level2Advance = round2(Decimal.min(salaryAdvanceDue, remainingWage));
    remainingWage = Decimal.max(0, round2(remainingWage.minus(level2Advance)));

    // ── Level 3: INSTALLMENT_LOAN (skipping deferredForPeriod === period, absorbing dust on final installment) ──
    const installmentLoanDue = round2(
      activeAdvances
        .filter((adv) => adv.sourceType === "INSTALLMENT_LOAN")
        .reduce(
          (sum, adv) =>
            sum.plus(computeDueAdvanceAmountForPeriod(adv, period)),
          ZERO,
        ),
    );
    const level3Loan = round2(Decimal.min(installmentLoanDue, remainingWage));
    remainingWage = Decimal.max(0, round2(remainingWage.minus(level3Loan)));

    // ── Level 4: Approved Administrative Penalties ──
    const rawPenaltyTotal = round2(
      penaltySources.reduce((sum, src) => sum.plus(src.remaining), ZERO),
    );
    const penaltyCap = resolvePenaltyDeductionCap({
      remainingWage,
      absorbableWage,
      rawPenalty: rawPenaltyTotal,
      enforceTenPercentPenaltyCap,
    });
    const penaltyPlan = allocatePenaltyCap(penaltySources, penaltyCap);
    const level4Penalty = round2(
      penaltyPlan.reduce((sum, entry) => sum.plus(entry.amount), ZERO),
    );
    remainingWage = Decimal.max(0, round2(remainingWage.minus(level4Penalty)));

    // ── Level 5: OTHER_DEDUCTION FIFO (id ASC, skipping LEGACY_UNCLASSIFIED) ──
    const otherDeductionDue = round2(
      activeAdvances
        .filter((adv) => adv.sourceType === "OTHER_DEDUCTION")
        .reduce(
          (sum, adv) =>
            sum.plus(computeDueAdvanceAmountForPeriod(adv, period)),
          ZERO,
        ),
    );
    const level5Other = round2(Decimal.min(otherDeductionDue, remainingWage));
    remainingWage = Decimal.max(0, round2(remainingWage.minus(level5Other)));

    const totalAdvanceDeduction = round2(
      level2Advance.plus(level3Loan).plus(level5Other),
    );
    const storedWageReduction = round2(
      level0WageReduction.plus(level4Penalty),
    );
    const totalDeductions = round2(
      storedWageReduction
        .plus(statutoryDeduction)
        .plus(totalAdvanceDeduction),
    );
    const net = Decimal.max(
      0,
      computeNet(effectiveGross, overtime, commission, totalDeductions),
    );

    await tx
      .delete(payrollPenaltyAllocations)
      .where(
        and(
          eq(payrollPenaltyAllocations.runId, runId),
          eq(payrollPenaltyAllocations.itemId, itemId),
        ),
      );

    await tx
      .update(payrollItems)
      .set({
        ...(snapshotVersion >= 3
          ? {
              spotBonus: toDbMoney(spotBonus),
              leaveEncashment: toDbMoney(leaveEncashment),
              suspensionDeduction: toDbMoney(suspensionDeduction),
            }
          : {}),
        penaltySnapshotComplete: true,
        wageReduction: toDbMoney(storedWageReduction),
        advanceDeduction: toDbMoney(totalAdvanceDeduction),
        socialSecurityEmployee: toDbMoney(legal.socialSecurityEmployee),
        socialSecurityEmployer: toDbMoney(legal.socialSecurityEmployer),
        incomeTax: toDbMoney(legal.incomeTax),
        endOfServiceAccrual: toDbMoney(legal.endOfServiceAccrual),
        deductions: toDbMoney(totalDeductions),
        net: toDbMoney(net),
      })
      .where(eq(payrollItems.id, itemId));

    if (penaltyPlan.length > 0) {
      await savePenaltyAllocationsTx(tx, runId, itemId, penaltyPlan);
    }

    touchedRunIds.add(runId);
    summaries.push({
      runId,
      itemId,
      period,
      advanceDeduction: toDbMoney(totalAdvanceDeduction),
      penaltyDeduction: toDbMoney(level4Penalty),
      wageReduction: toDbMoney(storedWageReduction),
      statutoryDeduction: toDbMoney(statutoryDeduction),
      deductions: toDbMoney(totalDeductions),
      net: toDbMoney(net),
    });
  }

  for (const rId of Array.from(touchedRunIds).sort((a, b) => a - b)) {
    await recomputeRunTotals(tx, rId, { lockForUpdate: true });
  }

  return {
    updated: summaries.length > 0,
    items: summaries,
  };
}
