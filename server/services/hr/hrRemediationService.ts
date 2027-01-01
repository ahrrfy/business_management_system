import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { fullEmployeeName } from "@shared/hr";
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte } from "drizzle-orm";
import {
  branches,
  employeeLoanRequests,
  employeeTerminations,
  employees,
  payrollAccountingEvents,
  payrollItems,
  payrollObligations,
  payrollRuns,
  receipts,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { canCrossBranches } from "../../lib/branchAuthority";
import { extractInsertId } from "../../lib/insertId";
import { resolveApprovalActor } from "../approval/ownerGate";
import { logAuditTx, noteIdempotentAuditReplay } from "../auditService";
import {
  listPendingAdvanceReceiptsForPeriodTx,
  listUnmaterializedLoanRequestsForPeriodTx,
  resolveExpiredLoanRequest,
  type ResolveExpiredLoanInput,
} from "../advances";
import { baghdadToday } from "../businessDay";
import {
  lockCashSourceForUpdate,
  lockMaterializedCashReceiptSourceForWrite,
  type LockedCashSource,
} from "../cash/cashAvailability";
import { lockBranchMonthCloseGate } from "../reports/monthCloseGate";
import type { PrelockedVoucherContext } from "../voucher/create";
import { companyBranchScope } from "../companyBranchScope";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { money, round2, toDbMoney } from "../money";
import { assertPeriod, periodAccrualDate } from "../payroll/helpers";
import {
  preserveTerminationMonthCommissionItemTx,
  resolveCashReturnLockSpecTx,
  reversePayrollItemTx,
  type CashSourceLockSpec,
  type PaidPayrollItemReversalMode,
  type ReversePayrollItemResult,
} from "../payroll/itemRemediation";
import {
  acquireTerminationLocksTx,
  completeTerminationTx,
  isTerminationPayrollConflict,
  reconcileTerminationWage,
  type PromotionActor,
} from "../promotionService";
import {
  assertTerminationPaymentMethod,
  normalizeTerminationBreakdown,
  type ExcessDebtHandling,
} from "../terminationSettlementService";
import { openShiftIdTx } from "../shiftService";
import { type Actor, type MaybeScopedActor, withTx } from "../tx";

const RETROACTIVE_TERM_OP = "hr.term.retroactive";
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9._:-]+$/;

export interface HrRemediationDryRunAuditResult {
  period: string;
  currentBaghdadPeriod: string;
  generatedAt: string;
  summary: {
    undisbursedLoanCount: number;
    undisbursedLoanAmount: string;
    pendingAdvanceReceiptCount: number;
    pendingAdvanceReceiptAmount: string;
    pendingTerminationCount: number;
    zeroAttendanceExemptCount: number;
    zeroAttendanceExemptPayrollAmount: string;
    postTerminationPayrollCount: number;
    postTerminationPayrollAmount: string;
    totalIssues: number;
  };
  undisbursedAdvances: Array<{
    requestId: number;
    employeeId: number;
    employeeName: string;
    branchId: number;
    branchName: string | null;
    amount: string;
    payrollPeriod: string;
    status: "PENDING" | "APPROVED";
    isExpired: boolean;
    receiptId: number | null;
    reason: string | null;
    createdAt: Date;
    recommendedActions: Array<
      | "CANCEL"
      | "REISSUE_CURRENT_PERIOD"
      | "DISBURSE_LATE"
      | "RECOVER_HANDED_CASH"
    >;
  }>;
  pendingAdvanceReceipts: Array<{
    receiptId: number;
    voucherNumber: string | null;
    referenceNumber: string | null;
    employeeId: number | null;
    employeeName: string | null;
    branchId: number;
    amount: string;
    createdAt: Date;
  }>;
  pendingTerminations: Array<{
    terminationId: number;
    employeeId: number;
    employeeName: string;
    branchId: number | null;
    branchName: string | null;
    employmentStatus: string;
    employeeTerminationDate: string | null;
    hasCompletedTermination: boolean;
    terminationType: string;
    lastDay: string;
    settlement: string;
    conflictingRuns: Array<{
      runId: number;
      itemId: number;
      period: string;
      status: "approved" | "paid";
      gross?: string;
      net: string;
      activePaymentEventId?: number | null;
      paymentMethod?: string | null;
      cashBucket?: string | null;
    }>;
  }>;
  zeroAttendanceExemptItems: Array<{
    employeeId: number;
    employeeName: string;
    branchId: number | null;
    branchName: string | null;
    runId: number | null;
    runStatus: "draft" | "approved" | "paid" | null;
    itemId: number | null;
    gross: string;
    overtime: string;
    net: string;
    scheduledHours: string;
    absentDays: number;
    alreadyReversed: boolean;
    activePaymentEventId: number | null;
    paymentMethod: string | null;
    cashBucket: string | null;
  }>;
  postTerminationPayrollItems: Array<{
    runId: number;
    runStatus: "approved" | "paid";
    period: string;
    itemId: number;
    employeeId: number;
    employeeName: string;
    branchId: number | null;
    branchName: string | null;
    employmentStatus: string;
    effectiveTerminationDay: string | null;
    terminationId: number | null;
    terminationStatus: "pending" | "completed" | null;
    gross: string;
    overtime: string;
    commission: string;
    deductions: string;
    net: string;
    alreadyReversed: boolean;
    activePaymentEventId: number | null;
    paymentMethod: string | null;
    cashBucket: string | null;
  }>;
  glImpactPreview: {
    undisbursedAdvancesDisburseNote: string;
    undisbursedAdvancesRecoveryNote: string;
    postTerminationCashReturnPreview: {
      totalCashIn: string;
      totalSalariesCredit: string;
    };
    postTerminationReceivablePreview: {
      totalAdvancesDebit: string;
      totalSalariesCredit: string;
    };
  };
}

export interface RemediateRetroactiveTerminationInput {
  employeeId: number;
  existingTerminationId?: number;
  terminationInput?: {
    terminationType: string;
    lastDay: string;
    reason?: string;
    earnedGrossWages?: string;
    wageReductions?: string;
    advanceRecovery?: string;
    penaltyRecovery?: string;
    commissionClawbackRecovery?: string;
    incomeTax?: string;
    employeeSocialSecurity?: string;
    employerSocialSecurity?: string;
    leaveCompensation?: string;
    noticeCompensation?: string;
    eosBenefit?: string;
    otherSettlement?: string;
    otherSettlementLabel?: string;
    settlementEvidenceNote: string;
    zeroAmountsAttested: boolean;
    wageDivergenceReason?: string;
    paymentMethod?: "CASH" | "CARD" | "TRANSFER" | "WALLET";
    cashBucket?: "TREASURY" | "DRAWER" | null;
    shiftId?: number | null;
    paymentReference?: string;
    cardLastFour?: string | null;
    excessDebtHandling?: ExcessDebtHandling | null;
    excessDebtWaiverReason?: string | null;
  };
  payrollReversalMode: PaidPayrollItemReversalMode;
  reason: string;
  returnedAt?: string;
  cashBucket?: "TREASURY" | "DRAWER";
  shiftId?: number | null;
  referenceNumber?: string | null;
  clientRequestId: string;
}

export interface RemediateRetroactiveTerminationResult {
  employeeId: number;
  terminationId: number;
  lastDay: string;
  reversedItems: ReversePayrollItemResult[];
  settlementVoucher: { receiptId: number; voucherNumber: string } | null;
  userDisabled: boolean;
  deviceLinksReleased: number;
  replayed: boolean;
}

function toYmd(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const s = String(value).slice(0, 10);
  return YMD_RE.test(s) ? s : null;
}

function isValidCalendarYmd(ymd: string): boolean {
  if (!YMD_RE.test(ymd)) return false;
  const parsed = Date.parse(`${ymd}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed) &&
    new Date(parsed).toISOString().slice(0, 10) === ymd
  );
}

function resolveAuditBranchScope(
  actor: MaybeScopedActor,
  requestedBranchId?: number | null,
): number | null {
  if (canCrossBranches(actor)) {
    return requestedBranchId != null ? Number(requestedBranchId) : null;
  }
  if (actor.branchId == null || Number(actor.branchId) <= 0) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر إجراء التدقيق التصحيحي",
        why: "المستخدم الحالي غير مرتبط بفرع مصرح له",
        doThis: "راجع مسؤول النظام لتحديد فرع للحساب",
      }),
    });
  }
  if (
    requestedBranchId != null &&
    Number(requestedBranchId) !== Number(actor.branchId)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تم رفض الوصول إلى فرع خارج الصلاحية",
        why: "حسابك مقيّد بالفرع المسند إليه فقط",
        doThis: "اختر فرعك أو أزل مرشح الفرع",
      }),
    });
  }
  return Number(actor.branchId);
}

function doesCompletedTerminationCoverPending(
  empStatus: string | null | undefined,
  empTerminationDate: string | null | undefined,
  pendingLastDay: string,
  completedLastDays: string[],
): boolean {
  if (completedLastDays.length === 0) return false;
  const cleanPending = pendingLastDay.slice(0, 10);
  if (completedLastDays.some((d) => d.slice(0, 10) >= cleanPending)) {
    return true;
  }
  if (empStatus === "terminated") {
    const cleanEmpTerm = empTerminationDate
      ? empTerminationDate.slice(0, 10)
      : null;
    if (!cleanEmpTerm) return true;
    return completedLastDays.some((d) => d.slice(0, 10) >= cleanEmpTerm);
  }
  return false;
}

function isConflictingPayrollRow(
  rowPeriod: string,
  lastDay: string,
  row: {
    gross: unknown;
    overtime: unknown;
    commission: unknown;
    net: unknown;
  },
  termination?: {
    earnedGrossWages?: unknown;
    wageReductions?: unknown;
  } | null,
): boolean {
  return isTerminationPayrollConflict({
    rowPeriod,
    lastDay,
    row,
    termination,
  });
}

export async function dryRunAudit(
  actor: MaybeScopedActor,
  input: {
    period: string;
    branchId?: number | null;
    employeeId?: number | null;
  },
): Promise<HrRemediationDryRunAuditResult> {
  const period = assertPeriod(input.period);
  const scopedBranchId = resolveAuditBranchScope(actor, input.branchId);
  const employeeFilter = input.employeeId ? Number(input.employeeId) : null;
  const currentBaghdadPeriod = baghdadToday().slice(0, 7);
  const monthStart = `${period}-01`;
  const periodEndYmd = periodAccrualDate(period);

  return withTx(async (tx) => {
    const branchRows = await tx
      .select({ id: branches.id, name: branches.name })
      .from(branches);
    const branchNameMap = new Map(
      branchRows.map((b) => [Number(b.id), b.name]),
    );

    // 1. Undisbursed / expired loan requests & pending advance receipts (read-only)
    const periodLoans = await listUnmaterializedLoanRequestsForPeriodTx(
      tx,
      period,
      {
        branchId: scopedBranchId,
        employeeIds: employeeFilter ? [employeeFilter] : undefined,
      },
    );
    const loanById = new Map<
      number,
      HrRemediationDryRunAuditResult["undisbursedAdvances"][number]
    >();
    for (const loan of periodLoans) {
      const isExpired = loan.payrollPeriod < currentBaghdadPeriod;
      loanById.set(loan.requestId, {
        requestId: loan.requestId,
        employeeId: loan.employeeId,
        employeeName: loan.employeeName,
        branchId: loan.branchId,
        branchName: branchNameMap.get(loan.branchId) ?? null,
        amount: toDbMoney(loan.amount),
        payrollPeriod: loan.payrollPeriod,
        status: loan.status,
        isExpired,
        receiptId: loan.receiptId,
        reason: loan.reason,
        createdAt:
          loan.createdAt instanceof Date
            ? loan.createdAt
            : new Date(loan.createdAt),
        recommendedActions: isExpired
          ? [
              "CANCEL",
              "REISSUE_CURRENT_PERIOD",
              "DISBURSE_LATE",
              "RECOVER_HANDED_CASH",
            ]
          : ["CANCEL"],
      });
    }

    if (period === currentBaghdadPeriod) {
      const expiredConds = [
        inArray(employeeLoanRequests.status, ["PENDING", "APPROVED"]),
        lt(employeeLoanRequests.payrollPeriod, currentBaghdadPeriod),
        scopedBranchId != null
          ? eq(employeeLoanRequests.branchId, scopedBranchId)
          : undefined,
        employeeFilter != null
          ? eq(employeeLoanRequests.employeeId, employeeFilter)
          : undefined,
      ].filter(Boolean);
      const expiredRows = await tx
        .select({
          requestId: employeeLoanRequests.id,
          employeeId: employeeLoanRequests.employeeId,
          branchId: employeeLoanRequests.branchId,
          amount: employeeLoanRequests.amount,
          payrollPeriod: employeeLoanRequests.payrollPeriod,
          status: employeeLoanRequests.status,
          receiptId: employeeLoanRequests.receiptId,
          reason: employeeLoanRequests.reason,
          createdAt: employeeLoanRequests.createdAt,
          firstName: employees.firstName,
          fatherName: employees.fatherName,
          grandfatherName: employees.grandfatherName,
          lastName: employees.lastName,
        })
        .from(employeeLoanRequests)
        .innerJoin(
          employees,
          eq(employeeLoanRequests.employeeId, employees.id),
        )
        .where(and(...expiredConds))
        .orderBy(asc(employeeLoanRequests.id));
      for (const row of expiredRows) {
        const reqId = Number(row.requestId);
        if (loanById.has(reqId)) continue;
        loanById.set(reqId, {
          requestId: reqId,
          employeeId: Number(row.employeeId),
          employeeName: fullEmployeeName(row),
          branchId: Number(row.branchId),
          branchName: branchNameMap.get(Number(row.branchId)) ?? null,
          amount: toDbMoney(row.amount),
          payrollPeriod: String(row.payrollPeriod),
          status: row.status === "APPROVED" ? "APPROVED" : "PENDING",
          isExpired: true,
          receiptId: row.receiptId == null ? null : Number(row.receiptId),
          reason: row.reason ?? null,
          createdAt: row.createdAt,
          recommendedActions: [
            "CANCEL",
            "REISSUE_CURRENT_PERIOD",
            "DISBURSE_LATE",
            "RECOVER_HANDED_CASH",
          ],
        });
      }
    }
    const undisbursedAdvances = Array.from(loanById.values()).sort(
      (a, b) => a.requestId - b.requestId,
    );

    const linkedReceiptIds = new Set(
      undisbursedAdvances
        .map((a) => a.receiptId)
        .filter((rid): rid is number => rid != null),
    );
    const pendingReceiptsRaw = await listPendingAdvanceReceiptsForPeriodTx(
      tx,
      period,
      {
        branchId: scopedBranchId,
        employeeIds: employeeFilter ? [employeeFilter] : undefined,
      },
    );
    const pendingAdvanceReceipts = pendingReceiptsRaw
      .filter((r) => !linkedReceiptIds.has(r.receiptId))
      .map((r) => ({
        receiptId: r.receiptId,
        voucherNumber: r.voucherNumber,
        referenceNumber: r.referenceNumber,
        employeeId: r.employeeId,
        employeeName: r.employeeName,
        branchId: r.branchId,
        amount: toDbMoney(r.amount),
        createdAt:
          r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt),
      }));

    // 2. Pending terminations due on or before periodEndYmd
    const pendingTermConds = [
      eq(employeeTerminations.status, "pending"),
      lte(employeeTerminations.lastDay, periodEndYmd),
      scopedBranchId != null
        ? eq(employees.branchId, scopedBranchId)
        : undefined,
      employeeFilter != null
        ? eq(employeeTerminations.employeeId, employeeFilter)
        : undefined,
    ].filter(Boolean);
    const pendingTermRows = await tx
      .select({
        terminationId: employeeTerminations.id,
        employeeId: employeeTerminations.employeeId,
        terminationType: employeeTerminations.terminationType,
        lastDay: employeeTerminations.lastDay,
        settlement: employeeTerminations.settlement,
        earnedGrossWages: employeeTerminations.earnedGrossWages,
        wageReductions: employeeTerminations.wageReductions,
        branchId: employees.branchId,
        employmentStatus: employees.employmentStatus,
        employeeTerminationDate: employees.terminationDate,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
      })
      .from(employeeTerminations)
      .innerJoin(
        employees,
        eq(employeeTerminations.employeeId, employees.id),
      )
      .where(and(...pendingTermConds))
      .orderBy(asc(employeeTerminations.lastDay), asc(employeeTerminations.id));

    const pendingTermEmpIds = Array.from(
      new Set(pendingTermRows.map((r) => Number(r.employeeId))),
    );
    const completedTermsForPendingEmps =
      pendingTermEmpIds.length > 0
        ? await tx
            .select({
              employeeId: employeeTerminations.employeeId,
              lastDay: employeeTerminations.lastDay,
            })
            .from(employeeTerminations)
            .where(
              and(
                inArray(employeeTerminations.employeeId, pendingTermEmpIds),
                eq(employeeTerminations.status, "completed"),
                isNull(employeeTerminations.recognitionReversedAt),
              ),
            )
        : [];
    const completedLastDaysByEmp = new Map<number, string[]>();
    for (const r of completedTermsForPendingEmps) {
      const eId = Number(r.employeeId);
      const list = completedLastDaysByEmp.get(eId) ?? [];
      list.push(String(r.lastDay).slice(0, 10));
      completedLastDaysByEmp.set(eId, list);
    }
    const overlapRows =
      pendingTermEmpIds.length > 0
        ? await tx
            .select({
              runId: payrollRuns.id,
              itemId: payrollItems.id,
              employeeId: payrollItems.employeeId,
              period: payrollRuns.period,
              status: payrollRuns.status,
              revisionNo: payrollRuns.revisionNo,
              gross: payrollItems.gross,
              overtime: payrollItems.overtime,
              commission: payrollItems.commission,
              net: payrollItems.net,
            })
            .from(payrollItems)
            .innerJoin(payrollRuns, eq(payrollRuns.id, payrollItems.runId))
            .where(
              and(
                inArray(payrollItems.employeeId, pendingTermEmpIds),
                eq(payrollItems.revisionNo, payrollRuns.revisionNo),
                inArray(payrollRuns.status, ["approved", "paid"]),
              ),
            )
            .orderBy(asc(payrollRuns.period), asc(payrollRuns.id))
        : [];
    const overlapRunIds = Array.from(
      new Set(overlapRows.map((r) => Number(r.runId))),
    );
    const overlapEvents =
      overlapRunIds.length > 0
        ? await tx
            .select({
              id: payrollAccountingEvents.id,
              runId: payrollAccountingEvents.runId,
              revisionNo: payrollAccountingEvents.revisionNo,
              eventKind: payrollAccountingEvents.eventKind,
              obligationId: payrollAccountingEvents.obligationId,
              reversalOfId: payrollAccountingEvents.reversalOfId,
              sourceKey: payrollAccountingEvents.sourceKey,
              paymentMethod: receipts.paymentMethod,
              cashBucket: receipts.cashBucket,
            })
            .from(payrollAccountingEvents)
            .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
            .where(inArray(payrollAccountingEvents.runId, overlapRunIds))
        : [];
    const overlapReversedKeys = new Set(
      overlapEvents
        .filter((e) => e.eventKind === "ACCRUAL_REVERSAL")
        .map((e) => e.sourceKey),
    );
    const overlapReturnedPaymentIds = new Set(
      overlapEvents
        .filter((e) => e.eventKind === "SALARY_PAYMENT_RETURN")
        .map((e) => Number(e.reversalOfId)),
    );
    const overlapItemIds = Array.from(
      new Set(overlapRows.map((r) => Number(r.itemId))),
    );
    const overlapSalaryObs =
      overlapItemIds.length > 0
        ? await tx
            .select({
              id: payrollObligations.id,
              itemId: payrollObligations.itemId,
              revisionNo: payrollObligations.revisionNo,
            })
            .from(payrollObligations)
            .where(
              and(
                inArray(payrollObligations.itemId, overlapItemIds),
                eq(payrollObligations.kind, "SALARY_NET"),
              ),
            )
        : [];
    const overlapObByItemRev = new Map(
      overlapSalaryObs.map((o) => [
        `${Number(o.itemId)}:${Number(o.revisionNo)}`,
        Number(o.id),
      ]),
    );
    const overlapActivePaymentByOb = new Map<
      number,
      { eventId: number; paymentMethod: string | null; cashBucket: string | null }
    >();
    for (const ev of overlapEvents) {
      if (
        ev.eventKind === "SALARY_PAYMENT" &&
        ev.obligationId != null &&
        !overlapReturnedPaymentIds.has(Number(ev.id))
      ) {
        overlapActivePaymentByOb.set(Number(ev.obligationId), {
          eventId: Number(ev.id),
          paymentMethod: ev.paymentMethod ?? null,
          cashBucket: ev.cashBucket ?? null,
        });
      }
    }

    const pendingTerminations: HrRemediationDryRunAuditResult["pendingTerminations"] =
      pendingTermRows.map((t) => {
        const lastDayYmd = String(t.lastDay).slice(0, 10);
        const lastPeriod = lastDayYmd.slice(0, 7);
        const empId = Number(t.employeeId);
        const conflictingRuns = overlapRows
          .filter((r) => {
            if (Number(r.employeeId) !== empId) return false;
            if (String(r.period) < lastPeriod) return false;
            if (
              overlapReversedKeys.has(
                `PAYROLL:ACCRUAL-REV:${Number(r.runId)}:${Number(r.revisionNo)}:${Number(r.itemId)}`,
              )
            ) {
              return false;
            }
            return isConflictingPayrollRow(String(r.period), lastDayYmd, r, {
              earnedGrossWages: t.earnedGrossWages,
              wageReductions: t.wageReductions,
            });
          })
          .map((r) => {
            const obId = overlapObByItemRev.get(
              `${Number(r.itemId)}:${Number(r.revisionNo)}`,
            );
            const activePay =
              obId != null ? (overlapActivePaymentByOb.get(obId) ?? null) : null;
            return {
              runId: Number(r.runId),
              itemId: Number(r.itemId),
              period: String(r.period),
              status: (r.status === "paid" ? "paid" : "approved") as
                | "approved"
                | "paid",
              gross: toDbMoney(r.gross),
              net: toDbMoney(r.net),
              activePaymentEventId: activePay?.eventId ?? null,
              paymentMethod: activePay?.paymentMethod ?? null,
              cashBucket: activePay?.cashBucket ?? null,
            };
          });
        const branchId = t.branchId != null ? Number(t.branchId) : null;
        return {
          terminationId: Number(t.terminationId),
          employeeId: empId,
          employeeName: fullEmployeeName(t),
          branchId,
          branchName:
            branchId != null ? (branchNameMap.get(branchId) ?? null) : null,
          employmentStatus: String(t.employmentStatus ?? "active"),
          employeeTerminationDate: toYmd(t.employeeTerminationDate),
          hasCompletedTermination: doesCompletedTerminationCoverPending(
            t.employmentStatus,
            toYmd(t.employeeTerminationDate),
            lastDayYmd,
            completedLastDaysByEmp.get(empId) ?? [],
          ),
          terminationType: t.terminationType,
          lastDay: lastDayYmd,
          settlement: toDbMoney(t.settlement),
          conflictingRuns,
        };
      });

    // 3 & 4. Inspect payrollRun in `period` for zero-attendance exempt items & post-termination items
    const [periodRun] = await tx
      .select()
      .from(payrollRuns)
      .where(
        and(
          eq(payrollRuns.period, period),
          inArray(payrollRuns.status, ["draft", "approved", "paid"]),
        ),
      )
      .limit(1);

    const zeroAttendanceExemptItems: HrRemediationDryRunAuditResult["zeroAttendanceExemptItems"] =
      [];
    const postTerminationPayrollItems: HrRemediationDryRunAuditResult["postTerminationPayrollItems"] =
      [];

    if (periodRun) {
      const runItemConds = [
        eq(payrollItems.runId, Number(periodRun.id)),
        eq(payrollItems.revisionNo, Number(periodRun.revisionNo)),
        scopedBranchId != null
          ? eq(employees.branchId, scopedBranchId)
          : undefined,
        employeeFilter != null
          ? eq(payrollItems.employeeId, employeeFilter)
          : undefined,
      ].filter(Boolean);

      const runItems = await tx
        .select({
          itemId: payrollItems.id,
          employeeId: payrollItems.employeeId,
          itemBranchId: payrollItems.branchIdSnapshot,
          gross: payrollItems.gross,
          overtime: payrollItems.overtime,
          commission: payrollItems.commission,
          deductions: payrollItems.deductions,
          net: payrollItems.net,
          empBranchId: employees.branchId,
          payType: employees.payType,
          salary: employees.salary,
          firstName: employees.firstName,
          fatherName: employees.fatherName,
          grandfatherName: employees.grandfatherName,
          lastName: employees.lastName,
          hireDate: employees.hireDate,
          terminationDate: employees.terminationDate,
          employmentStatus: employees.employmentStatus,
          workSchedule: employees.workSchedule,
          dayRates: employees.dayRates,
          attendanceExempt: employees.attendanceExempt,
        })
        .from(payrollItems)
        .innerJoin(employees, eq(payrollItems.employeeId, employees.id))
        .where(and(...runItemConds))
        .orderBy(asc(payrollItems.id));

      const runEvents = await tx
        .select({
          id: payrollAccountingEvents.id,
          eventKind: payrollAccountingEvents.eventKind,
          obligationId: payrollAccountingEvents.obligationId,
          reversalOfId: payrollAccountingEvents.reversalOfId,
          sourceKey: payrollAccountingEvents.sourceKey,
          receiptId: payrollAccountingEvents.receiptId,
          paymentMethod: receipts.paymentMethod,
          cashBucket: receipts.cashBucket,
        })
        .from(payrollAccountingEvents)
        .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
        .where(
          and(
            eq(payrollAccountingEvents.runId, Number(periodRun.id)),
            eq(payrollAccountingEvents.revisionNo, Number(periodRun.revisionNo)),
          ),
        );

      const salaryObligations = await tx
        .select({
          id: payrollObligations.id,
          itemId: payrollObligations.itemId,
        })
        .from(payrollObligations)
        .where(
          and(
            eq(payrollObligations.runId, Number(periodRun.id)),
            eq(payrollObligations.revisionNo, Number(periodRun.revisionNo)),
            eq(payrollObligations.kind, "SALARY_NET"),
          ),
        );
      const salaryObByItem = new Map(
        salaryObligations.map((o) => [Number(o.itemId), Number(o.id)]),
      );
      const returnedPaymentEventIds = new Set(
        runEvents
          .filter((e) => e.eventKind === "SALARY_PAYMENT_RETURN")
          .map((e) => Number(e.reversalOfId)),
      );
      const reversedItemSourceKeys = new Set(
        runEvents
          .filter((e) => e.eventKind === "ACCRUAL_REVERSAL")
          .map((e) => e.sourceKey),
      );
      const activePaymentByObligation = new Map<
        number,
        {
          eventId: number;
          paymentMethod: string | null;
          cashBucket: string | null;
        }
      >();
      for (const ev of runEvents) {
        if (
          ev.eventKind === "SALARY_PAYMENT" &&
          ev.obligationId != null &&
          !returnedPaymentEventIds.has(Number(ev.id))
        ) {
          activePaymentByObligation.set(Number(ev.obligationId), {
            eventId: Number(ev.id),
            paymentMethod: ev.paymentMethod ?? null,
            cashBucket: ev.cashBucket ?? null,
          });
        }
      }

      // 3. Biometric-exempt fixed-salary employees (attendanceExempt = true) are NEVER
      // flagged as absent in HR remediation (product decision A2); keep empty array for API compatibility.

      // 4. Post-termination approved/paid items
      if (periodRun.status === "approved" || periodRun.status === "paid") {
        const runEmpIds = Array.from(
          new Set(runItems.map((r) => Number(r.employeeId))),
        );
        const empTermRows =
          runEmpIds.length > 0
            ? await tx
                .select({
                  id: employeeTerminations.id,
                  employeeId: employeeTerminations.employeeId,
                  status: employeeTerminations.status,
                  lastDay: employeeTerminations.lastDay,
                })
                .from(employeeTerminations)
                .where(
                  and(
                    inArray(employeeTerminations.employeeId, runEmpIds),
                    inArray(employeeTerminations.status, [
                      "pending",
                      "completed",
                    ]),
                  ),
                )
                .orderBy(desc(employeeTerminations.id))
            : [];
        const termByEmployee = new Map<
          number,
          { id: number; status: "pending" | "completed"; lastDay: string }
        >();
        for (const tr of empTermRows) {
          const eid = Number(tr.employeeId);
          if (!termByEmployee.has(eid)) {
            termByEmployee.set(eid, {
              id: Number(tr.id),
              status: tr.status === "completed" ? "completed" : "pending",
              lastDay: String(tr.lastDay).slice(0, 10),
            });
          }
        }

        for (const item of runItems) {
          const hasPositivePay =
            money(item.gross).gt(0) ||
            money(item.overtime).gt(0) ||
            money(item.commission).gt(0) ||
            money(item.net).gt(0);
          if (!hasPositivePay) continue;

          const empId = Number(item.employeeId);
          const empTermDate = toYmd(item.terminationDate);
          const termRow = termByEmployee.get(empId) ?? null;
          const postByEmpDate =
            empTermDate != null && empTermDate < monthStart;
          const postByStatusNoDate =
            item.employmentStatus === "terminated" && !empTermDate;
          const postByTermRow =
            termRow != null && termRow.lastDay < monthStart;

          if (!postByEmpDate && !postByStatusNoDate && !postByTermRow) {
            continue;
          }

          const itemId = Number(item.itemId);
          const alreadyReversed = reversedItemSourceKeys.has(
            `PAYROLL:ACCRUAL-REV:${Number(periodRun.id)}:${Number(periodRun.revisionNo)}:${itemId}`,
          );
          const obId = salaryObByItem.get(itemId);
          const activePay =
            obId != null
              ? (activePaymentByObligation.get(obId) ?? null)
              : null;
          const branchId =
            item.itemBranchId != null
              ? Number(item.itemBranchId)
              : item.empBranchId != null
                ? Number(item.empBranchId)
                : null;

          postTerminationPayrollItems.push({
            runId: Number(periodRun.id),
            runStatus: periodRun.status === "paid" ? "paid" : "approved",
            period,
            itemId,
            employeeId: empId,
            employeeName: fullEmployeeName(item),
            branchId,
            branchName:
              branchId != null ? (branchNameMap.get(branchId) ?? null) : null,
            employmentStatus: String(item.employmentStatus ?? "active"),
            effectiveTerminationDay:
              empTermDate ?? termRow?.lastDay ?? null,
            terminationId: termRow?.id ?? null,
            terminationStatus: termRow?.status ?? null,
            gross: toDbMoney(item.gross),
            overtime: toDbMoney(item.overtime),
            commission: toDbMoney(item.commission),
            deductions: toDbMoney(item.deductions),
            net: toDbMoney(item.net),
            alreadyReversed,
            activePaymentEventId: activePay?.eventId ?? null,
            paymentMethod: activePay?.paymentMethod ?? null,
            cashBucket: activePay?.cashBucket ?? null,
          });
        }
      }
    }

    const undisbursedLoanAmount = toDbMoney(
      undisbursedAdvances.reduce((s, r) => s.plus(money(r.amount)), money(0)),
    );
    const pendingAdvanceReceiptAmount = toDbMoney(
      pendingAdvanceReceipts.reduce(
        (s, r) => s.plus(money(r.amount)),
        money(0),
      ),
    );
    const activeZeroExempt = zeroAttendanceExemptItems.filter(
      (i) => !i.alreadyReversed,
    );
    const zeroAttendanceExemptPayrollAmount = toDbMoney(
      activeZeroExempt.reduce((s, r) => s.plus(money(r.net)), money(0)),
    );
    const activePostTerm = postTerminationPayrollItems.filter(
      (i) => !i.alreadyReversed,
    );
    const postTerminationPayrollAmount = toDbMoney(
      activePostTerm.reduce((s, r) => s.plus(money(r.net)), money(0)),
    );

    const postTermCashIn = toDbMoney(
      activePostTerm
        .filter((i) => i.activePaymentEventId != null)
        .reduce((s, r) => s.plus(money(r.net)), money(0)),
    );
    const postTermEarnedCredit = toDbMoney(
      activePostTerm.reduce(
        (s, r) =>
          s.plus(
            round2(
              money(r.gross).plus(money(r.overtime)).plus(money(r.commission)),
            ),
          ),
        money(0),
      ),
    );

    const totalIssues =
      undisbursedAdvances.length +
      pendingAdvanceReceipts.length +
      pendingTerminations.length +
      activeZeroExempt.length +
      activePostTerm.length;

    return {
      period,
      currentBaghdadPeriod,
      generatedAt: new Date().toISOString(),
      summary: {
        undisbursedLoanCount: undisbursedAdvances.length,
        undisbursedLoanAmount,
        pendingAdvanceReceiptCount: pendingAdvanceReceipts.length,
        pendingAdvanceReceiptAmount,
        pendingTerminationCount: pendingTerminations.length,
        zeroAttendanceExemptCount: activeZeroExempt.length,
        zeroAttendanceExemptPayrollAmount,
        postTerminationPayrollCount: activePostTerm.length,
        postTerminationPayrollAmount,
        totalIssues,
      },
      undisbursedAdvances,
      pendingAdvanceReceipts,
      pendingTerminations,
      zeroAttendanceExemptItems,
      postTerminationPayrollItems,
      glImpactPreview: {
        undisbursedAdvancesDisburseNote:
          undisbursedAdvances.length > 0
            ? `صرف السلف المنتهية (${undisbursedAdvances.length}) يقيد: من حـ/ سلف الموظفين إلى حـ/ الخزينة أو الدرج بمبلغ ${undisbursedLoanAmount} د.ع.`
            : "لا توجد سلف غير مصروفة تتطلب قيد صرف.",
        undisbursedAdvancesRecoveryNote:
          undisbursedAdvances.length > 0
            ? `إثبات التسليم النقدي المسبق يقيد تسوية عهدة/استرداد (${undisbursedLoanAmount} د.ع) ويُدرج استقطاعاً بالمسير المفتوح.`
            : "لا توجد سلف متأخرة لإثبات استردادها.",
        postTerminationCashReturnPreview: {
          totalCashIn: postTermCashIn,
          totalSalariesCredit: postTermEarnedCredit,
        },
        postTerminationReceivablePreview: {
          totalAdvancesDebit: postTerminationPayrollAmount,
          totalSalariesCredit: postTermEarnedCredit,
        },
      },
    };
  });
}

export async function resolveExpiredAdvance(
  actor: MaybeScopedActor,
  input: ResolveExpiredLoanInput,
) {
  return resolveExpiredLoanRequest(actor, input);
}

export async function remediateRetroactiveTerminationAndPayroll(
  actor: PromotionActor,
  input: RemediateRetroactiveTerminationInput,
): Promise<RemediateRetroactiveTerminationResult> {
  const reason = input.reason.trim();
  if (reason.length < 5 || reason.length > 255) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب المعالجة التصحيحية غير صالح",
        why: "يجب إدخال سبب واضح يتراوح طوله بين 5 و255 حرفاً",
        doThis: "أدخل سبباً توثيقياً واضحاً وأعد المحاولة",
      }),
    });
  }
  const clientRequestId = input.clientRequestId.trim();
  if (
    clientRequestId.length < 8 ||
    clientRequestId.length > 80 ||
    !CLIENT_REQUEST_ID_RE.test(clientRequestId)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرف طلب المعالجة التصحيحية غير صالح",
        why: "يجب أن يكون معرف الطلب بين 8 و80 حرفاً بأحرف وأرقام ورموز قياسية",
        doThis: "أعد إرسال الطلب بمعرف طلب صالح",
      }),
    });
  }
  const hasExisting = input.existingTerminationId != null;
  const hasCreate = input.terminationInput != null;
  if (hasExisting === hasCreate) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مدخلات إنهاء الخدمة غير متسقة",
        why: "يجب تحديد إما معرف إنهاء خدمة قائم أو بيانات إنشاء إنهاء خدمة جديد، وليس كليهما معاً",
        doThis: "أصلح المدخلات وأعد المحاولة",
      }),
    });
  }
  if (
    input.terminationInput &&
    (!isValidCalendarYmd(input.terminationInput.lastDay) ||
      input.terminationInput.lastDay > baghdadToday())
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ آخر يوم عمل غير صالح للمعالجة بأثر رجعي",
        why: "يجب أن يكون آخر يوم عمل تاريخاً تقويمياً صحيحاً بصيغة YYYY-MM-DD ولا يتجاوز تاريخ اليوم",
        doThis: "صحّح تاريخ آخر يوم عمل وأعد المحاولة",
      }),
    });
  }
  if (input.returnedAt != null) {
    const retYmd = input.returnedAt.trim();
    if (!isValidCalendarYmd(retYmd) || retYmd > baghdadToday()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تاريخ إعادة الراتب غير صالح",
          why: "يجب أن يكون تاريخ الإرجاع تاريخاً تقويمياً صحيحاً بصيغة YYYY-MM-DD ولا يتجاوز تاريخ اليوم",
          doThis: "صحّح تاريخ إعادة الراتب وأعد المحاولة",
        }),
      });
    }
  }

  return withTx(async (tx) => {
    const ownerCheck = await resolveApprovalActor(
      tx,
      { ...actor, branchId: actor.branchId ?? 0 },
      { current: false },
    );
    if (!ownerCheck.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "المعالجة التصحيحية بأثر رجعي محصورة بحساب مالك النظام النشط",
          why: "تنفيذ إنهاء الخدمة بأثر رجعي وعكس الرواتب اللاحقة يتطلب صلاحية المالك النشط",
          doThis: "اطلب من مالك النظام تنفيذ هذه المعالجة",
        }),
      });
    }

    const idemKey = `${input.employeeId}:${clientRequestId}`;
    const payloadHash = idempotencyHash({
      employeeId: input.employeeId,
      existingTerminationId: input.existingTerminationId ?? null,
      terminationInput: input.terminationInput ?? null,
      payrollReversalMode: input.payrollReversalMode,
      cashBucket:
        input.payrollReversalMode === "CASH_RETURNED"
          ? input.cashBucket ?? null
          : null,
      shiftId:
        input.payrollReversalMode === "CASH_RETURNED"
          ? input.shiftId ?? null
          : null,
      returnedAt:
        input.payrollReversalMode === "CASH_RETURNED"
          ? input.returnedAt ?? null
          : null,
      referenceNumber: input.referenceNumber?.trim() || null,
    });

    const existingRefId = await checkIdempotency(
      tx,
      RETROACTIVE_TERM_OP,
      idemKey,
      payloadHash,
      { requireStoredHash: true },
    );
    if (existingRefId != null) {
      const [existingTerm] = await tx
        .select()
        .from(employeeTerminations)
        .where(eq(employeeTerminations.id, existingRefId))
        .limit(1);
      if (!existingTerm) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "سجل إنهاء الخدمة المرتبط بالطلب غير موجود",
            why: "تم تسجيل مفتاح التكرار لكن سجل الإنهاء مفقود",
            doThis: "راجع سجل إنهاءات الخدمة مع الدعم الفني",
          }),
        });
      }
      noteIdempotentAuditReplay();
      return {
        employeeId: Number(existingTerm.employeeId),
        terminationId: Number(existingTerm.id),
        lastDay: String(existingTerm.lastDay).slice(0, 10),
        reversedItems: [],
        settlementVoucher: null,
        userDisabled: false,
        deviceLinksReleased: 0,
        replayed: true,
      };
    }

    // Preview read to discover lastDay, settlement voucher prelocks, conflicting payroll items, and required cash locks
    let previewLastDay: string;
    let previewSettlement = money(0);
    let previewEarnedGrossWages = money(0);
    let previewWageReductions = money(0);
    let previewSettlementMethod: string | null = null;
    let previewSettlementCashBucket: "TREASURY" | "DRAWER" | null = null;
    let previewSettlementShiftId: number | null = null;
    if (input.existingTerminationId != null) {
      const [termPreview] = await tx
        .select({
          id: employeeTerminations.id,
          employeeId: employeeTerminations.employeeId,
          lastDay: employeeTerminations.lastDay,
          settlement: employeeTerminations.settlement,
          earnedGrossWages: employeeTerminations.earnedGrossWages,
          wageReductions: employeeTerminations.wageReductions,
          settlementPaymentMethod: employeeTerminations.settlementPaymentMethod,
          settlementCashBucket: employeeTerminations.settlementCashBucket,
          settlementShiftId: employeeTerminations.settlementShiftId,
        })
        .from(employeeTerminations)
        .where(eq(employeeTerminations.id, input.existingTerminationId))
        .limit(1);
      if (!termPreview || Number(termPreview.employeeId) !== input.employeeId) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "سجل إنهاء الخدمة غير موجود",
            why: `لم يتم العثور على طلب الإنهاء #${input.existingTerminationId} للموظف #${input.employeeId}`,
            doThis: "حدّث القائمة وتحقق من رقم الطلب",
          }),
        });
      }
      previewLastDay = String(termPreview.lastDay).slice(0, 10);
      previewSettlement = money(termPreview.settlement);
      previewEarnedGrossWages = money(termPreview.earnedGrossWages);
      previewWageReductions = money(termPreview.wageReductions);
      previewSettlementMethod = termPreview.settlementPaymentMethod;
      previewSettlementCashBucket =
        termPreview.settlementCashBucket === "DRAWER" ? "DRAWER" : "TREASURY";
      previewSettlementShiftId =
        termPreview.settlementShiftId != null
          ? Number(termPreview.settlementShiftId)
          : null;
    } else {
      previewLastDay = input.terminationInput!.lastDay;
      const previewBd = normalizeTerminationBreakdown(input.terminationInput!);
      previewSettlement = previewBd.total;
      previewEarnedGrossWages = previewBd.earnedGrossWages;
      previewWageReductions = previewBd.wageReductions;
      previewSettlementMethod = input.terminationInput!.paymentMethod ?? "CASH";
      previewSettlementCashBucket =
        previewSettlementMethod === "CASH"
          ? (input.terminationInput!.cashBucket === "DRAWER"
              ? "DRAWER"
              : "TREASURY")
          : null;
      previewSettlementShiftId =
        previewSettlementCashBucket === "DRAWER" &&
        input.terminationInput!.shiftId != null
          ? Number(input.terminationInput!.shiftId)
          : null;
    }
    const [empBranchPreview] = await tx
      .select({ branchId: employees.branchId })
      .from(employees)
      .where(eq(employees.id, input.employeeId))
      .limit(1);
    const previewBranchId =
      empBranchPreview?.branchId != null ? Number(empBranchPreview.branchId) : null;

    if (!isValidCalendarYmd(previewLastDay) || previewLastDay > baghdadToday()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تاريخ آخر يوم عمل غير صالح للمعالجة بأثر رجعي",
          why: `تاريخ آخر يوم عمل (${previewLastDay}) غير صالح أو أكبر من تاريخ اليوم`,
          doThis: "استخدم تاريخاً تقويمياً صحيحاً لا يتجاوز تاريخ اليوم",
        }),
      });
    }

    const lastPeriod = previewLastDay.slice(0, 7);
    const conflictingPreview = await tx
      .select({
        runId: payrollRuns.id,
        itemId: payrollItems.id,
        period: payrollRuns.period,
        revisionNo: payrollRuns.revisionNo,
        snapshotVersion: payrollItems.snapshotVersion,
        status: payrollRuns.status,
        gross: payrollItems.gross,
        spotBonus: payrollItems.spotBonus,
        overtime: payrollItems.overtime,
        commission: payrollItems.commission,
        net: payrollItems.net,
      })
      .from(payrollItems)
      .innerJoin(payrollRuns, eq(payrollRuns.id, payrollItems.runId))
      .where(
        and(
          eq(payrollItems.employeeId, input.employeeId),
          eq(payrollItems.revisionNo, payrollRuns.revisionNo),
          gte(payrollRuns.period, lastPeriod),
          inArray(payrollRuns.status, ["approved", "paid"]),
        ),
      )
      .orderBy(asc(payrollRuns.period), asc(payrollRuns.id));

    const previewRunIds = Array.from(
      new Set(conflictingPreview.map((r) => Number(r.runId))),
    );
    const previewReversals =
      previewRunIds.length > 0
        ? await tx
            .select({ sourceKey: payrollAccountingEvents.sourceKey })
            .from(payrollAccountingEvents)
            .where(
              and(
                inArray(payrollAccountingEvents.runId, previewRunIds),
                eq(payrollAccountingEvents.eventKind, "ACCRUAL_REVERSAL"),
              ),
            )
        : [];
    const previewReversedKeys = new Set(
      previewReversals.map((r) => r.sourceKey),
    );
    const itemsToReversePreview = conflictingPreview.filter((row) => {
      const sk = `PAYROLL:ACCRUAL-REV:${Number(row.runId)}:${Number(row.revisionNo)}:${Number(row.itemId)}`;
      if (previewReversedKeys.has(sk)) return false;
      return isConflictingPayrollRow(String(row.period), previewLastDay, row, {
        earnedGrossWages: previewEarnedGrossWages,
        wageReductions: previewWageReductions,
      });
    });

    const cashSpecByItemId = new Map<number, CashSourceLockSpec>();
    if (
      input.payrollReversalMode === "CASH_RETURNED" &&
      itemsToReversePreview.length > 0
    ) {
      const previewItemIds = itemsToReversePreview.map((i) => Number(i.itemId));
      const salaryObs = await tx
        .select({
          id: payrollObligations.id,
          itemId: payrollObligations.itemId,
          revisionNo: payrollObligations.revisionNo,
          branchIdSnapshot: payrollObligations.branchIdSnapshot,
        })
        .from(payrollObligations)
        .where(
          and(
            inArray(payrollObligations.itemId, previewItemIds),
            eq(payrollObligations.kind, "SALARY_NET"),
          ),
        );
      const salaryObIds = salaryObs.map((o) => Number(o.id));
      const payEvs =
        salaryObIds.length > 0
          ? await tx
              .select({
                id: payrollAccountingEvents.id,
                obligationId: payrollAccountingEvents.obligationId,
                runId: payrollAccountingEvents.runId,
                revisionNo: payrollAccountingEvents.revisionNo,
                eventBranchId: payrollAccountingEvents.branchIdSnapshot,
                paymentMethod: receipts.paymentMethod,
                amount: receipts.amount,
                cashBucket: receipts.cashBucket,
                shiftId: receipts.shiftId,
                receiptBranchId: receipts.branchId,
              })
              .from(payrollAccountingEvents)
              .leftJoin(
                receipts,
                eq(payrollAccountingEvents.receiptId, receipts.id),
              )
              .where(
                and(
                  inArray(payrollAccountingEvents.obligationId, salaryObIds),
                  eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT"),
                ),
              )
          : [];
      const retEvs =
        previewRunIds.length > 0
          ? await tx
              .select({ reversalOfId: payrollAccountingEvents.reversalOfId })
              .from(payrollAccountingEvents)
              .where(
                and(
                  inArray(payrollAccountingEvents.runId, previewRunIds),
                  eq(
                    payrollAccountingEvents.eventKind,
                    "SALARY_PAYMENT_RETURN",
                  ),
                ),
              )
          : [];
      const retSet = new Set(retEvs.map((r) => Number(r.reversalOfId)));
      const uniqueSpecs = new Map<string, CashSourceLockSpec>();
      const gateBranchIdSet = new Set<number>();
      if (
        previewSettlement.gt(0) &&
        previewBranchId != null &&
        Number.isInteger(previewBranchId) &&
        previewBranchId > 0
      ) {
        gateBranchIdSet.add(previewBranchId);
      }

      for (const item of itemsToReversePreview) {
        const ob = salaryObs.find(
          (o) =>
            Number(o.itemId) === Number(item.itemId) &&
            Number(o.revisionNo) === Number(item.revisionNo),
        );
        if (!ob) continue;
        const activePay = payEvs.find(
          (e) =>
            Number(e.obligationId) === Number(ob.id) &&
            Number(e.runId) === Number(item.runId) &&
            Number(e.revisionNo) === Number(item.revisionNo) &&
            !retSet.has(Number(e.id)),
        );
        if (!activePay) continue;
        const originBranchId = Number(ob.branchIdSnapshot);
        const payBranchId = Number(
          activePay.receiptBranchId ??
            activePay.eventBranchId ??
            originBranchId,
        );
        if (originBranchId > 0) gateBranchIdSet.add(originBranchId);
        if (payBranchId > 0) gateBranchIdSet.add(payBranchId);
        const spec = await resolveCashReturnLockSpecTx(tx, {
          branchId: payBranchId,
          originalPaymentMethod: activePay.paymentMethod ?? null,
          originalAmount: activePay.amount ?? null,
          originalCashBucket: activePay.cashBucket ?? null,
          originalShiftId:
            activePay.shiftId != null ? Number(activePay.shiftId) : null,
          requestedCashBucket: input.cashBucket,
          requestedShiftId: input.shiftId,
        });
        if (spec) {
          cashSpecByItemId.set(Number(item.itemId), spec);
          uniqueSpecs.set(
            `${spec.branchId}:${spec.cashBucket}:${spec.shiftId ?? 0}`,
            spec,
          );
        }
      }

      const sortedSpecs = Array.from(uniqueSpecs.values()).sort(
        (a, b) =>
          a.branchId - b.branchId ||
          a.cashBucket.localeCompare(b.cashBucket) ||
          (a.shiftId ?? 0) - (b.shiftId ?? 0),
      );
      const sortedGateBranchIds = Array.from(gateBranchIdSet).sort(
        (a, b) => a - b,
      );
      for (const b of sortedGateBranchIds) {
        await lockBranchMonthCloseGate(tx, b);
      }
      for (const spec of sortedSpecs) {
        await lockMaterializedCashReceiptSourceForWrite(tx, {
          branchId: spec.branchId,
          shiftId: spec.shiftId,
          cashBucket: spec.cashBucket,
          paymentMethod: "CASH",
          status: "COMPLETED",
          approvalStatus: "APPROVED",
        });
      }
    } else if (
      previewSettlement.gt(0) &&
      previewBranchId != null &&
      Number.isInteger(previewBranchId) &&
      previewBranchId > 0
    ) {
      await lockBranchMonthCloseGate(tx, previewBranchId);
    }

    const prelockedTreasuryCashSources: LockedCashSource[] = [];
    const prelockedDrawerCashSources: LockedCashSource[] = [];
    if (
      previewSettlement.gt(0) &&
      previewBranchId != null &&
      Number.isInteger(previewBranchId) &&
      previewBranchId > 0 &&
      previewSettlementMethod === "CASH"
    ) {
      if (previewSettlementCashBucket === "DRAWER") {
        const resolvedPreviewShift =
          previewSettlementShiftId ??
          (await openShiftIdTx(tx, actor.userId, previewBranchId));
        if (resolvedPreviewShift == null) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا توجد وردية مفتوحة لصرف تسوية نهاية الخدمة من الدرج",
              why: "تم اختيار الصرف من الدرج دون تحديد وردية مفتوحة صالحة",
              doThis: "اختر وردية مفتوحة أو اختر الصرف من خزينة الفرع",
            }),
          });
        }
        previewSettlementShiftId = resolvedPreviewShift;
        const lockedDrawer = await lockCashSourceForUpdate(tx, {
          branchId: previewBranchId,
          cashBucket: "DRAWER",
          shiftId: resolvedPreviewShift,
        });
        prelockedDrawerCashSources.push(lockedDrawer);
      } else {
        const lockedTreasury = await lockCashSourceForUpdate(tx, {
          branchId: previewBranchId,
          cashBucket: "TREASURY",
          shiftId: null,
        });
        prelockedTreasuryCashSources.push(lockedTreasury);
      }
    }
    const prelockedMonthCloseGateBranchId =
      previewSettlement.gt(0) &&
      previewBranchId != null &&
      Number.isInteger(previewBranchId) &&
      previewBranchId > 0
        ? previewBranchId
        : undefined;

    // Strict global lock order: monthCloseGate -> CashSource -> shifts SHARE -> users (SHARE/UPDATE) -> employees FOR UPDATE -> employeeTerminations -> payrollRuns
    const fullActor: PromotionActor = {
      ...actor,
      branchId: actor.branchId ?? null,
    };
    const scope = companyBranchScope(fullActor);
    const termLocks = await acquireTerminationLocksTx(
      tx,
      input.employeeId,
      actor.userId,
      scope,
    );
    if (!termLocks.recognizer?.isActive || !termLocks.recognizer.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "المعالجة التصحيحية محصورة بحساب مالك النظام النشط",
          why: "المعالجة التصحيحية لإنهاء الخدمة بأثر رجعي تتطلب صلاحية المالك النشط",
          doThis: "سجّل الدخول بحساب مالك نشط لتنفيذ هذه المعالجة",
        }),
      });
    }
    const [lockedEmp] = await tx
      .select()
      .from(employees)
      .where(
        and(
          eq(employees.id, input.employeeId),
          scope.branchId == null
            ? undefined
            : eq(employees.branchId, scope.branchId),
        ),
      )
      .limit(1);
    if (!lockedEmp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "سجل الموظف غير موجود",
          why: `الموظف #${input.employeeId} غير موجود أو خارج نطاق الفرع`,
          doThis: "تحقق من رقم الموظف وأعد المحاولة",
        }),
      });
    }
    const completedTermRows = await tx
      .select({
        id: employeeTerminations.id,
        lastDay: employeeTerminations.lastDay,
      })
      .from(employeeTerminations)
      .where(
        and(
          eq(employeeTerminations.employeeId, input.employeeId),
          eq(employeeTerminations.status, "completed"),
          isNull(employeeTerminations.recognitionReversedAt),
        ),
      )
      .for("share");

    let terminationId: number;
    let existingLockedTermId: number | null = null;
    let lockedEarnedGrossWages = previewEarnedGrossWages;
    let lockedWageReductions = previewWageReductions;
    let lockedLastDay = previewLastDay;
    if (input.existingTerminationId != null) {
      const [lockedTerm] = await tx
        .select()
        .from(employeeTerminations)
        .where(
          and(
            eq(employeeTerminations.id, input.existingTerminationId),
            eq(employeeTerminations.employeeId, input.employeeId),
          ),
        )
        .for("update")
        .limit(1);
      if (!lockedTerm) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "سجل إنهاء الخدمة غير موجود",
            why: `طلب الإنهاء #${input.existingTerminationId} غير موجود`,
            doThis: "حدّث الشاشة وتحقق من البيانات",
          }),
        });
      }
      if (lockedTerm.status !== "pending") {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "طلب إنهاء الخدمة غير قابل للإكمال",
            why: `حالة الطلب الحالية هي (${lockedTerm.status})`,
            doThis: "حدّث الشاشة للتحقق من حالة الطلب",
          }),
        });
      }
      existingLockedTermId = Number(lockedTerm.id);
      lockedLastDay = String(lockedTerm.lastDay).slice(0, 10);
      lockedEarnedGrossWages = money(lockedTerm.earnedGrossWages);
      lockedWageReductions = money(lockedTerm.wageReductions);
    }

    if (!isValidCalendarYmd(lockedLastDay) || lockedLastDay > baghdadToday()) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر تاريخ آخر يوم عمل للطلب إلى قيمة غير صالحة",
          why: `تاريخ آخر يوم عمل المقفول (${lockedLastDay}) غير صالح أو مستقبلي`,
          doThis: "حدّث الشاشة وراجع بيانات طلب إنهاء الخدمة ثم أعد المحاولة",
        }),
      });
    }
    const lockedLastPeriod = lockedLastDay.slice(0, 7);
    if (
      input.existingTerminationId != null &&
      previewSettlement.lte(0) &&
      lockedEarnedGrossWages.minus(lockedWageReductions).gt(0)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت تسوية طلب إنهاء الخدمة أثناء المعالجة",
          why: "أصبح للطلب مبلغ تسوية مستحق يستلزم حجز أقفال الصرف المسبق",
          doThis: "أعد تنفيذ المعالجة بأثر رجعي لتحميل بيانات التسوية المحدّثة",
        }),
      });
    }
    const targetLastDay =
      existingLockedTermId != null
        ? lockedLastDay
        : String(input.terminationInput!.lastDay).slice(0, 10);
    const coveringCompletedTerm = completedTermRows.find((r) =>
      doesCompletedTerminationCoverPending(
        lockedEmp.employmentStatus,
        toYmd(lockedEmp.terminationDate),
        targetLastDay,
        [String(r.lastDay)],
      ),
    );
    const hasCompletedTermination = Boolean(coveringCompletedTerm);
    const allowManuallyTerminatedWithoutCompleted =
      lockedEmp.employmentStatus === "terminated" &&
      !hasCompletedTermination &&
      existingLockedTermId != null;

    if (hasCompletedTermination) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "يوجد إنهاء خدمة مكتمل مسبقاً لهذا الموظف",
          why: `الطلب المعلّق مكرّر أو يتيم لوجود إنهاء خدمة مكتمل وسارٍ (#${coveringCompletedTerm!.id} بتاريخ ${coveringCompletedTerm!.lastDay})`,
          doThis: "ألغِ الطلب المعلّق اليتيم بدلاً من إكماله، ثم اعكس بند الراتب المتداخل مباشرة إن وُجد",
        }),
      });
    }
    if (
      lockedEmp.employmentStatus === "terminated" &&
      !allowManuallyTerminatedWithoutCompleted
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "الموظف منتهي الخدمة مسبقاً",
          why: "لا يمكن إنشاء إنهاء خدمة جديد بأثر رجعي لموظف حالته منتهي الخدمة بالفعل دون طلب معلّق قائم",
          doThis: "استخدم مسار عكس بند الراتب الفردي لمعالجة بنود الرواتب الزائدة إن وجدت",
        }),
      });
    }

    if (existingLockedTermId != null) {
      terminationId = existingLockedTermId;
    } else {
      const tIn = input.terminationInput!;
      const [existingPending] = await tx
        .select({ id: employeeTerminations.id })
        .from(employeeTerminations)
        .where(
          and(
            eq(employeeTerminations.employeeId, input.employeeId),
            eq(employeeTerminations.status, "pending"),
          ),
        )
        .for("update")
        .limit(1);
      if (existingPending) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "يوجد طلب إنهاء خدمة معلق مسبقاً للموظف",
            why: `طلب الإنهاء المعلق #${existingPending.id} ما زال قيد التنفيذ`,
            doThis: "اختر إكمال الطلب المعلق القائم بدلاً من إنشاء طلب جديد",
          }),
        });
      }

      const breakdown = normalizeTerminationBreakdown({
        earnedGrossWages: tIn.earnedGrossWages,
        wageReductions: tIn.wageReductions,
        advanceRecovery: tIn.advanceRecovery,
        penaltyRecovery: tIn.penaltyRecovery,
        commissionClawbackRecovery: tIn.commissionClawbackRecovery,
        incomeTax: tIn.incomeTax,
        employeeSocialSecurity: tIn.employeeSocialSecurity,
        employerSocialSecurity: tIn.employerSocialSecurity,
        leaveCompensation: tIn.leaveCompensation,
        noticeCompensation: tIn.noticeCompensation,
        eosBenefit: tIn.eosBenefit,
        otherSettlement: tIn.otherSettlement,
        otherSettlementLabel: tIn.otherSettlementLabel,
      });
      const settlementEvidenceNote = tIn.settlementEvidenceNote.trim();
      if (!tIn.zeroAmountsAttested || settlementEvidenceNote.length < 10) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "مرجع المراجعة البشرية وإقرار القيم الصفرية إلزاميان",
            why: "يجب أن لا يقل مرجع المراجعة عن 10 أحرف مع إقرار القيم الصفرية",
            doThis: "أكمل مرجع المراجعة وإقرار القيم الصفرية وأعد المحاولة",
          }),
        });
      }
      const effectiveMethod = tIn.paymentMethod ?? "CASH";
      const payment = assertTerminationPaymentMethod(
        effectiveMethod,
        tIn.paymentReference,
        tIn.cardLastFour,
      );
      const effectiveCashBucket =
        payment.method === "CASH"
          ? (tIn.cashBucket === "DRAWER" ? "DRAWER" : "TREASURY")
          : null;
      const effectiveShiftId =
        effectiveCashBucket === "DRAWER"
          ? (tIn.shiftId != null
              ? Number(tIn.shiftId)
              : previewSettlementShiftId)
          : null;
      const wageCheck = await reconcileTerminationWage(
        tx,
        {
          employeeId: input.employeeId,
          terminationType: tIn.terminationType,
          lastDay: tIn.lastDay,
          breakdown: {
            earnedGrossWages: tIn.earnedGrossWages,
            wageReductions: tIn.wageReductions,
            advanceRecovery: tIn.advanceRecovery,
            penaltyRecovery: tIn.penaltyRecovery,
            commissionClawbackRecovery: tIn.commissionClawbackRecovery,
            incomeTax: tIn.incomeTax,
            employeeSocialSecurity: tIn.employeeSocialSecurity,
            employerSocialSecurity: tIn.employerSocialSecurity,
            leaveCompensation: tIn.leaveCompensation,
            noticeCompensation: tIn.noticeCompensation,
            eosBenefit: tIn.eosBenefit,
            otherSettlement: tIn.otherSettlement,
            otherSettlementLabel: tIn.otherSettlementLabel,
          },
          settlementEvidenceNote,
          zeroAmountsAttested: tIn.zeroAmountsAttested,
          reason: tIn.reason ?? reason,
          wageDivergenceReason: tIn.wageDivergenceReason,
          paymentMethod: payment.method,
          cashBucket: effectiveCashBucket,
          shiftId: effectiveShiftId,
          paymentReference: payment.storedReference,
        },
        lockedEmp,
      );
      if (
        wageCheck.enforced &&
        wageCheck.diverged &&
        !tIn.wageDivergenceReason?.trim()
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تباين أجر الشهر الأخير مع سجل الحضور",
            why: `الأجر المدخل (${wageCheck.entered} د.ع) يختلف عن اشتقاق الحضور (${wageCheck.expected} د.ع) بفارق ${wageCheck.difference} د.ع`,
            doThis: "صحّح الأجر المكتسب أو أدخل سبب الاختلاف صراحةً",
          }),
        });
      }

      const termInsert = await tx.insert(employeeTerminations).values({
        employeeId: input.employeeId,
        terminationType: tIn.terminationType.trim(),
        lastDay: tIn.lastDay,
        settlement: toDbMoney(breakdown.total),
        earnedGrossWages: toDbMoney(breakdown.earnedGrossWages),
        wageReductions: toDbMoney(breakdown.wageReductions),
        advanceRecovery: toDbMoney(breakdown.advanceRecovery),
        penaltyRecovery: toDbMoney(breakdown.penaltyRecovery),
        commissionClawbackRecovery: toDbMoney(
          breakdown.commissionClawbackRecovery,
        ),
        incomeTax: toDbMoney(breakdown.incomeTax),
        employeeSocialSecurity: toDbMoney(breakdown.employeeSocialSecurity),
        employerSocialSecurity: toDbMoney(breakdown.employerSocialSecurity),
        leaveCompensation: toDbMoney(breakdown.leaveCompensation),
        noticeCompensation: toDbMoney(breakdown.noticeCompensation),
        eosBenefit: toDbMoney(breakdown.eosBenefit),
        otherSettlement: toDbMoney(breakdown.otherSettlement),
        otherSettlementLabel: breakdown.otherSettlementLabel,
        settlementEvidenceNote: wageCheck.evidenceSuffix
          ? `${settlementEvidenceNote}${wageCheck.evidenceSuffix}`.slice(
              0,
              500,
            )
          : settlementEvidenceNote.slice(0, 500),
        zeroAmountsAttested: tIn.zeroAmountsAttested,
        settlementPaymentMethod: payment.method,
        settlementCashBucket: effectiveCashBucket,
        settlementShiftId: effectiveShiftId,
        settlementPaymentReference: payment.storedReference,
        excessDebtHandling: tIn.excessDebtHandling ?? null,
        reason: (tIn.reason ?? reason).trim() || null,
        status: "pending",
        createdBy: actor.userId,
      });
      terminationId = extractInsertId(termInsert);
      await tx
        .select({ id: employeeTerminations.id })
        .from(employeeTerminations)
        .where(eq(employeeTerminations.id, terminationId))
        .for("update")
        .limit(1);
    }

    // Re-read overlapping approved/paid payroll items under employee lock in ascending period order
    const conflictingRows = await tx
      .select({
        runId: payrollRuns.id,
        itemId: payrollItems.id,
        period: payrollRuns.period,
        revisionNo: payrollRuns.revisionNo,
        snapshotVersion: payrollItems.snapshotVersion,
        status: payrollRuns.status,
        gross: payrollItems.gross,
        spotBonus: payrollItems.spotBonus,
        overtime: payrollItems.overtime,
        commission: payrollItems.commission,
        net: payrollItems.net,
      })
      .from(payrollItems)
      .innerJoin(payrollRuns, eq(payrollRuns.id, payrollItems.runId))
      .where(
        and(
          eq(payrollItems.employeeId, input.employeeId),
          eq(payrollItems.revisionNo, payrollRuns.revisionNo),
          gte(payrollRuns.period, lockedLastPeriod),
          inArray(payrollRuns.status, ["approved", "paid"]),
        ),
      )
      .orderBy(asc(payrollRuns.period), asc(payrollRuns.id));

    const conflictRunIds = Array.from(
      new Set(conflictingRows.map((r) => Number(r.runId))),
    );
    const currentReversals =
      conflictRunIds.length > 0
        ? await tx
            .select({ sourceKey: payrollAccountingEvents.sourceKey })
            .from(payrollAccountingEvents)
            .where(
              and(
                inArray(payrollAccountingEvents.runId, conflictRunIds),
                eq(payrollAccountingEvents.eventKind, "ACCRUAL_REVERSAL"),
              ),
            )
            .for("share")
        : [];
    const currentReversedKeys = new Set(
      currentReversals.map((r) => r.sourceKey),
    );
    const itemsToReverse = conflictingRows.filter((row) => {
      const sk = `PAYROLL:ACCRUAL-REV:${Number(row.runId)}:${Number(row.revisionNo)}:${Number(row.itemId)}`;
      if (currentReversedKeys.has(sk)) return false;
      return isConflictingPayrollRow(String(row.period), lockedLastDay, row, {
        earnedGrossWages: lockedEarnedGrossWages,
        wageReductions: lockedWageReductions,
      });
    });

    const lockedRuns =
      itemsToReverse.length > 0
        ? await tx
            .select()
            .from(payrollRuns)
            .where(
              inArray(
                payrollRuns.id,
                Array.from(new Set(itemsToReverse.map((i) => Number(i.runId)))),
              ),
            )
            .orderBy(asc(payrollRuns.period), asc(payrollRuns.id))
            .for("update")
        : [];
    const lockedRunById = new Map(lockedRuns.map((r) => [Number(r.id), r]));

    const reversedItems: ReversePayrollItemResult[] = [];
    for (const conflict of itemsToReverse) {
      const runId = Number(conflict.runId);
      const itemId = Number(conflict.itemId);
      const prelockedRun = lockedRunById.get(runId);
      const reversed = await reversePayrollItemTx(
        tx,
        {
          runId,
          itemId,
          mode: input.payrollReversalMode,
          reason,
          returnedAt: input.returnedAt,
          cashBucket: input.cashBucket,
          shiftId: input.shiftId,
          referenceNumber: input.referenceNumber,
          clientRequestId: `${clientRequestId}:${itemId}`,
        },
        { ...actor, branchId: actor.branchId ?? Number(lockedEmp.branchId) },
        {
          skipIdempotency: true,
          prelockedCashSource: cashSpecByItemId.get(itemId) ?? null,
          prelockedRun,
          prelockedEmployee: lockedEmp,
          prelockedActorVerified: true,
        },
      );
      if (
        String(conflict.period) === lockedLastPeriod &&
        (money(conflict.commission).gt(0) ||
          (Number(conflict.snapshotVersion ?? 2) >= 3 &&
            money(conflict.spotBonus ?? 0).gt(0)))
      ) {
        const preserved = await preserveTerminationMonthCommissionItemTx(tx, {
          runId,
          reversedItemId: itemId,
          actorUserId: actor.userId,
          reason,
          preservedSpotBonusIds: reversed.restoredSpotBonusIds,
        });
        if (preserved) {
          reversed.runStatusAfter = preserved.runStatusAfter;
          reversed.preservedCommissionItemId = preserved.itemId;
        }
      }
      reversedItems.push(reversed);
    }

    const reversedRunIds = Array.from(
      new Set(reversedItems.map((r) => r.runId)),
    );
    const autoCreatedAdvanceIds = reversedItems
      .map((r) => r.receivableAdvanceId)
      .filter((id): id is number => id != null);
    const prelockedVoucherContext: PrelockedVoucherContext | undefined =
      prelockedMonthCloseGateBranchId != null
        ? {
            monthCloseGateBranchId: prelockedMonthCloseGateBranchId,
            actor: {
              userId: actor.userId,
              role: termLocks.recognizer.role,
              branchId: termLocks.recognizer.branchId,
              isOwner: termLocks.recognizer.isOwner,
              isActive: termLocks.recognizer.isActive,
              accessExpiresAt: termLocks.recognizer.accessExpiresAt,
            },
            treasuryCashSources: prelockedTreasuryCashSources,
            drawerCashSources: prelockedDrawerCashSources,
          }
        : undefined;
    const completion = await completeTerminationTx(
      tx,
      terminationId,
      input.employeeId,
      { ...fullActor, isOwner: true, role: "admin" },
      {
        skipRetroactivePayrollRunIds: reversedRunIds,
        skipAutoCreatedAdvanceIds: autoCreatedAdvanceIds,
        excessDebtWaiverReason:
          input.terminationInput?.excessDebtWaiverReason ?? null,
        prelockedLocks: termLocks,
        prelockedVoucherContext,
        allowManuallyTerminatedWithoutCompleted,
      },
    );

    await recordIdempotencyKey(
      tx,
      RETROACTIVE_TERM_OP,
      idemKey,
      terminationId,
      payloadHash,
    );

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(lockedEmp.branchId) },
      {
        action: "hr.termination.retroactiveRemediate",
        entityType: "employeeTermination",
        entityId: terminationId,
        newValue: {
          employeeId: input.employeeId,
          terminationId,
          lastDay: lockedLastDay,
          payrollReversalMode: input.payrollReversalMode,
          reversedItems: reversedItems.map((i) => ({
            runId: i.runId,
            itemId: i.itemId,
            mode: i.mode,
            reversedAmount: i.reversedAmount,
          })),
          settlementVoucher: completion.settlementVoucher,
          userDisabled: completion.userDisabled,
          deviceLinksReleased: completion.deviceLinksReleased,
          reason,
        },
      },
    );

    return {
      employeeId: input.employeeId,
      terminationId,
      lastDay: lockedLastDay,
      reversedItems,
      settlementVoucher: completion.settlementVoucher,
      userDisabled: completion.userDisabled,
      deviceLinksReleased: completion.deviceLinksReleased,
      replayed: false,
    };
  });
}

export interface CancelOrphanPendingTerminationsInput {
  terminationIds?: number[];
  employeeId?: number;
  branchId?: number | null;
  reason?: string | null;
}

export interface CancelOrphanPendingTerminationsResult {
  cancelledIds: number[];
  cancelledCount: number;
  affectedEmployeeIds: number[];
}

/**
 * تنظيف محكوم (للمالك النشط فقط) لطلبات إنهاء الخدمة المعلّقة اليتيمة/المكرّرة التي يمتلك
 * موظفوها إنهاء خدمة مكتمل وسارٍ بالفعل — يحذف الصفوف المعلّقة اليتيمة فقط دون المساس
 * نهائياً بحالة الموظف (`employmentStatus`, `isActive`, `terminationDate`, `hrDeviceUsers`).
 */
export async function cancelOrphanPendingTerminations(
  actor: MaybeScopedActor,
  input?: CancelOrphanPendingTerminationsInput,
): Promise<CancelOrphanPendingTerminationsResult> {
  const scopedBranchId = resolveAuditBranchScope(actor, input?.branchId);
  const cancelReason =
    input?.reason?.trim().slice(0, 255) ||
    "تنظيف طلبات إنهاء الخدمة المعلّقة اليتيمة (يوجد إنهاء خدمة مكتمل مسبقاً)";
  const requestedIds = input?.terminationIds
    ? Array.from(new Set(input.terminationIds.map(Number))).filter(
        (id) => Number.isInteger(id) && id > 0,
      )
    : undefined;

  return withTx(async (tx) => {
    const ownerCheck = await resolveApprovalActor(
      tx,
      { ...actor, branchId: actor.branchId ?? 0 },
      { current: true },
    );
    if (!ownerCheck.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تنظيف الطلبات المعلّقة اليتيمة محصور بمالك النظام النشط",
          why: "إلغاء طلبات إنهاء الخدمة المعلّقة اليتيمة يتطلب صلاحية المالك النشط",
          doThis: "اطلب من مالك النظام تنفيذ هذا الإجراء",
        }),
      });
    }

    const previewConds = [
      eq(employeeTerminations.status, "pending"),
      scopedBranchId != null
        ? eq(employees.branchId, scopedBranchId)
        : undefined,
      input?.employeeId != null
        ? eq(employeeTerminations.employeeId, Number(input.employeeId))
        : undefined,
      requestedIds && requestedIds.length > 0
        ? inArray(employeeTerminations.id, requestedIds)
        : undefined,
    ].filter(Boolean);

    const previewRows = await tx
      .select({
        id: employeeTerminations.id,
        employeeId: employeeTerminations.employeeId,
        branchId: employees.branchId,
      })
      .from(employeeTerminations)
      .innerJoin(employees, eq(employeeTerminations.employeeId, employees.id))
      .where(and(...previewConds))
      .orderBy(asc(employeeTerminations.employeeId), asc(employeeTerminations.id));

    if (previewRows.length === 0) {
      return {
        cancelledIds: [],
        cancelledCount: 0,
        affectedEmployeeIds: [],
      };
    }

    // Strict global lock order: employees(id ASC) FOR UPDATE -> employeeTerminations(id ASC) FOR UPDATE
    const empIds = Array.from(
      new Set(previewRows.map((r) => Number(r.employeeId))),
    ).sort((a, b) => a - b);
    const lockedEmps = await tx
      .select({
        id: employees.id,
        branchId: employees.branchId,
        employmentStatus: employees.employmentStatus,
        terminationDate: employees.terminationDate,
      })
      .from(employees)
      .where(inArray(employees.id, empIds))
      .orderBy(asc(employees.id))
      .for("update");
    const empById = new Map(lockedEmps.map((e) => [Number(e.id), e]));

    const candidateTermIds = previewRows
      .map((r) => Number(r.id))
      .sort((a, b) => a - b);
    const lockedTerms = await tx
      .select({
        id: employeeTerminations.id,
        employeeId: employeeTerminations.employeeId,
        terminationType: employeeTerminations.terminationType,
        lastDay: employeeTerminations.lastDay,
        settlement: employeeTerminations.settlement,
        status: employeeTerminations.status,
        recognizedAt: employeeTerminations.recognizedAt,
      })
      .from(employeeTerminations)
      .where(
        and(
          inArray(employeeTerminations.id, candidateTermIds),
          eq(employeeTerminations.status, "pending"),
          isNull(employeeTerminations.recognizedAt),
        ),
      )
      .orderBy(asc(employeeTerminations.id))
      .for("update");

    const completedRows = await tx
      .select({
        employeeId: employeeTerminations.employeeId,
        id: employeeTerminations.id,
        lastDay: employeeTerminations.lastDay,
      })
      .from(employeeTerminations)
      .where(
        and(
          inArray(employeeTerminations.employeeId, empIds),
          eq(employeeTerminations.status, "completed"),
          isNull(employeeTerminations.recognitionReversedAt),
        ),
      )
      .for("share");
    const completedLastDaysByEmp = new Map<number, string[]>();
    for (const r of completedRows) {
      const eId = Number(r.employeeId);
      const list = completedLastDaysByEmp.get(eId) ?? [];
      list.push(String(r.lastDay).slice(0, 10));
      completedLastDaysByEmp.set(eId, list);
    }

    const orphans = lockedTerms.filter((t) => {
      const emp = empById.get(Number(t.employeeId));
      return doesCompletedTerminationCoverPending(
        emp?.employmentStatus,
        toYmd(emp?.terminationDate),
        String(t.lastDay),
        completedLastDaysByEmp.get(Number(t.employeeId)) ?? [],
      );
    });
    if (
      requestedIds &&
      requestedIds.length > 0 &&
      orphans.length === 0 &&
      lockedTerms.length > 0
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "الطلب المعلّق المحدّد ليس يتيماً",
          why: "لا يوجد إنهاء خدمة مكتمل لهذا الموظف بعد؛ لا يُحذف عبر تنظيف الأيتام إلا الطلب المكرّر بعد إنهاء مكتمل",
          doThis: "استخدم زر «إلغاء الطلب المعلّق» أو «إكمال وعكس المتداخل»",
        }),
      });
    }

    if (orphans.length === 0) {
      return {
        cancelledIds: [],
        cancelledCount: 0,
        affectedEmployeeIds: [],
      };
    }

    const orphanIds = orphans.map((o) => Number(o.id));
    await tx
      .delete(employeeTerminations)
      .where(inArray(employeeTerminations.id, orphanIds));

    for (const orphan of orphans) {
      const emp = empById.get(Number(orphan.employeeId));
      await logAuditTx(
        tx,
        {
          userId: actor.userId,
          branchId: emp?.branchId ?? actor.branchId ?? null,
        },
        {
          action: "hr.termination.cancelOrphanPending",
          entityType: "employeeTermination",
          entityId: Number(orphan.id),
          oldValue: {
            employeeId: Number(orphan.employeeId),
            terminationType: orphan.terminationType,
            lastDay: orphan.lastDay,
            settlement: orphan.settlement,
            status: orphan.status,
          },
          newValue: {
            status: "cancelled",
            cancelReason,
            preservedEmploymentStatus: emp?.employmentStatus ?? null,
          },
        },
      );
    }

    const affectedEmployeeIds = Array.from(
      new Set(orphans.map((o) => Number(o.employeeId))),
    ).sort((a, b) => a - b);

    return {
      cancelledIds: orphanIds,
      cancelledCount: orphanIds.length,
      affectedEmployeeIds,
    };
  });
}
