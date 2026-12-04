import Decimal from "decimal.js";
import { and, desc, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { fullEmployeeName } from "@shared/hr";
import { employees, leaveRequests, payrollRuns, users } from "../../../drizzle/schema";
import { getDb } from "../../db";
import { baghdadToday } from "../businessDay";
import { type EmployeeMoneyPaymentMethod } from "./employeeMoneyRail";
import { money, round2 } from "../money";
import { computeEmployeePenaltyDailyRate } from "../payroll/helpers";

export const LEAVE_ENCASHMENT_TYPE = "LEAVE_ENCASHMENT" as const;
export const LEAVE_ENCASHMENT_REFERENCE_PREFIX = "EMP-LEAVE-ENC:" as const;

export type LeaveEncashmentDisbursementType = "PAYROLL_ADDITION" | "DIRECT_PAYOUT";

export interface LeaveEncashmentEnvelope {
  kind: "LEAVE_ENCASHMENT_V1";
  disbursementType: LeaveEncashmentDisbursementType;
  dailyWage: string;
  amount: string;
  payrollPeriod: string | null;
  payrollRunId: number | null;
  receiptId: number | null;
  paymentMethod: EmployeeMoneyPaymentMethod | null;
  cashBucket: "TREASURY" | "DRAWER" | null;
  shiftId: number | null;
  referenceNumber: string | null;
  cardLastFour: string | null;
  userReason: string | null;
  createdBy: number;
  paidAt?: string | null;
  cancelledBy?: number | null;
  cancelledAt?: string | null;
  cancelReason?: string | null;
}

export function isLeaveEncashmentSystemReference(
  reference: string | null | undefined,
): boolean {
  return (
    typeof reference === "string" &&
    reference.trim().toUpperCase().startsWith(LEAVE_ENCASHMENT_REFERENCE_PREFIX)
  );
}

export function encodeLeaveEncashmentEnvelope(
  envelope: LeaveEncashmentEnvelope,
): string {
  return JSON.stringify(envelope);
}

export function parseLeaveEncashmentEnvelope(
  raw: string | null | undefined,
): LeaveEncashmentEnvelope | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<LeaveEncashmentEnvelope>;
    if (parsed.kind !== "LEAVE_ENCASHMENT_V1") return null;
    if (
      parsed.disbursementType !== "PAYROLL_ADDITION" &&
      parsed.disbursementType !== "DIRECT_PAYOUT"
    ) {
      return null;
    }
    if (typeof parsed.amount !== "string" || typeof parsed.dailyWage !== "string") {
      return null;
    }
    return {
      kind: "LEAVE_ENCASHMENT_V1",
      disbursementType: parsed.disbursementType,
      dailyWage: parsed.dailyWage,
      amount: parsed.amount,
      payrollPeriod: parsed.payrollPeriod ?? null,
      payrollRunId:
        parsed.payrollRunId != null && Number.isInteger(Number(parsed.payrollRunId))
          ? Number(parsed.payrollRunId)
          : null,
      receiptId:
        parsed.receiptId != null && Number.isInteger(Number(parsed.receiptId))
          ? Number(parsed.receiptId)
          : null,
      paymentMethod: parsed.paymentMethod ?? null,
      cashBucket: parsed.cashBucket ?? null,
      shiftId:
        parsed.shiftId != null && Number.isInteger(Number(parsed.shiftId))
          ? Number(parsed.shiftId)
          : null,
      referenceNumber: parsed.referenceNumber ?? null,
      cardLastFour: parsed.cardLastFour ?? null,
      userReason: parsed.userReason ?? null,
      createdBy: Number(parsed.createdBy ?? 0),
      paidAt: parsed.paidAt ?? null,
      cancelledBy:
        parsed.cancelledBy != null ? Number(parsed.cancelledBy) : null,
      cancelledAt: parsed.cancelledAt ?? null,
      cancelReason: parsed.cancelReason ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * يحسب الأجر اليومي وبدل الإجازات السنوية غير المستعملة:
 * - الشهري: (الراتب الأساس + البدلات) ÷ 30 (المادة 77 من قانون العمل العراقي رقم 37 لسنة 2015).
 * - الساعي: أجر الساعة الفعلي × ساعات اليوم المجدولة (الافتراضي 8 ساعات).
 */
export function computeEmployeeLeaveEncashmentRates(
  employee: {
    payType?: string | null;
    salary?: string | number | null;
    allowances?: string | number | null;
    dayRates?: unknown;
    workSchedule?: unknown;
    annualLeaveBalance?: string | number | null;
  },
  asOfDate?: string,
): {
  dailyWage: Decimal;
  unusedDays: number;
  encashmentAmount: Decimal;
} {
  const dailyWage =
    employee.payType === "hourly"
      ? computeEmployeePenaltyDailyRate(employee, asOfDate ?? baghdadToday())
      : round2(
          money(employee.salary ?? 0)
            .plus(money(employee.allowances ?? 0))
            .div(30),
        );
  const balance = Decimal.max(0, new Decimal(employee.annualLeaveBalance ?? 0));
  const unusedDays = balance.toNumber();
  const encashmentAmount = round2(dailyWage.times(balance));
  return {
    dailyWage,
    unusedDays,
    encashmentAmount,
  };
}

export async function listLeaveEncashments(
  employeeId: number,
  scopedBranchId?: number | null,
) {
  const db = getDb();
  if (!db) throw new Error("DATABASE_URL not set");

  const [emp] = await db
    .select({ id: employees.id, branchId: employees.branchId })
    .from(employees)
    .where(eq(employees.id, employeeId))
    .limit(1);
  if (
    !emp ||
    (scopedBranchId != null && Number(emp.branchId) !== Number(scopedBranchId))
  ) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر عرض سجل تعويضات الإجازات",
        why: "الموظف المطلوب غير موجود أو خارج نطاق الفرع المصرّح به",
        doThis: "تحقّق من بطاقة الموظف ثم أعد المحاولة",
      }),
    });
  }

  const rows = await db
    .select({
      id: leaveRequests.id,
      employeeId: leaveRequests.employeeId,
      days: leaveRequests.days,
      status: leaveRequests.status,
      fromDate: leaveRequests.fromDate,
      reason: leaveRequests.reason,
      requestedAt: leaveRequests.requestedAt,
      decidedBy: leaveRequests.decidedBy,
      decidedAt: leaveRequests.decidedAt,
      decidedByName: users.name,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
    })
    .from(leaveRequests)
    .innerJoin(employees, eq(leaveRequests.employeeId, employees.id))
    .leftJoin(users, eq(leaveRequests.decidedBy, users.id))
    .where(
      and(
        eq(leaveRequests.employeeId, employeeId),
        eq(leaveRequests.leaveType, LEAVE_ENCASHMENT_TYPE),
      ),
    )
    .orderBy(desc(leaveRequests.id));

  const linkedRunIds = Array.from(
    new Set(
      rows
        .map((r) => parseLeaveEncashmentEnvelope(r.reason)?.payrollRunId)
        .filter((id): id is number => id != null && id > 0),
    ),
  );
  const runRows =
    linkedRunIds.length > 0
      ? await db
          .select({
            id: payrollRuns.id,
            period: payrollRuns.period,
            status: payrollRuns.status,
          })
          .from(payrollRuns)
      : [];
  const runStatusById = new Map(
    runRows
      .filter((r) => linkedRunIds.includes(Number(r.id)))
      .map((r) => [Number(r.id), r.status] as const),
  );

  return rows.map((row) => {
    const env = parseLeaveEncashmentEnvelope(row.reason);
    const linkedRunStatus =
      env?.payrollRunId != null
        ? (runStatusById.get(env.payrollRunId) ?? null)
        : null;
    const displayStatus =
      row.status === "rejected"
        ? ("CANCELLED" as const)
        : env?.disbursementType === "DIRECT_PAYOUT" && env.receiptId != null
          ? ("PAID" as const)
          : linkedRunStatus === "paid"
            ? ("PAID" as const)
            : ("APPROVED" as const);
    const canCancel =
      row.status === "approved" &&
      env?.disbursementType === "PAYROLL_ADDITION" &&
      linkedRunStatus !== "approved" &&
      linkedRunStatus !== "paid";
    return {
      id: Number(row.id),
      employeeId: Number(row.employeeId),
      employeeName: fullEmployeeName(row),
      days: Number(row.days),
      dailyWage: env?.dailyWage ?? "0.00",
      amount: env?.amount ?? "0.00",
      disbursementType: env?.disbursementType ?? "PAYROLL_ADDITION",
      payrollPeriod: env?.payrollPeriod ?? null,
      payrollRunId: env?.payrollRunId ?? null,
      receiptId: env?.receiptId ?? null,
      paymentMethod: env?.paymentMethod ?? null,
      cashBucket: env?.cashBucket ?? null,
      userReason: env?.userReason ?? null,
      status: displayStatus,
      canCancel,
      createdAt: row.requestedAt,
      decidedByName: row.decidedByName ?? null,
      cancelReason: env?.cancelReason ?? null,
    };
  });
}
