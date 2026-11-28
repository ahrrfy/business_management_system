/* ============================================================================
 * خدمة الإجازات — وحدة الموارد البشرية (server/services/leaveService.ts)
 * طلبات الإجازة (سنوية/مرضية/أمومة/بدون راتب): إنشاء بحالة pending، ثم قرار
 * (موافقة/رفض). عند الموافقة على إجازة مدفوعة تُخصَم من رصيد الموظف المناسب
 * (سنوية → annualLeaveBalance، مرضية → sickLeaveBalance) بقصّ عند الصفر؛ الأمومة
 * مدفوعة بلا رصيد محدّد فلا خصم، و«بدون راتب» لا تمسّ أي رصيد. كل تغيير قرارٍ
 * (تحديث الحالة + خصم الرصيد) داخل معاملة ذرّية واحدة.
 * ========================================================================== */
import {
  and,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  lte,
  ne,
  sql,
} from "drizzle-orm";
import {
  fullEmployeeName,
  getScheduleWorkingDates,
  leaveTypeIsPaid,
  type HrWorkSchedule,
} from "@shared/hr";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import {
  attendance,
  employees,
  hrAttendancePunches,
  leaveRequests,
  payrollRuns,
  users,
} from "../../drizzle/schema";
import { refoldMonthFingerprintAttendance } from "./hrDevices/attendanceFold";
import type { Tx } from "../db";
import { requireDb, withTx, type Actor } from "./tx";
import { extractInsertId } from "../lib/insertId";
import { assertPeriodOpen } from "./periodLockService";
import { actorSuffix } from "@shared/notificationActorLabel";
import { createAppNotification } from "./appNotificationService";
import { autoDecideForActiveOwner } from "./approval/ownerAutoDecision";
import { withIdempotency } from "./idempotency";
import Decimal from "decimal.js";
import { money, round2 } from "./money";

export function getLeaveWorkingDates(
  from: string,
  to: string,
  schedule?: HrWorkSchedule | null,
): string[] {
  return getScheduleWorkingDates(from, to, schedule);
}

export function workingDaysInclusive(
  from: string,
  to: string,
  schedule?: HrWorkSchedule | null,
): number {
  return getLeaveWorkingDates(from, to, schedule).length;
}

export const daysInclusive = workingDaysInclusive;

function nextDayIso(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

function monthsCoveringRange(from: string, to: string): string[] {
  const startMonth = String(from).slice(0, 7);
  const endMonth = String(to).slice(0, 7);
  if (!startMonth || !endMonth || endMonth < startMonth) return [];
  const out: string[] = [];
  let [y, m] = startMonth.split("-").map(Number);
  for (let i = 0; i < 24; i++) {
    const cur = `${y}-${String(m).padStart(2, "0")}`;
    out.push(cur);
    if (cur >= endMonth) break;
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

export interface LeaveFilters {
  employeeId?: number;
  status?: "pending" | "approved" | "rejected";
  type?: string;
  /**
   * عزل الفرع (قرار المالك ١٢/٨): `null` = عبورٌ (أدمن/مالك)، ورقمٌ = فرعُه المُسنَد وحده.
   * يُحقَن من `ctx.scopedBranchId`، ولا تشتقّه الخدمة من `ctx`.
   *
   * كانت وحدة الإجازات — كأختها الحضور — بلا أيّ حاجز فرع (تدقيق ١٧/٨). والإجازة **كتابةٌ
   * ماليّة**: المدفوعة يومُ دوامٍ كامل وغيرُ المدفوعة خصمٌ، وكلتاهما تدخلان `computeAttendancePay`.
   */
  scopedBranchId?: number | null;
}

/** قائمة طلبات الإجازة مع اسم الموظف، الأحدث طلباً أولاً. */
export async function listLeaves(filters?: LeaveFilters) {
  const db = requireDb();
  const conds = [];
  // عزل الفرع: الاستعلام يضمّ `employees` أصلاً، وفرعُ الموظف هو الحاجز.
  if (filters?.scopedBranchId != null) conds.push(eq(employees.branchId, filters.scopedBranchId));
  if (filters?.employeeId)
    conds.push(eq(leaveRequests.employeeId, filters.employeeId));
  if (filters?.status) conds.push(eq(leaveRequests.status, filters.status));
  if (filters?.type) conds.push(eq(leaveRequests.leaveType, filters.type));
  const where = conds.length ? and(...conds) : undefined;

  const rows = await db
    .select({
      ...getTableColumns(leaveRequests),
      employeeUserId: employees.userId,
      workSchedule: employees.workSchedule,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      colorTag: employees.colorTag,
      photoUrl: employees.photoUrl,
      department: employees.department,
      decidedByName: users.name,
    })
    .from(leaveRequests)
    .leftJoin(employees, eq(leaveRequests.employeeId, employees.id))
    .leftJoin(users, eq(leaveRequests.decidedBy, users.id))
    .where(where)
    .orderBy(desc(leaveRequests.requestedAt));

  return rows.map((r) => ({ ...r, employeeName: fullEmployeeName(r) }));
}

export interface LeaveInput {
  employeeId: number;
  /** عزل الفرع: رقمٌ = يُرفَض موظفُ فرعٍ آخر؛ null/غياب = عبورٌ (أدمن/مالك). */
  scopedBranchId?: number | null;
  leaveType: string;
  fromDate: string;
  toDate: string;
  /** قيمة قديمة للتوافق فقط؛ لا تُستخدم. الأيام تُحسب خادميًا من fromDate/toDate. */
  days?: number;
  reason?: string | null;
}

/** Calendar validation belongs at the service boundary too: callers other than
 * the web router must not turn an impossible ISO-looking date into Date.UTC's
 * silently rolled-over day. */
function isRealIsoDay(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function validateLeaveRange(input: LeaveInput): void {
  if (!isRealIsoDay(input.fromDate) || !isRealIsoDay(input.toDate)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ الاجازة غير صالح",
        why: "احد التاريخين المدخلين لا يمثل يوما تقويميا صحيحا بصيغة YYYY-MM-DD",
        doThis: "اختر تاريخ بداية وتاريخ نهاية صحيحين من التقويم",
      }),
    });
  }
  if (input.toDate < input.fromDate) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "نطاق تواريخ الاجازة معكوس",
        why: "تاريخ النهاية يسبق تاريخ البداية في الطلب",
        doThis: "اجعل تاريخ النهاية مساويا لتاريخ البداية او لاحقا له",
      }),
    });
  }
}

async function createLeaveInTx(tx: Tx, input: LeaveInput): Promise<number> {
  const [emp] = await tx
    .select({
      id: employees.id,
      branchId: employees.branchId,
      employmentStatus: employees.employmentStatus,
      workSchedule: employees.workSchedule,
    })
    .from(employees)
    .where(eq(employees.id, input.employeeId))
    .for("update")
    .limit(1);
  if (!emp) throw new Error("الموظف غير موجود");
  if (input.scopedBranchId != null && Number(emp.branchId) !== Number(input.scopedBranchId)) {
    throw new Error("لا يمكن تسجيل اجازة لموظف من فرع آخر");
  }
  if (emp.employmentStatus === "terminated") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا يمكن تسجيل اجازة لموظف منتهي الخدمة",
        why: "حالة التوظيف الحالية للموظف هي منتهي الخدمة ولا تقبل طلبات اجازة جديدة",
        doThis: "اختر موظفا على راس العمل او اعد تفعيل خدمة الموظف رسميا اولا",
      }),
    });
  }
  const empSchedule =
    emp.workSchedule && typeof emp.workSchedule === "object"
      ? (emp.workSchedule as HrWorkSchedule)
      : null;
  const days = workingDaysInclusive(input.fromDate, input.toDate, empSchedule);
  if (days <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "عدد ايام العمل في نطاق الاجازة يساوي صفرا",
        why: "التواريخ المحددة تقع بالكامل في ايام الاستراحة الاسبوعية وفق جدول دوام الموظف",
        doThis: "حدد نطاق تواريخ يضم يوم دوام فعلي واحد على الاقل للموظف",
      }),
    });
  }

  // منع التداخل: لا طلب آخر (قيد الموافقة أو موافق عليه) يتقاطع مع هذه الفترة لنفس الموظف
  // ⇒ يمنع الخصم المزدوج من رصيد الإجازات وحجزاً مكرّراً لنفس الأيام. ضمن نفس tx بعد القفل.
  const [clash] = await tx
    .select({ id: leaveRequests.id })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.employeeId, input.employeeId),
        ne(leaveRequests.status, "rejected"),
        lte(leaveRequests.fromDate, input.toDate),
        gte(leaveRequests.toDate, input.fromDate),
      ),
    )
    .limit(1);
  if (clash)
    throw new Error("توجد إجازة أخرى متداخلة مع هذه الفترة لنفس الموظف");

  const [res] = await tx.insert(leaveRequests).values({
    employeeId: input.employeeId,
    leaveType: input.leaveType,
    paid: leaveTypeIsPaid(input.leaveType),
    fromDate: input.fromDate,
    toDate: input.toDate,
    days,
    status: "pending",
    reason: input.reason?.trim() || null,
  });
  return extractInsertId(res);
}

/** إنشاء طلب إجازة جديد بحالة pending. paid مشتقّ من نوع الإجازة (مصدر الحقيقة @shared/hr).
 *  ذرّي: قفل صفّ الموظف ضمن withTx يُسلسل الطلبات المتزامنة فيُرفض الثاني عبر فحص التداخل
 *  ⇒ يسدّ سباق TOCTOU الذي كان يولّد ازدواج طلب وخصم رصيد مرّتين بعد الموافقة على كليهما. */
export async function createLeave(input: LeaveInput, actor?: Actor) {
  validateLeaveRange(input);
  const id = await withTx((tx) => createLeaveInTx(tx, input));
  if (actor) {
    await autoDecideForActiveOwner(actor, { kind: "hr.leave.decide", id });
  }
  const [created] = await listLeavesByIds(id);
  return created;
}

/**
 * Native self-service leave creation. The caller gets one opaque request key
 * but never chooses an employee, branch, or leave record. The operation is
 * scoped on the server to that employee, so a copied client key cannot replay
 * another employee's result.
 */
export async function createMobileSelfLeave(input: LeaveInput & { clientRequestId: string }) {
  validateLeaveRange(input);
  const result = await withTx((tx) =>
    withIdempotency(
      tx,
      {
        operation: `superapp.leave.request.${input.employeeId}`,
        clientRequestId: input.clientRequestId,
        payload: {
          leaveType: input.leaveType,
          fromDate: input.fromDate,
          toDate: input.toDate,
          reason: input.reason?.trim() || null,
        },
      },
      async () => ({ refId: await createLeaveInTx(tx, input) }),
    ),
  );
  const [leave] = await listLeavesByIds(result.refId);
  if (!leave || Number(leave.employeeId) !== input.employeeId) {
    throw new Error("تعذّر التحقق من طلب الإجازة الشخصي");
  }
  return { leave, idempotent: result.replay };
}

async function listLeavesByIds(id: number) {
  const db = requireDb();
  const rows = await db
    .select({
      ...getTableColumns(leaveRequests),
      employeeUserId: employees.userId,
      workSchedule: employees.workSchedule,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      colorTag: employees.colorTag,
      photoUrl: employees.photoUrl,
      department: employees.department,
      decidedByName: users.name,
    })
    .from(leaveRequests)
    .leftJoin(employees, eq(leaveRequests.employeeId, employees.id))
    .leftJoin(users, eq(leaveRequests.decidedBy, users.id))
    .where(eq(leaveRequests.id, id))
    .limit(1);
  return rows.map((r) => ({ ...r, employeeName: fullEmployeeName(r) }));
}

/**
 * قرار على طلب إجازة معلّق: موافقة أو رفض. ذرّي بالكامل.
 * عند الموافقة على إجازة مدفوعة يُخصَم عدد الأيام من رصيد الموظف المناسب (مقصوص عند الصفر):
 *   - "سنوية" → annualLeaveBalance
 *   - "مرضية" → sickLeaveBalance
 *   - "أمومة" (مدفوعة بلا رصيد محدّد) → لا خصم
 *   - "بدون راتب" (غير مدفوعة) → لا خصم
 * الرفض يضبط الحالة فقط بلا أي مساس بالرصيد.
 */
/**
 * حارس المسيّر المُقفَل — مرآةُ الحارس نفسه في `recordAttendance`.
 * الإجازة مُدخَلٌ ماليّ في المسيّر (بلا راتب تُخصَم، والمدفوعة تستهلك رصيداً)، فاعتمادها
 * أو إلغاؤها بعد اعتماد/دفع مسيّر شهرها يُغيّر أساس حسابٍ مُلتزَمٍ به مالياً بلا أن يُعاد.
 * كان الحارس موجوداً على الحضور وغائباً هنا: إجازة «بلا راتب» تُعتمَد بأثرٍ رجعيّ بعد
 * الدفع فلا تُخصَم **أبداً** — لا في مسيّرها (مقفل) ولا في التالي (شهرٌ آخر).
 */
async function assertNoLockedPayroll(
  tx: Tx,
  fromDate: string,
  toDate: string,
): Promise<void> {
  const [locked] = await tx
    .select({ period: payrollRuns.period, status: payrollRuns.status })
    .from(payrollRuns)
    .where(
      and(
        inArray(payrollRuns.status, ["approved", "paid"]),
        // تداخل الشهر مع مدى الإجازة: أوّل الشهر ≤ نهاية الإجازة، وآخره ≥ بدايتها.
        sql`CONCAT(${payrollRuns.period}, '-01') <= ${toDate}`,
        sql`LAST_DAY(CONCAT(${payrollRuns.period}, '-01')) >= ${fromDate}`,
      ),
    )
    .limit(1);
  if (locked) {
    throw new Error(
      `مسيّر رواتب شهر ${locked.period} ${locked.status === "paid" ? "مدفوع" : "معتمَد"} ويتداخل مع مدّة الإجازة — ألغِ اعتماد المسيّر أولاً ليُعاد حسابه.`,
    );
  }
}

export async function decideLeave(
  id: number,
  decision: "approved" | "rejected",
  actor: { userId: number; scopedBranchId?: number | null; isOwner?: boolean },
) {
  return withTx(async (tx) => {
    const [lv] = await tx
      .select()
      .from(leaveRequests)
      .where(eq(leaveRequests.id, id))
      .for("update")
      .limit(1);
    if (!lv) throw new Error("طلب الإجازة غير موجود");
    if (lv.status !== "pending")
      throw new Error("لا يمكن البتّ إلا في طلب قيد الموافقة");
    // الاعتماد وحده يُغيّر أساس المسيّر؛ الرفض لا أثر ماليّ له فيمرّ دائماً.
    if (decision === "approved") {
      await assertNoLockedPayroll(tx, String(lv.fromDate), String(lv.toDate));
      await assertPeriodOpen(tx, new Date(lv.fromDate));
    }

    // HR-PAY-03 (فصل المهام): لا يجوز للمستخدم البتّ في إجازة موظفٍ مرتبطٍ بحسابه (موافقة ذاتية)
    const [reqEmp] = await tx
      .select({
        userId: employees.userId,
        branchId: employees.branchId,
        workSchedule: employees.workSchedule,
      })
      .from(employees)
      .where(eq(employees.id, lv.employeeId))
      .limit(1);
    // عزل الفرع: البتّ يُغيّر أجرَ الموظف في مسيّر فرعه — لا يبتّ فيه من هو خارج ذلك الفرع.
    // الطلب يُطلَب بمعرّفه، فالرفض صريحٌ لا صامت كي تظهر المحاولة.
    if (actor.scopedBranchId != null && Number(reqEmp?.branchId) !== Number(actor.scopedBranchId)) {
      throw new Error("طلب الإجازة يخصّ موظفاً من فرعٍ آخر — لا صلاحية لك عليه");
    }
    if (!actor.isOwner && reqEmp?.userId != null && Number(reqEmp.userId) === actor.userId) {
      throw new Error(
        "لا يجوز البتّ في إجازتك بنفسك — يلزم مُقرِّر آخر (فصل المهام).",
      );
    }

    if (
      decision === "approved" &&
      lv.paid &&
      (lv.leaveType === "سنوية" || lv.leaveType === "مرضية")
    ) {
      // خصم دقيق بحارس كفاية الرصيد (لا قصّ صامت) ⇒ المخصوم = days بالضبط، فالإلغاء يستردّه بدقّة.
      // الأمومة مدفوعة بلا رصيد محدّد فلا خصم. القفل على صفّ الموظف يمنع السباق.
      const [emp] = await tx
        .select({
          annual: employees.annualLeaveBalance,
          sick: employees.sickLeaveBalance,
        })
        .from(employees)
        .where(eq(employees.id, lv.employeeId))
        .for("update")
        .limit(1);
      if (!emp) throw new Error("الموظف غير موجود");
      const isAnnual = lv.leaveType === "سنوية";
      const current = (isAnnual ? emp.annual : emp.sick) ?? 0;
      if (new Decimal(current).lt(lv.days)) {
        throw new Error(
          `رصيد إجازة ${lv.leaveType} غير كافٍ (المتاح ${current} يوم، المطلوب ${lv.days})`,
        );
      }
      await tx
        .update(employees)
        .set(
          isAnnual
            ? {
                annualLeaveBalance: sql`${employees.annualLeaveBalance} - ${lv.days}`,
              }
            : {
                sickLeaveBalance: sql`${employees.sickLeaveBalance} - ${lv.days}`,
              },
        )
        .where(eq(employees.id, lv.employeeId));
    }

    if (decision === "approved") {
      const leaveBranchId = reqEmp?.branchId ?? actor.scopedBranchId;
      if (leaveBranchId == null) {
        throw new Error("لا يمكن تحديد فرع الموظف لتسجيل الحضور");
      }
      const empSchedule =
        reqEmp?.workSchedule && typeof reqEmp.workSchedule === "object"
          ? (reqEmp.workSchedule as HrWorkSchedule)
          : null;
      const dates = getLeaveWorkingDates(String(lv.fromDate), String(lv.toDate), empSchedule);
      for (const dateStr of dates) {
        const [existing] = await tx
          .select({ id: attendance.id })
          .from(attendance)
          .where(
            and(
              eq(attendance.employeeId, lv.employeeId),
              eq(attendance.attendanceDate, dateStr),
            ),
          )
          .limit(1);

        const values = {
          employeeId: lv.employeeId,
          branchId: leaveBranchId,
          attendanceDate: dateStr,
          status: "LEAVE" as const,
          hours: "0.00",
          hourlyRate: "0.00",
          amount: "0.00",
          source: "leave",
          notes: `إجازة ${lv.leaveType} معتمدة #${lv.id}`,
          needsReview: false,
        };

        if (existing) {
          await tx
            .update(attendance)
            .set(values)
            .where(eq(attendance.id, existing.id));
        } else {
          await tx.insert(attendance).values(values);
        }
      }
    }

    await tx
      .update(leaveRequests)
      .set({ status: decision, decidedBy: actor.userId, decidedAt: new Date() })
      .where(eq(leaveRequests.id, id));
  }).then(async () => (await listLeavesByIds(id))[0] ?? null); // القراءة بعد الـcommit (listLeavesByIds عبر الاتصال العام).
}

/**
 * البتُّ **مع إشعار الموظّف** — المسارُ الواحد الذي يستدعيه راوتر الإجازات وصندوق القرارات معاً.
 *
 * كان الإشعار مكتوباً في `leaveRouter.decide` وحده، فحين صار البتّ ممكناً من صندوق «مطلوب
 * مني الآن» (`decisions.decide` ⇐ `decideLeave` مباشرةً) تحدّث الطلبُ ولم يصل الموظّفَ شيء
 * (Codex على #1004). الإشعارُ best-effort: فشلُه لا يُرجع البتَّ الذي التُزم.
 */
export async function decideLeaveAndNotify(
  id: number,
  decision: "approved" | "rejected",
  actor: { userId: number; scopedBranchId?: number | null; isOwner?: boolean; name?: string | null },
) {
  const lv = await decideLeave(id, decision, actor);
  if (lv?.employeeId) {
    const [employee] = await requireDb()
      .select({ userId: employees.userId })
      .from(employees)
      .where(eq(employees.id, Number(lv.employeeId)))
      .limit(1);
    if (employee?.userId) {
      await createAppNotification({
        userId: Number(employee.userId),
        kind: "LEAVE_STATUS",
        title: decision === "approved" ? "تمت الموافقة على الإجازة" : "تم تحديث طلب الإجازة",
        body: `${lv.leaveType} · ${lv.fromDate} — ${lv.toDate}${actorSuffix(actor.name)}`,
        route: "/my-work?tab=updates",
        eventKey: `leave:${id}:${decision}`,
        entityType: "leaveRequest",
        entityId: id,
      }).catch(() => undefined);
    }
  }
  return lv;
}

/**
 * إلغاء إجازة موافق عليها (ذرّي): تُعاد الحالة إلى rejected وتُستردّ الأيام المخصومة إلى
 * رصيد الموظف المناسب. لأنّ خصم الموافقة دقيق (بحارس كفاية، بلا قصّ) فالاسترداد = days بالضبط.
 * الأمومة/بدون راتب لم تُخصَم فلا تُستردّ. القفل على صفّ الإجازة يمنع الإلغاء المزدوج.
 */
export async function cancelLeave(
  id: number,
  actor: { userId: number; scopedBranchId?: number | null; isOwner?: boolean },
) {
  const committed = await withTx(async (tx) => {
    const [lv] = await tx
      .select()
      .from(leaveRequests)
      .where(eq(leaveRequests.id, id))
      .for("update")
      .limit(1);
    if (!lv) throw new Error("طلب الاجازة غير موجود");
    if (lv.status !== "approved")
      throw new Error("لا يلغى الا طلب اجازة موافق عليه");

    const [reqEmp] = await tx
      .select({ userId: employees.userId, branchId: employees.branchId })
      .from(employees)
      .where(eq(employees.id, lv.employeeId))
      .limit(1);
    if (actor.scopedBranchId != null && Number(reqEmp?.branchId) !== Number(actor.scopedBranchId)) {
      throw new Error("طلب الإجازة يخص موظفا من فرع آخر — لا صلاحية لك عليه");
    }
    if (!actor.isOwner && reqEmp?.userId != null && Number(reqEmp.userId) === actor.userId) {
      throw new Error(
        "لا يجوز إلغاء إجازتك بنفسك — يلزم مقرر آخر (فصل المهام).",
      );
    }
    await assertNoLockedPayroll(tx, String(lv.fromDate), String(lv.toDate));
    await assertPeriodOpen(tx, new Date(lv.fromDate));

    if (lv.paid && lv.leaveType === "سنوية") {
      await tx
        .update(employees)
        .set({
          annualLeaveBalance: sql`${employees.annualLeaveBalance} + ${lv.days}`,
        })
        .where(eq(employees.id, lv.employeeId));
    } else if (lv.paid && lv.leaveType === "مرضية") {
      await tx
        .update(employees)
        .set({
          sickLeaveBalance: sql`${employees.sickLeaveBalance} + ${lv.days}`,
        })
        .where(eq(employees.id, lv.employeeId));
    }

    const fromStr = String(lv.fromDate);
    const toStr = String(lv.toDate);
    await tx
      .delete(attendance)
      .where(
        and(
          eq(attendance.employeeId, lv.employeeId),
          gte(attendance.attendanceDate, fromStr),
          lte(attendance.attendanceDate, toStr),
          eq(attendance.source, "leave"),
        ),
      );

    const punchFrom = `${fromStr} 00:00:00`;
    const punchTo = `${nextDayIso(toStr)} 23:59:59`;
    const existingPunches = await tx
      .select({ id: hrAttendancePunches.id })
      .from(hrAttendancePunches)
      .where(
        and(
          eq(hrAttendancePunches.employeeId, lv.employeeId),
          gte(hrAttendancePunches.punchAt, punchFrom),
          lte(hrAttendancePunches.punchAt, punchTo),
        ),
      )
      .limit(500);
    if (existingPunches.length > 0) {
      await tx
        .update(hrAttendancePunches)
        .set({ processedAt: null, processNote: null })
        .where(inArray(hrAttendancePunches.id, existingPunches.map((p) => Number(p.id))));
    }

    await tx
      .update(leaveRequests)
      .set({
        status: "rejected",
        decidedBy: actor.userId,
        decidedAt: new Date(),
      })
      .where(eq(leaveRequests.id, id));

    return {
      employeeId: Number(lv.employeeId),
      fromDate: fromStr,
      toDate: toStr,
      hasPunches: existingPunches.length > 0,
    };
  });

  if (committed.hasPunches) {
    for (const period of monthsCoveringRange(committed.fromDate, committed.toDate)) {
      await refoldMonthFingerprintAttendance(period, {
        employeeId: committed.employeeId,
        scopedBranchId: actor.scopedBranchId,
      }).catch(() => undefined);
    }
  }

  return (await listLeavesByIds(id))[0] ?? null;
}

export async function cancelOrWithdrawLeave(
  id: number,
  actor: { userId: number; scopedBranchId?: number | null; isOwner?: boolean },
) {
  const db = requireDb();
  const [lv] = await db
    .select({
      id: leaveRequests.id,
      employeeId: leaveRequests.employeeId,
      status: leaveRequests.status,
      userId: employees.userId,
      branchId: employees.branchId,
    })
    .from(leaveRequests)
    .leftJoin(employees, eq(leaveRequests.employeeId, employees.id))
    .where(eq(leaveRequests.id, id))
    .limit(1);
  if (
    lv &&
    lv.status === "pending" &&
    lv.userId != null &&
    Number(lv.userId) === actor.userId &&
    (actor.scopedBranchId == null || Number(lv.branchId) === Number(actor.scopedBranchId))
  ) {
    return withdrawPendingLeave(id, Number(lv.employeeId));
  }
  return cancelLeave(id, actor);
}

async function withdrawPendingLeaveInTx(tx: Tx, id: number, employeeId: number): Promise<number> {
  const [leave] = await tx
    .select()
    .from(leaveRequests)
    .where(eq(leaveRequests.id, id))
    .for("update")
    .limit(1);
  if (!leave || Number(leave.employeeId) !== employeeId) {
    throw new Error("طلب الإجازة غير موجود");
  }
  if (leave.status !== "pending") {
    throw new Error("يمكن سحب الطلب قبل البتّ فيه فقط");
  }
  await tx
    .update(leaveRequests)
    .set({ status: "rejected", decidedAt: new Date() })
    .where(eq(leaveRequests.id, id));
  return id;
}

/** يسمح للموظف بسحب طلبه المعلّق فقط؛ القرارات المعتمدة تبقى ضمن مسار الموارد البشرية. */
export async function withdrawPendingLeave(id: number, employeeId: number) {
  const leaveId = await withTx((tx) => withdrawPendingLeaveInTx(tx, id, employeeId));
  return (await listLeavesByIds(leaveId))[0] ?? null;
}

/**
 * Mobile withdrawal has no leave identifier in its contract. It can only
 * withdraw the authenticated employee's newest still-pending request, and a
 * stable client key turns a lost response into a verified replay rather than
 * a second state transition.
 */
export async function withdrawLatestMobileSelfLeave(input: {
  employeeId: number;
  clientRequestId: string;
}) {
  const result = await withTx((tx) =>
    withIdempotency(
      tx,
      {
        operation: `superapp.leave.withdraw.${input.employeeId}`,
        clientRequestId: input.clientRequestId,
        payload: { action: "withdraw-latest-pending" },
      },
      async () => {
        const [pending] = await tx
          .select({ id: leaveRequests.id })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.employeeId, input.employeeId),
              eq(leaveRequests.status, "pending"),
            ),
          )
          .orderBy(desc(leaveRequests.requestedAt), desc(leaveRequests.id))
          .for("update")
          .limit(1);
        if (!pending) throw new Error("لا يوجد طلب إجازة معلّق لسحبه");
        return {
          refId: await withdrawPendingLeaveInTx(tx, Number(pending.id), input.employeeId),
        };
      },
    ),
  );
  const [leave] = await listLeavesByIds(result.refId);
  if (!leave || Number(leave.employeeId) !== input.employeeId) {
    throw new Error("تعذّر التحقق من طلب الإجازة الشخصي");
  }
  return { leave, idempotent: result.replay };
}

/** أرصدة الإجازات لكل موظف على رأس العمل: {id, name, annualLeaveBalance, sickLeaveBalance, department}. */
export async function balances(scopedBranchId?: number | null) {
  const db = requireDb();
  const rows = await db
    .select({
      id: employees.id,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      position: employees.position,
      employmentStatus: employees.employmentStatus,
      workSchedule: employees.workSchedule,
      colorTag: employees.colorTag,
      photoUrl: employees.photoUrl,
      department: employees.department,
      annualLeaveBalance: employees.annualLeaveBalance,
      sickLeaveBalance: employees.sickLeaveBalance,
    })
    .from(employees)
    .where(
      and(
        eq(employees.isActive, true),
        inArray(employees.employmentStatus, ["active", "leave"]),
        scopedBranchId != null ? eq(employees.branchId, scopedBranchId) : undefined,
      ),
    )
    .orderBy(employees.firstName);

  return rows.map((r) => ({
    id: r.id,
    name: fullEmployeeName(r),
    position: r.position,
    employmentStatus: r.employmentStatus,
    workSchedule:
      r.workSchedule && typeof r.workSchedule === "object"
        ? (r.workSchedule as HrWorkSchedule)
        : null,
    colorTag: r.colorTag,
    photoUrl: r.photoUrl,
    department: r.department,
    annualLeaveBalance: Number(r.annualLeaveBalance ?? 0),
    sickLeaveBalance: Number(r.sickLeaveBalance ?? 0),
  }));
}

/**
 * احتساب بدل الإجازات السنوية غير المستعملة بموجب المادة 77 من قانون العمل العراقي رقم 37 لسنة 2015.
 * يستحق العامل أجراً عن أيام الإجازة السنوية التي لم يستعملها عند انتهاء خدمته.
 * الأجر اليومي = (الراتب الأساس + البدلات) ÷ 30
 * بدل الإجازة = الأجر اليومي × رصيد الإجازات السنوية المتبقية.
 */
export function calculateLeaveEncashment(employee: {
  salary?: string | number | null;
  allowances?: string | number | null;
  annualLeaveBalance?: string | number | null;
}): {
  dailyWage: Decimal;
  unusedDays: number;
  encashmentAmount: Decimal;
} {
  const salary = money(employee.salary ?? 0);
  const allowances = money(employee.allowances ?? 0);
  const grossMonthly = salary.plus(allowances);
  const dailyWage = round2(grossMonthly.div(30));
  const balance = Decimal.max(0, new Decimal(employee.annualLeaveBalance ?? 0));
  const unusedDays = balance.toNumber();
  const encashmentAmount = round2(dailyWage.times(balance));

  return {
    dailyWage,
    unusedDays,
    encashmentAmount,
  };
}

/**
 * استعلام واحتساب بدل الإجازات السنوية لموظف مع عزل الفرع بموجب المادة 77 من قانون العمل العراقي رقم 37 لسنة 2015.
 */
export async function getLeaveEncashmentPreview(
  employeeId: number,
  scopedBranchId?: number | null,
) {
  const db = requireDb();
  const [emp] = await db
    .select({
      id: employees.id,
      branchId: employees.branchId,
      salary: employees.salary,
      allowances: employees.allowances,
      annualLeaveBalance: employees.annualLeaveBalance,
    })
    .from(employees)
    .where(eq(employees.id, employeeId))
    .limit(1);

  if (!emp || (scopedBranchId != null && emp.branchId !== scopedBranchId)) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر احتساب تعويض الإجازات",
        why: "الموظف المطلوب غير مسجّل في قاعدة البيانات أو غير تابع للفرع المصرّح به",
        doThis: "تحقّق من معرّف الموظف أو أعد فتح بطاقة الموظف من القائمة",
      }),
    });
  }

  const calc = calculateLeaveEncashment(emp);
  return {
    dailyWage: calc.dailyWage.toFixed(2),
    unusedDays: calc.unusedDays,
    encashmentAmount: calc.encashmentAmount.toFixed(2),
  };
}
