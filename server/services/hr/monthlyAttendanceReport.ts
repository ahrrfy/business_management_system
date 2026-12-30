/* ============================================================================
 * تقرير الحضور الشهريّ لكل الموظفين (server/services/hr/monthlyAttendanceReport.ts)
 *
 * صفٌّ لكل موظف: ساعاته المقرَّرة والمستحقّة · غيابه · إضافيّه · عمله في أيام الراحة ·
 * أيامه الموسومة · وأجره المستحقّ — بالمجاميع.
 *
 * يُبنى بنواة المسيّر نفسها (computeAttendancePay) لكل موظف، فلا ينحرف التقرير
 * عن الكشف الفرديّ ولا عن المسيّر. قراءة صرفة لا تكتب شيئاً.
 * معالجة GAP-23: استعلامات جماعية (Bulk Queries) تلغي مشكلة N+1 بالكامل.
 * ========================================================================== */
import { and, asc, eq, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import {
  attendance,
  branches,
  employeeAdvances,
  employees,
  hrAttendanceSettings,
  leaveRequests,
  payrollAccountingEvents,
  payrollItems,
  payrollRuns,
} from "../../../drizzle/schema";
import { baghdadTodayYmd, fullEmployeeName } from "@shared/hr";
import { hasUnclosedAttendancePunch } from "@shared/attendanceHours";
import {
  computeDueAdvanceAmountForPeriod,
  filterDisbursedActiveAdvancesTx,
} from "../advances";
import { projectAttendanceWage } from "../attendanceService";
import { money, round2, toDbMoney } from "../money";
import { requireDb } from "../tx";
import {
  computeAttendancePay,
  daysBetween,
  DEFAULT_WORK_SCHEDULE,
  hoursForDay,
  type WorkSchedule,
} from "./attendancePay";
import type { StatementDueBasis } from "./employeeStatement";

/** صفّ الموظف في التقرير الشهريّ. */
export interface ReportRow {
  employeeId: number;
  employeeName: string;
  position: string | null;
  department: string | null;
  branchName: string | null;
  payType: string;
  hasOwnSchedule: boolean;
  scheduledHours: string;
  scheduledHoursToDate: string;
  isPartialMonth: boolean;
  standardHours: string;
  payableHours: string;
  unpaidHours: string;
  hourlyRate: string;
  overtimeHours: string;
  overtimePay: string;
  restWorkedHours: string;
  shortMonthHours: string;
  absentDays: number;
  unpaidLeaveDays: number;
  reviewDays: number;
  basePay: string;
  totalDue: string;
  /** مستحق استقطاع السلف للفترة (أو المستقطع فعلياً عند تجميد لقطة المسيّر). */
  advancesDue: string;
  /** المستقطع فعلياً في لقطة المسيّر المعتمدة/المدفوعة ("0.00" في الأشهر الحيّة). */
  advancesDeducted: string;
  /** الصافي بعد السلف (أو صافي بند المسيّر عند التجميد). */
  netPayable: string;
  attendanceExempt: boolean;
  dueBasis: StatementDueBasis;
  /** الشهر مصروف ⇒ `totalDue` مجمَّدٌ من لقطة المسيّر لا مشتقٌّ من بيانات اليوم (ق٣). */
  frozen: boolean;
}

export interface MonthlyAttendanceReportInput {
  /** الشهر "YYYY-MM". */
  period: string;
  /** فرعٌ بعينه (اختياري) — يحترمه الراوتر بعزل الفروع. */
  branchId?: number | null;
}

/** يفرد فترات الإجازة إلى تواريخ داخل نافذة. */
function expand(spans: Array<{ from: string; to: string }>, from: string, to: string): Set<string> {
  const out = new Set<string>();
  for (const s of spans) {
    const a = s.from > from ? s.from : from;
    const b = s.to < to ? s.to : to;
    for (const d of daysBetween(a, b)) out.add(d);
  }
  return out;
}

export async function getMonthlyAttendanceReport(input: MonthlyAttendanceReportInput) {
  const db = requireDb();
  const p = input.period;
  const monthStart = `${p}-01`;
  const [py, pm] = p.split("-").map(Number);
  const monthEnd = new Date(Date.UTC(py, pm, 0)).toISOString().slice(0, 10);
  const daysInMonth = Number(monthEnd.slice(8, 10));

  // استعلام 1: جلب الموظفين مع اسم الفرع بفلترة الفرع الممرر
  let emps = await db
    .select({
      id: employees.id,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      position: employees.position,
      department: employees.department,
      payType: employees.payType,
      salary: employees.salary,
      allowances: employees.allowances,
      hireDate: employees.hireDate,
      terminationDate: employees.terminationDate,
      employmentStatus: employees.employmentStatus,
      workSchedule: employees.workSchedule,
      dayRates: employees.dayRates,
      attendanceExempt: employees.attendanceExempt,
      branchId: employees.branchId,
      branchName: branches.name,
    })
    .from(employees)
    .leftJoin(branches, eq(employees.branchId, branches.id))
    .where(input.branchId != null ? eq(employees.branchId, input.branchId) : undefined)
    .orderBy(employees.id);

  let eligible = emps.filter((e) => {
    const hiredBeforeEnd = !e.hireDate || String(e.hireDate).slice(0, 10) <= `${p}-31`;
    const notLeftBefore =
      (e.employmentStatus !== "terminated" || !!e.terminationDate) &&
      (!e.terminationDate || String(e.terminationDate).slice(0, 10) >= monthStart);
    return hiredBeforeEnd && notLeftBefore;
  });

  if (eligible.length === 0) {
    return {
      period: p,
      rows: [],
      totals: {
        employees: 0,
        payableHours: "0.00",
        overtimeHours: "0.00",
        restWorkedHours: "0.00",
        absentDays: 0,
        reviewDays: 0,
        totalDue: "0.00",
        advancesDue: "0.00",
        netPayable: "0.00",
        withoutSchedule: 0,
        exempt: 0,
      },
    };
  }

  const employeeIds = eligible.map((e) => Number(e.id));

  // استعلام 2: إعدادات الحضور المركزية
  const [settings] = await db.select().from(hrAttendanceSettings).where(eq(hrAttendanceSettings.id, 1)).limit(1);

  // استعلام 3: سجلات الحضور الشهرية لجميع الموظفين المؤهلين دفعة واحدة
  let allAttendance = await db
    .select({
      employeeId: attendance.employeeId,
      date: attendance.attendanceDate,
      hours: attendance.hours,
      amount: attendance.amount,
      checkIn: attendance.checkIn,
      checkOut: attendance.checkOut,
      status: attendance.status,
      source: attendance.source,
      needsReview: attendance.needsReview,
      reviewReason: attendance.reviewReason,
      notes: attendance.notes,
    })
    .from(attendance)
    .where(
      and(
        inArray(attendance.employeeId, employeeIds),
        gte(attendance.attendanceDate, monthStart),
        lte(attendance.attendanceDate, monthEnd),
      ),
    );

  // استعلام 4: الإجازات المعتمدة لجميع الموظفين المؤهلين
  const allLeaves = await db
    .select({
      employeeId: leaveRequests.employeeId,
      paid: leaveRequests.paid,
      fromDate: leaveRequests.fromDate,
      toDate: leaveRequests.toDate,
    })
    .from(leaveRequests)
    .where(
      and(
        inArray(leaveRequests.employeeId, employeeIds),
        ne(leaveRequests.leaveType, "LEAVE_ENCASHMENT"),
        eq(leaveRequests.status, "approved"),
        sql`${leaveRequests.fromDate} <= ${monthEnd} AND ${leaveRequests.toDate} >= ${monthStart}`,
      ),
    );

  // استعلام 5: لقطة المسيّر المعتمد/المصروف للشهر إن وجد
  const [run] = await db
    .select({
      id: payrollRuns.id,
      status: payrollRuns.status,
      revisionNo: payrollRuns.revisionNo,
    })
    .from(payrollRuns)
    .where(and(eq(payrollRuns.period, p), inArray(payrollRuns.status, ["approved", "paid"])))
    .limit(1);

  // استعلام 6: بنود المسيّر الفعّالة (مراجعة الرأس الحالية غير المعكوسة) للشهر إن وجد
  const allItems = run
    ? await db
        .select({
          id: payrollItems.id,
          employeeId: payrollItems.employeeId,
          revisionNo: payrollItems.revisionNo,
          gross: payrollItems.gross,
          overtime: payrollItems.overtime,
          advanceDeduction: payrollItems.advanceDeduction,
          net: payrollItems.net,
        })
        .from(payrollItems)
        .where(
          and(
            eq(payrollItems.runId, Number(run.id)),
            eq(payrollItems.revisionNo, Number(run.revisionNo)),
            inArray(payrollItems.employeeId, employeeIds),
            sql`NOT EXISTS (
              SELECT 1 FROM ${payrollAccountingEvents} rev
              WHERE rev.\`runId\` = ${payrollItems.runId}
                AND rev.\`revisionNo\` = ${payrollItems.revisionNo}
                AND rev.\`payrollAccountingEventKind\` = 'ACCRUAL_REVERSAL'
                AND rev.\`sourceKey\` = CONCAT('PAYROLL:ACCRUAL-REV:', ${payrollItems.runId}, ':', ${payrollItems.revisionNo}, ':', ${payrollItems.id})
            )`,
          ),
        )
        .orderBy(payrollItems.id)
    : [];

  // الفهرسة في الذاكرة (In-Memory Indexing)
  const attByEmp = new Map<number, typeof allAttendance>();
  for (const r of allAttendance) {
    const list = attByEmp.get(Number(r.employeeId));
    if (list) list.push(r);
    else attByEmp.set(Number(r.employeeId), [r]);
  }

  const leavesByEmp = new Map<number, typeof allLeaves>();
  for (const l of allLeaves) {
    const list = leavesByEmp.get(Number(l.employeeId));
    if (list) list.push(l);
    else leavesByEmp.set(Number(l.employeeId), [l]);
  }

  const itemsByEmp = new Map<number, (typeof allItems)[number]>();
  if (run) {
    for (const it of allItems) {
      itemsByEmp.set(Number(it.employeeId), it);
    }
  }

  // استعلام 7 (فقط للموظفين غير المجمّدين بلقطة مسيّر): السلف النشطة المصروفة المستحقة في الشهر دفعة واحدة (O(1))
  const liveEmployeeIds = employeeIds.filter((id) => !itemsByEmp.has(id));
  const liveAdvancesDueByEmp = new Map<number, ReturnType<typeof money>>();
  if (liveEmployeeIds.length > 0) {
    const rawActiveAdvances = await db
      .select({
        id: employeeAdvances.id,
        employeeId: employeeAdvances.employeeId,
        receiptId: employeeAdvances.receiptId,
        sourceType: employeeAdvances.sourceType,
        remaining: employeeAdvances.remaining,
        monthlyDeduction: employeeAdvances.monthlyDeduction,
        installmentsCount: employeeAdvances.installmentsCount,
        payrollPeriod: employeeAdvances.payrollPeriod,
        deferredForPeriod: employeeAdvances.deferredForPeriod,
      })
      .from(employeeAdvances)
      .where(
        and(
          inArray(employeeAdvances.employeeId, liveEmployeeIds),
          eq(employeeAdvances.status, "ACTIVE"),
          or(
            and(
              eq(employeeAdvances.sourceType, "SALARY_ADVANCE"),
              eq(employeeAdvances.payrollPeriod, p),
            ),
            and(
              eq(employeeAdvances.sourceType, "INSTALLMENT_LOAN"),
              or(
                isNull(employeeAdvances.deferredForPeriod),
                ne(employeeAdvances.deferredForPeriod, p),
              ),
              or(
                isNull(employeeAdvances.payrollPeriod),
                lte(employeeAdvances.payrollPeriod, p),
              ),
            ),
            and(
              eq(employeeAdvances.sourceType, "OTHER_DEDUCTION"),
              or(
                isNull(employeeAdvances.payrollPeriod),
                lte(employeeAdvances.payrollPeriod, p),
              ),
            ),
          ),
        ),
      )
      .orderBy(asc(employeeAdvances.id));

    const disbursedAdvances =
      rawActiveAdvances.length > 0
        ? await filterDisbursedActiveAdvancesTx(db, rawActiveAdvances)
        : [];
    for (const adv of disbursedAdvances) {
      const due = computeDueAdvanceAmountForPeriod(
        {
          sourceType: adv.sourceType,
          remaining: toDbMoney(money(adv.remaining)),
          monthlyDeduction: adv.monthlyDeduction,
          installmentsCount: adv.installmentsCount,
          payrollPeriod: adv.payrollPeriod,
          deferredForPeriod: adv.deferredForPeriod,
        },
        p,
      );
      if (!due.gt(0)) continue;
      const empId = Number(adv.employeeId);
      const prev = liveAdvancesDueByEmp.get(empId) ?? money(0);
      liveAdvancesDueByEmp.set(empId, round2(prev.plus(due)));
    }
  }

  const attendancePayEnabled = !!settings?.attendancePayEnabled;
  const payFrom = settings?.attendancePayFrom ? String(settings.attendancePayFrom) : null;
  const maxDailyHours = Number(settings?.maxDailyHours ?? 12);
  const todayYmd = baghdadTodayYmd();
  const todayPeriod = todayYmd.slice(0, 7);
  const globalMaxAttDate = allAttendance.reduce<string | null>((mx, r) => {
    const d = String(r.date).slice(0, 10);
    return !mx || d > mx ? d : mx;
  }, null);
  const asOfDate =
    (p === todayPeriod && (!globalMaxAttDate || globalMaxAttDate <= todayYmd)) ||
    (p > todayPeriod && allAttendance.length === 0)
      ? todayYmd
      : null;

  const rows: ReportRow[] = [];

  for (const emp of eligible) {
    const empId = Number(emp.id);
    const empAtt = attByEmp.get(empId) ?? [];
    const empLeaves = leavesByEmp.get(empId) ?? [];
    const empItem = itemsByEmp.get(empId) ?? null;

    const schedule: WorkSchedule =
      emp.workSchedule && typeof emp.workSchedule === "object"
        ? (emp.workSchedule as WorkSchedule)
        : DEFAULT_WORK_SCHEDULE;
    const hasOwnSchedule = !!(emp.workSchedule && typeof emp.workSchedule === "object");

    const employmentStart = emp.hireDate && emp.hireDate > monthStart ? String(emp.hireDate) : monthStart;
    const hardEnd = [monthEnd, emp.terminationDate ? String(emp.terminationDate) : null]
      .filter((d): d is string => !!d)
      .reduce((a, b) => (b < a ? b : a));
    const employmentEnd = hardEnd;

    let actualPaid = money(0);
    const attendedHoursByDate = new Map<string, ReturnType<typeof money>>();
    const openDates = new Set<string>();
    const manualLeaveDates = new Set<string>();
    const creditedHourlyDates = new Set<string>();
    const leaveRowAmountsByDate = new Map<string, ReturnType<typeof money>>();
    const meta = new Map<string, (typeof empAtt)[number]>();

    for (const r of empAtt) {
      const d = String(r.date).slice(0, 10);
      meta.set(d, r);
      if (r.status === "LEAVE") {
        const isZeroLeavePlaceholder = r.source === "leave" && money(r.hours ?? 0).lte(0);
        if (!isZeroLeavePlaceholder) {
          manualLeaveDates.add(d);
        }
        if (money(r.hours ?? 0).gt(0) && money(r.amount ?? 0).gt(0)) {
          leaveRowAmountsByDate.set(d, money(r.amount ?? 0));
        }
      }
      if (r.status === "PRESENT" || r.status === "LATE") {
        creditedHourlyDates.add(d);
        attendedHoursByDate.set(d, money(r.hours ?? 0));
        actualPaid = actualPaid.plus(money(r.amount ?? 0));
        if (hasUnclosedAttendancePunch(r)) openDates.add(d);
      }
    }

    const paidSpans = empLeaves.filter((l) => l.paid).map((l) => ({ from: String(l.fromDate), to: String(l.toDate) }));
    const unpaidSpans = empLeaves.filter((l) => !l.paid).map((l) => ({ from: String(l.fromDate), to: String(l.toDate) }));
    const paidLeaveDates = expand(paidSpans, employmentStart, employmentEnd);
    const unpaidLeaveDates = expand(unpaidSpans, employmentStart, employmentEnd);
    for (const d of Array.from(manualLeaveDates)) {
      if (!unpaidLeaveDates.has(d)) paidLeaveDates.add(d);
    }
    if (emp.payType === "hourly") {
      for (const [d, amt] of Array.from(leaveRowAmountsByDate.entries())) {
        if (unpaidLeaveDates.has(d) || creditedHourlyDates.has(d)) continue;
        if (d < employmentStart || d > employmentEnd) continue;
        if (asOfDate && d > asOfDate) continue;
        actualPaid = actualPaid.plus(amt);
        creditedHourlyDates.add(d);
      }
      for (const d of Array.from(paidLeaveDates).sort()) {
        if (unpaidLeaveDates.has(d) || creditedHourlyDates.has(d)) continue;
        if (asOfDate && d > asOfDate) continue;
        const schedHrs = hoursForDay(schedule, d);
        if (schedHrs.lte(0)) continue;
        const projected = projectAttendanceWage({
          employee: emp,
          date: d,
          hours: schedHrs,
          storedHourlyRate: null,
          status: "LEAVE",
        });
        actualPaid = actualPaid.plus(projected.amount);
        creditedHourlyDates.add(d);
      }
    }

    const dayRates =
      emp.dayRates && typeof emp.dayRates === "object"
        ? (emp.dayRates as Record<string, number>)
        : null;

    const inProgressDates = openDates.has(todayYmd) ? new Set([todayYmd]) : undefined;

    const pay = computeAttendancePay({
      salary: money(emp.salary ?? 0),
      employmentStart,
      employmentEnd,
      schedule,
      dayRates,
      payType: emp.payType,
      attendedHoursByDate,
      openDates,
      paidLeaveDates,
      unpaidLeaveDates,
      payFrom,
      monthStart,
      monthEnd,
      maxDailyHours,
      asOfDate,
      inProgressDates,
    });

    const activeDays =
      employmentEnd < employmentStart
        ? 0
        : Math.floor((Date.parse(`${employmentEnd}T00:00:00Z`) - Date.parse(`${employmentStart}T00:00:00Z`)) / 86_400_000) + 1;
    const ratio = money(activeDays).div(daysInMonth);
    const proratedAllowances = round2(money(emp.allowances ?? 0).times(ratio));
    const fixedPay = round2(money(emp.salary ?? 0).times(ratio).plus(proratedAllowances));

    const hourly = emp.payType === "hourly";
    const exempt = !!emp.attendanceExempt;

    const liveBasis: "hourly" | "exempt" | "attendance" | "fixedSalary" = hourly
      ? "hourly"
      : exempt
        ? "exempt"
        : attendancePayEnabled
          ? "attendance"
          : "fixedSalary";

    const liveAmountDue =
      liveBasis === "hourly"
        ? round2(actualPaid).toFixed(2)
        : liveBasis === "attendance"
          ? round2(money(pay.basePay).plus(proratedAllowances).plus(money(pay.overtimePay))).toFixed(2)
          : fixedPay.toFixed(2);

    const dueBasis: StatementDueBasis = empItem ? "payrollSnapshot" : liveBasis;
    const amountDue = empItem
      ? round2(money(empItem.gross).plus(money(empItem.overtime))).toFixed(2)
      : liveAmountDue;
    const advancesDeducted = empItem
      ? round2(money(empItem.advanceDeduction ?? 0)).toFixed(2)
      : "0.00";
    const advancesDue = empItem
      ? advancesDeducted
      : round2(liveAdvancesDueByEmp.get(empId) ?? money(0)).toFixed(2);
    const netPayable = empItem
      ? round2(money(empItem.net ?? amountDue)).toFixed(2)
      : round2(money(amountDue).minus(money(advancesDue))).toFixed(2);

    const reviewDays = exempt
      ? 0
      : pay.days.filter((d) => d.state !== "inProgress" && !!meta.get(d.date)?.needsReview).length;

    rows.push({
      employeeId: empId,
      employeeName: fullEmployeeName(emp),
      position: emp.position,
      department: emp.department,
      branchName: emp.branchName,
      payType: emp.payType,
      hasOwnSchedule,
      scheduledHours: pay.scheduledHours,
      scheduledHoursToDate: pay.scheduledHoursToDate,
      isPartialMonth: pay.isPartialMonth,
      standardHours: pay.standardHours,
      payableHours: pay.payableHours,
      unpaidHours: pay.unpaidHours,
      hourlyRate: pay.hourlyRate,
      overtimeHours: pay.overtimeHours,
      overtimePay: pay.overtimePay,
      restWorkedHours: pay.restWorkedHours,
      shortMonthHours: pay.shortMonthHours,
      absentDays: exempt ? 0 : pay.absentDays,
      unpaidLeaveDays: pay.unpaidLeaveDays,
      reviewDays,
      basePay: pay.basePay,
      totalDue: round2(money(amountDue)).toFixed(2),
      advancesDue,
      advancesDeducted,
      netPayable,
      attendanceExempt: exempt,
      dueBasis,
      frozen: empItem != null,
    });
  }

  const sumInt = (f: (r: ReportRow) => number) => rows.reduce((t, r) => t + f(r), 0);
  const sumMoney = (f: (r: ReportRow) => string) =>
    round2(rows.reduce((t, r) => t.plus(money(f(r))), money(0))).toFixed(2);

  return {
    period: p,
    rows,
    totals: {
      employees: rows.length,
      payableHours: sumMoney((r) => r.payableHours),
      overtimeHours: sumMoney((r) => r.overtimeHours),
      restWorkedHours: sumMoney((r) => r.restWorkedHours),
      absentDays: sumInt((r) => r.absentDays),
      reviewDays: sumInt((r) => r.reviewDays),
      totalDue: sumMoney((r) => r.totalDue),
      advancesDue: sumMoney((r) => r.advancesDue),
      netPayable: sumMoney((r) => r.netPayable),
      withoutSchedule: rows.filter((r) => !r.hasOwnSchedule && !r.attendanceExempt).length,
      exempt: rows.filter((r) => r.attendanceExempt).length,
    },
  };
}
