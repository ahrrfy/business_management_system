/* ============================================================================
 * خدمة الترقيات وإنهاء الخدمات — وحدة الموارد البشرية (server/services/promotionService.ts)
 * - الترقيات: تُنشأ بحالة pending؛ اعتمادها (داخل withTx) يحدّث مسمّى/راتب الموظف.
 * - إنهاء الخدمات: يُنشأ بحالة pending؛ إكماله (داخل withTx) يضع الموظف «منتهي الخدمة»،
 *   يعطّل حسابه ويبطل جلساته، يحرّر ربط جهاز الحضور، ويُنشئ سند التسوية المعلّق ذرّياً.
 * المبالغ كلها عبر money.ts (toDbMoney). الكتابات متعددة الأطراف داخل withTx.
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import { fullEmployeeName } from "@shared/hr";
import type { Tx } from "../db";
import { baghdadToday, todayUtcDate } from "./businessDay";
import {
  auditLogs,
  employeeAdvances,
  employeePromotions,
  employees,
  employeeTerminations,
  hrDeviceUsers,
  payrollAccountingEvents,
  payrollItems,
  payrollRuns,
  productPhotographyLocks,
  shifts,
  userSessions,
  users,
} from "../../drizzle/schema";
import { invalidateAuthSessionCache } from "../auth/sessionCacheHooks";
import { evictUserRealtimeStreams } from "../realtime";
import { logAuditTx } from "./auditService";
import { openShiftIdTx } from "./shiftService";
import { readOpenPenaltiesForTerminationTx } from "./payroll/penaltyAllocations";
import { enqueuePostCommit, requireDb, withTx, type Actor } from "./tx";
import { resolveApprovalActor } from "./approval/ownerGate";
import { extractInsertId } from "../lib/insertId";
import Decimal from "decimal.js";
import { money, round2, toDbMoney } from "./money";
import { getEmployeeStatement } from "./hr/employeeStatement";
import { lockCashSourceForUpdate, type LockedCashSource } from "./cash/cashAvailability";
import { lockBranchMonthCloseGate } from "./reports/monthCloseGate";
import {
  createSystemPaymentRequestTx,
  type PrelockedVoucherContext,
} from "./voucher/create";
import {
  wageProfileColumns,
  wageProfileOf,
  type WageProfile,
} from "./hr/wageProfile";
import { type CompanyBranchScope, companyBranchScope } from "./companyBranchScope";
import { assertCanDisablePrivilegedUser } from "./userAdminPolicy";
import { appErrorMessage } from "@shared/errors";
import { getEmployeeClearance } from "./hr/offboarding";
import {
  assertNotSelfBeneficiary,
  resolveSelfDealingActorTx,
} from "./hr/selfDealingGuard";
import {
  assertTerminationPaymentMethod,
  isCommissionClawbackAdvanceMapTx,
  normalizeTerminationBreakdown,
  recognizeTerminationSettlementTx,
  reissueTerminationPayment,
  reverseTerminationPayment,
  reverseTerminationRecognition,
  type ExcessDebtHandling,
  type TerminationBreakdownInput,
} from "./terminationSettlementService";

export {
  reissueTerminationPayment,
  reverseTerminationPayment,
  reverseTerminationRecognition,
};

/** يحتفظ بـnull الحقيقي للفرع حتى يفشل غير الأدمن بلا فرع مغلقاً، ولا يسقط صامتاً إلى الفرع 1. */
export type PromotionActor = Omit<Actor, "branchId"> & {
  branchId: number | null;
};

/* ===== الترقيات ===== */

/** استعلام الترقيات (مع اسم الموظف) — بمعرّف لصفّ واحد أو بلا معرّف للقائمة كاملةً.
 *  يلغي نمط «اجلب الكل ثم find» (N+1) في getPromotion. */
async function promotionRows(actor: PromotionActor, id?: number) {
  const db = requireDb();
  const scope = companyBranchScope(actor);
  const branchPredicate =
    scope.branchId == null ? undefined : eq(employees.branchId, scope.branchId);
  const base = db
    .select({
      id: employeePromotions.id,
      employeeId: employeePromotions.employeeId,
      fromTitle: employeePromotions.fromTitle,
      toTitle: employeePromotions.toTitle,
      fromSalary: employeePromotions.fromSalary,
      toSalary: employeePromotions.toSalary,
      effectiveDate: employeePromotions.effectiveDate,
      reason: employeePromotions.reason,
      status: employeePromotions.status,
      createdAt: employeePromotions.createdAt,
      createdBy: employeePromotions.createdBy,
      approvedAt: employeePromotions.approvedAt,
      approvedBy: employeePromotions.approvedBy,
      // حزمة الأجر (0143) — تُعرَض للمعتمِد ليرى ما سيتغيّر فعلاً قبل الاعتماد.
      fromWage: employeePromotions.fromWage,
      toWage: employeePromotions.toWage,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      colorTag: employees.colorTag,
      photoUrl: employees.photoUrl,
    })
    .from(employeePromotions)
    .leftJoin(employees, eq(employeePromotions.employeeId, employees.id));
  const rows =
    id != null
      ? await base
          .where(and(eq(employeePromotions.id, id), branchPredicate))
          .limit(1)
      : branchPredicate
        ? await base.where(branchPredicate).orderBy(desc(employeePromotions.id))
        : await base.orderBy(desc(employeePromotions.id));
  return rows.map((r) => ({ ...r, employeeName: fullEmployeeName(r) }));
}

export async function listPromotions(actor: PromotionActor) {
  return promotionRows(actor);
}

/**
 * رقعةُ حزمة الأجر المطلوبة (0143) — أيّ مجموعةٍ جزئية من الحقول الحاملة للأجر.
 * ما لا يُمرَّر يُؤخذ من حالة الموظف وقت الإنشاء، فتُخزَّن **بصمةٌ هدفٌ كاملة**
 * (`toWage`) لا رقعةٌ تحتاج دمجاً لاحقاً بحالةٍ قد تكون تغيّرت قبل الاعتماد.
 */
export interface WagePatchInput {
  payType?: "monthly" | "hourly";
  salary?: string | null;
  allowances?: string | null;
  attendanceExempt?: boolean;
  dayRates?: Record<string, number> | null;
  workSchedule?: Record<string, { hours: number; rate?: number | null }> | null;
}

export interface PromotionInput {
  employeeId: number;
  /** يُترك فارغاً في تغييرٍ أجريٍّ بحت ⇒ يبقى المسمّى الحالي. */
  toTitle?: string | null;
  fromTitle?: string | null;
  fromSalary?: string | null;
  toSalary?: string | null;
  effectiveDate: string;
  reason?: string | null;
  /** حزمة الأجر الجديدة — غيابها يُبقي السلوك القديم (المسمّى والراتب وحدهما). */
  wage?: WagePatchInput | null;
}

/** يحذف المفاتيح غير المُمرَّرة حتى لا يطمس الانتشارُ (`spread`) قيمةَ الموظف بـundefined. */
function definedOnly<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}

export async function createPromotion(
  input: PromotionInput,
  actor: PromotionActor,
) {
  const scope = companyBranchScope(actor);
  const newId = await withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    const resolvedActor = await resolveApprovalActor(tx, {
      ...actor,
      branchId: actor.branchId ?? 0,
    });
    const [emp] = await tx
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
      .for("update")
      .limit(1);
    if (!emp)
      throw new TRPCError({ code: "NOT_FOUND", message: "الموظف غير موجود" });
    assertNotSelfBeneficiary(verifiedActor, emp.userId, {
      what: "غير مصرّح بإنشاء ترقية لنفسك",
      why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر إنشاء طلب ترقية أو تعديل أجر لملفك الوظيفي بنفسك لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مسؤول مخوّل آخر إنشاء طلب الترقية",
    });

    // لقطة الحالة الحالية افتراضياً إن لم يمررها المستخدم.
    const fromTitle = input.fromTitle?.trim() || emp.position || null;
    const fromSalary =
      input.fromSalary != null && input.fromSalary !== ""
        ? toDbMoney(input.fromSalary)
        : (emp.salary ?? null);

    /*
     * حزمة الأجر (0143): الرقعة تُدمَج فوق بصمة الموظف الحالية ثمّ تُطبَّع، فيُخزَّن الهدف
     * كاملاً. `toSalary` يبقى عموداً مستقلاً (تعتمده الشاشة والتقرير والتصدير) ويُشتقّ
     * من الحزمة عند وجودها ⇒ مصدرُ تطبيقٍ واحدٌ لا اثنان متعارضان.
     */
    const fromWage = wageProfileOf(emp);
    const toWage = input.wage
      ? wageProfileOf({ ...emp, ...definedOnly(input.wage) })
      : null;

    const toSalaryCandidate = toWage
      ? toWage.salary
      : input.toSalary != null && input.toSalary !== ""
        ? toDbMoney(input.toSalary)
        : null;

    // حارس منع التكرار المتداخل (مع الإبقاء على ميزة ل٩: السماح بطلبين معلّقين متزامنين لحقول منفصلة كالراتب مقابل الجدول أو المسمّى)
    const promotionChangedFields = (row: {
      fromTitle?: string | null;
      toTitle?: string | null;
      fromSalary?: string | null;
      toSalary?: string | null;
      fromWage?: unknown;
      toWage?: unknown;
    }): Set<string> => {
      const fields = new Set<string>();
      const ft = (row.fromTitle ?? "").trim();
      const tt = (row.toTitle ?? "").trim();
      if (tt && tt !== ft) fields.add("position");
      const fw = (row.fromWage ?? null) as Record<string, unknown> | null;
      const tw = (row.toWage ?? null) as Record<string, unknown> | null;
      if (fw && tw) {
        for (const k of [
          "payType",
          "salary",
          "allowances",
          "workSchedule",
          "dayRates",
          "attendanceExempt",
        ]) {
          if (JSON.stringify(fw[k] ?? null) !== JSON.stringify(tw[k] ?? null)) {
            fields.add(k);
          }
        }
      } else if (
        row.toSalary != null &&
        String(row.toSalary) !== String(row.fromSalary ?? "")
      ) {
        fields.add("salary");
      }
      return fields;
    };

    const incomingChanged = promotionChangedFields({
      fromTitle,
      toTitle: input.toTitle?.trim() || emp.position?.trim() || "",
      fromSalary,
      toSalary: toSalaryCandidate,
      fromWage: toWage || toSalaryCandidate != null ? fromWage : null,
      toWage,
    });
    const pendingPromos = await tx
      .select({
        id: employeePromotions.id,
        effectiveDate: employeePromotions.effectiveDate,
        fromTitle: employeePromotions.fromTitle,
        toTitle: employeePromotions.toTitle,
        fromSalary: employeePromotions.fromSalary,
        toSalary: employeePromotions.toSalary,
        fromWage: employeePromotions.fromWage,
        toWage: employeePromotions.toWage,
      })
      .from(employeePromotions)
      .where(
        and(
          eq(employeePromotions.employeeId, input.employeeId),
          eq(employeePromotions.status, "pending"),
        ),
      )
      .for("update");
    const existingPendingPromo = pendingPromos.find((p) => {
      const prevChanged = promotionChangedFields(p);
      if (prevChanged.size === 0 || incomingChanged.size === 0) return true;
      for (const f of Array.from(incomingChanged)) {
        if (prevChanged.has(f)) return true;
      }
      return false;
    });
    if (existingPendingPromo) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "يوجد طلب ترقية أو تعديل أجر معلّق بالفعل لهذا الموظف",
          why: `الطلب المعلّق #${existingPendingPromo.id} (تاريخ السريان ${existingPendingPromo.effectiveDate}) يمسّ الحقول نفسها وما زال بانتظار البتّ`,
          doThis: "اعتمد الطلب المعلّق الحالي أو ألغِه من شاشة الترقيات قبل إنشاء طلب جديد",
        }),
      });
    }

    /*
     * حارس سعر الساعيّ المؤجَّل (مراجعة Codex P1 على PR #449): أجرُ الموظف الساعيّ
     * **يُجمَّد في صفّ الحضور وقت تسجيله** (`recordAttendance` يكتب hourlyRate وamount)،
     * والمسيّر يجمع تلك المبالغ المخزّنة. أمّا الترقيات المؤجَّلة فتُطبَّق داخل توليد
     * المسيّر — أي **بعد** أن سُجّل حضورُ الشهر كلِّه بالسعر القديم. فتاريخُ سريانٍ
     * مستقبليٌّ على أسعار الساعات كان يَعِد بزيادةٍ لا تصل: أيامُ الشهر تُدفع بالقديم
     * والجديد يبدأ عملياً من الشهر التالي — خطأٌ صامتٌ في اتجاه بخس الأجر.
     * (الراتب/البدلات/الجدول/الإعفاء تُحتسب وقت التوليد ⇒ التأجيل يعمل لها بصحّة.)
     */
    if (
      toWage &&
      toWage.payType === "hourly" &&
      input.effectiveDate > baghdadToday()
    ) {
      const ratesChanged =
        JSON.stringify(fromWage.dayRates) !== JSON.stringify(toWage.dayRates);
      if (ratesChanged || fromWage.payType !== toWage.payType) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "أسعار ساعات الموظف الساعيّ لا تقبل تاريخ سريانٍ مستقبليّ: أجرُ كلّ يومٍ يُثبَّت في سجلّ الحضور لحظة تسجيله، " +
            "فالتأجيل يعني دفعَ الشهر كلِّه بالسعر القديم. اجعل تاريخ السريان اليوم أو أنشئ الطلب حين يحين موعده.",
        });
      }
    }

    const toSalary = toWage
      ? toWage.salary
      : input.toSalary != null && input.toSalary !== ""
        ? toDbMoney(input.toSalary)
        : null;

    const [res] = await tx.insert(employeePromotions).values({
      employeeId: input.employeeId,
      fromTitle,
      // مسمّى فارغ = «لا تغيير في المسمّى» (تغييرٌ أجريٌّ بحت) — والتطبيق يتخطّى عمود
      // `position` حينها بدل أن يكتب فيه نصّاً بديلاً يصير مسمّى الموظف الفعليّ.
      toTitle: input.toTitle?.trim() || emp.position?.trim() || "",
      fromSalary,
      toSalary,
      effectiveDate: input.effectiveDate,
      reason: input.reason?.trim() || null,
      status: "pending",
      // SOD (تدقيق ١٧/٧): نُثبّت المُنشئ لفرض «المعتمِد ≠ المُنشئ» عند الاعتماد.
      createdBy: actor.userId,
      fromWage: toWage || toSalary != null ? fromWage : null,
      toWage,
    });
    const insertedId = extractInsertId(res);
    if (resolvedActor.isOwner) {
      await approvePromotionInTx(
        tx,
        insertedId,
        { ...actor, isOwner: true, role: "admin" },
        scope,
      );
    }
    return insertedId;
  });
  return getPromotion(newId, actor);
}

async function getPromotion(id: number, actor: PromotionActor) {
  return (await promotionRows(actor, id))[0] ?? null;
}

async function approvePromotionInTx(
  tx: Tx,
  id: number,
  actor: PromotionActor,
  scope: CompanyBranchScope,
): Promise<number> {
  const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
  const [probe] = await tx
    .select({
      id: employeePromotions.id,
      employeeId: employeePromotions.employeeId,
    })
    .from(employeePromotions)
    .where(eq(employeePromotions.id, id))
    .limit(1);
  if (!probe)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "سجل الترقية غير موجود",
    });

  // ترتيب الأقفال الصارم: employees FOR UPDATE قبل employeePromotions FOR UPDATE،
  // وفحص الفرع يسبق أيّ كشفٍ لحالة السجل حتى لا يتحول المعرّف إلى مسبار IDOR.
  const [emp] = await tx
    .select({
      employmentStatus: employees.employmentStatus,
      userId: employees.userId,
    })
    .from(employees)
    .where(
      and(
        eq(employees.id, probe.employeeId),
        scope.branchId == null
          ? undefined
          : eq(employees.branchId, scope.branchId),
      ),
    )
    .for("update")
    .limit(1);
  if (!emp)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "سجل الترقية غير موجود",
    });
  assertNotSelfBeneficiary(verifiedActor, emp.userId, {
    what: "غير مصرّح باعتماد ترقيتك بنفسك",
    why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر اعتماد ترقية أو تعديل أجر يخصّك شخصياً لغير المالك النشط",
    doThis: "اطلب من مالك النظام أو مدير مخوّل مستقل مراجعة واعتماد الترقية",
  });

  const [p] = await tx
    .select()
    .from(employeePromotions)
    .where(eq(employeePromotions.id, id))
    .for("update")
    .limit(1);
  if (!p || Number(p.employeeId) !== Number(probe.employeeId))
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "سجل الترقية غير موجود",
    });
  if (p.status !== "pending") {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "لا يمكن اعتماد هذا القرار الوظيفي",
        why: `حالة القرار الحالية هي (${p.status}) ولا يُعتمد إلا القرار المعلّق (pending)`,
        doThis: "أنشئ قرار ترقية جديداً إذا رغبت بتعديل راتب أو منصب الموظف",
      }),
    });
  }

  // فصل المهام: المعتمِد ≠ المُنشئ، والاستثناء الوحيد لمالك النظام النشط (isOwner === true).
  if (
    !verifiedActor.isOwner &&
    p.createdBy != null &&
    Number(p.createdBy) === actor.userId
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "لا يجوز اعتماد ترقية أنشأتها بنفسك — يلزم مديرٌ آخر (فصل المهام).",
    });
  }

  // حارس حالة الموظف: لا تُعتمد ترقية موظف منتهي الخدمة.
  if (emp.employmentStatus === "terminated") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا يمكن اعتماد ترقية لموظف منتهي الخدمة",
        why: "حالة الموظف الحالية هي منتهي الخدمة (terminated)",
        doThis: "ألغِ طلب الترقية المعلّق أو راجع سجل إنهاء خدمة الموظف",
      }),
    });
  }

  // effectiveDate (تدقيق ١٧/٧): كان يطبّق الراتب فوراً متجاهلاً تاريخاً مستقبلياً. الآن نطبّقه على
  // الموظف فقط إن حان التاريخ (≤ اليوم UTC)؛ وإلا نعتمد الترقية ونؤجّل التطبيق (appliedAt=null)
  // فتُطبَّق تلقائياً عند بلوغ تاريخها ضمن كنسة توليد الرواتب (applyDuePromotions).
  const due = p.effectiveDate <= baghdadToday();
  await tx
    .update(employeePromotions)
    .set({
      status: "approved",
      approvedAt: new Date(),
      approvedBy: actor.userId,
      appliedAt: due ? new Date() : null,
    })
    .where(eq(employeePromotions.id, id));

  if (due) await applyPromotionToEmployee(tx, p);

  return id;
}

/**
 * اعتماد الترقية (ذرّي): تُضبط الحالة approved (+ approvedAt/approvedBy)
 * ويُحدَّث الموظف: position = toTitle، salary = toSalary (إن وُجد).
 */
export async function approvePromotion(id: number, actor: PromotionActor) {
  const scope = companyBranchScope(actor);
  return withTx((tx) => approvePromotionInTx(tx, id, actor, scope));
}

/** إلغاء طلب ترقية معلق ("pending") قبل اعتماده. */
export async function cancelPromotion(
  id: number,
  actor: PromotionActor,
  reason?: string | null,
) {
  const scope = companyBranchScope(actor);
  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    // ترتيب الأقفال §1: استكشاف غير قافل ثم employees FOR UPDATE ثم employeePromotions FOR UPDATE
    const [probe] = await tx
      .select({
        id: employeePromotions.id,
        employeeId: employeePromotions.employeeId,
      })
      .from(employeePromotions)
      .where(eq(employeePromotions.id, id))
      .limit(1);
    if (!probe) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء طلب الترقية",
          why: "سجل الترقية المطلوب غير موجود",
          doThis: "حدّث القائمة وتحقّق من الطلب قبل إعادة المحاولة",
        }),
      });
    }
    const [emp] = await tx
      .select({
        userId: employees.userId,
      })
      .from(employees)
      .where(
        and(
          eq(employees.id, probe.employeeId),
          scope.branchId == null
            ? undefined
            : eq(employees.branchId, scope.branchId),
        ),
      )
      .for("update")
      .limit(1);
    if (!emp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء طلب الترقية",
          why: "الموظف المرتبط بالترقية خارج نطاق الفرع المصرّح به أو غير موجود",
          doThis: "تحقّق من صلاحيات الفرع وحدّث الصفحة",
        }),
      });
    }
    assertNotSelfBeneficiary(verifiedActor, emp.userId, {
      what: "غير مصرّح بإلغاء طلب ترقيتك بنفسك",
      why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر تعديل طلب ترقية يخصّك شخصياً لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مدير مخوّل آخر تنفيذ الإلغاء",
    });
    const [p] = await tx
      .select()
      .from(employeePromotions)
      .where(eq(employeePromotions.id, id))
      .for("update")
      .limit(1);
    if (!p || Number(p.employeeId) !== Number(probe.employeeId)) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء طلب الترقية",
          why: "سجل الترقية المطلوب غير موجود",
          doThis: "حدّث القائمة وتحقّق من الطلب قبل إعادة المحاولة",
        }),
      });
    }
    if (p.status !== "pending") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إلغاء طلب الترقية",
          why: `حالة الترقية الحالية هي (${p.status}) ولا يُلغى إلا الطلب المعلّق`,
          doThis: "يمكن إلغاء طلبات الترقية المعلقة فقط قبل اعتمادها",
        }),
      });
    }

    const cancelReason = reason?.trim().slice(0, 255) || "إلغاء طلب الترقية المعلق";
    await tx
      .update(employeePromotions)
      .set({
        status: "cancelled",
        cancelledBy: actor.userId,
        cancelledAt: new Date(),
        cancelReason,
      })
      .where(eq(employeePromotions.id, id));

    return { id, status: "cancelled" as const };
  });
}

/** رفض طلب ترقية معلق ("pending") من مراجع مستقل وفق Maker-Checker. */
export async function rejectPromotion(
  id: number,
  actor: PromotionActor,
  reason: string,
) {
  const rejectReason = reason?.trim() ?? "";
  if (!rejectReason) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب رفض الترقية مطلوب",
        why: "يتطلّب رفض الترقية توثيق سبب القرار في السجل الإداري",
        doThis: "أدخل سبب الرفض ثم أعد المحاولة",
      }),
    });
  }
  const scope = companyBranchScope(actor);
  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    // ترتيب الأقفال §1: استكشاف غير قافل ثم employees FOR UPDATE ثم employeePromotions FOR UPDATE
    const [probe] = await tx
      .select({
        id: employeePromotions.id,
        employeeId: employeePromotions.employeeId,
      })
      .from(employeePromotions)
      .where(eq(employeePromotions.id, id))
      .limit(1);
    if (!probe) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر رفض طلب الترقية",
          why: "سجل الترقية المطلوب غير موجود",
          doThis: "حدّث القائمة وتحقّق من الطلب",
        }),
      });
    }
    const [emp] = await tx
      .select({
        userId: employees.userId,
      })
      .from(employees)
      .where(
        and(
          eq(employees.id, probe.employeeId),
          scope.branchId == null
            ? undefined
            : eq(employees.branchId, scope.branchId),
        ),
      )
      .for("update")
      .limit(1);
    if (!emp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر رفض طلب الترقية",
          why: "الموظف خارج نطاق الفرع المصرّح به أو غير موجود",
          doThis: "تحقّق من صلاحيات الفرع وحدّث الصفحة",
        }),
      });
    }
    assertNotSelfBeneficiary(verifiedActor, emp.userId, {
      what: "غير مصرّح بالبتّ في طلب ترقيتك بنفسك",
      why: "مبدأ فصل المهام يحظر البتّ في طلب ترقية يخصّك شخصياً لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مدير مخوّل مستقل مراجعة الطلب",
    });
    const [p] = await tx
      .select()
      .from(employeePromotions)
      .where(eq(employeePromotions.id, id))
      .for("update")
      .limit(1);
    if (!p || Number(p.employeeId) !== Number(probe.employeeId)) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر رفض طلب الترقية",
          why: "سجل الترقية المطلوب غير موجود",
          doThis: "حدّث القائمة وتحقّق من الطلب",
        }),
      });
    }
    if (p.status !== "pending") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن رفض طلب الترقية",
          why: `حالة الترقية الحالية هي (${p.status}) وليست قيد المراجعة`,
          doThis: "يمكن رفض طلبات الترقية المعلقة فقط",
        }),
      });
    }
    if (
      !verifiedActor.isOwner &&
      p.createdBy != null &&
      Number(p.createdBy) === actor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح برفض ترقية أنشأتها بنفسك كمراجع",
          why: "مبدأ فصل المهام (Maker-Checker): لا يجوز لمنشئ طلب الترقية البتّ فيه كمراجع مستقل",
          doThis: "استخدم «إلغاء الطلب» لسحب طلبك، أو اطلب من مدير آخر مراجعة القرار",
        }),
      });
    }

    await tx
      .update(employeePromotions)
      .set({
        status: "rejected",
        cancelledBy: actor.userId,
        cancelledAt: new Date(),
        cancelReason: rejectReason.slice(0, 255),
      })
      .where(eq(employeePromotions.id, id));

    return { id, status: "rejected" as const };
  });
}

/**
 * تطبيق ترقيةٍ على سجلّ الموظف — نقطةُ الكتابة **الوحيدة** (الاعتماد الفوريّ والكنسة
 * المؤجَّلة كلاهما يمرّ بها) فلا ينحرف مسارٌ عن الآخر.
 *
 * ⚠️ **يُطبَّق ما تغيّر وحده، لا اللقطة كلّها** (مراجعة Codex P1 على PR #449): `toWage`
 * لقطةٌ كاملةٌ للحالة **وقت الإنشاء**، فكتابتُها بحذافيرها تعني أن طلبَين معلَّقَين على
 * نفس الموظف — أحدهما للراتب والآخر للجدول — يُلغي آخرُهما تطبيقاً ما اعتمده الأوّل
 * صامتاً (فقدُ تحديث). المقارنة بـ`fromWage` تُبقي كلَّ طلبٍ محصوراً في الحقول التي
 * قصدها صاحبُه، فيتراكب الطلبان بلا تدمير؛ وحين يتنازعان على نفس الحقل يفوز الأحدث
 * تطبيقاً (وهو ترتيبٌ صار حتمياً — انظر `applyDuePromotions`).
 * والمسمّى كذلك: يُكتَب فقط إن اختلف عن لقطته، وإلا أعاد طلبُ أجرٍ بحتٌ مسمّى قديماً.
 *
 * والصفوف القديمة (toWage=NULL) تسلك المسار السابق حرفياً بلا أثرٍ رجعيّ.
 */
async function applyPromotionToEmployee(
  tx: Tx,
  p: {
    employeeId: number;
    fromTitle: string | null;
    toTitle: string;
    fromSalary: string | null;
    toSalary: string | null;
    fromWage: unknown;
    toWage: unknown;
  },
): Promise<void> {
  const empPatch: Record<string, unknown> = {};
  // مسمّى فارغ ⇒ لا يُمسّ `position` (طلبُ أجرٍ بحت لموظفٍ بلا مسمّى مُسجَّل).
  if (p.toTitle && p.toTitle !== (p.fromTitle ?? ""))
    empPatch.position = p.toTitle;
  if (p.toWage && typeof p.toWage === "object") {
    const to = wageProfileColumns(p.toWage as WageProfile);
    // `fromWage` مكتوبٌ دائماً مع `toWage` (منذ 0143)؛ وغيابُه احتياطاً ⇒ تطبيقُ الكلّ.
    const from =
      p.fromWage && typeof p.fromWage === "object"
        ? wageProfileColumns(p.fromWage as WageProfile)
        : null;
    for (const key of Object.keys(to) as (keyof typeof to)[]) {
      if (!from || JSON.stringify(to[key]) !== JSON.stringify(from[key]))
        empPatch[key] = to[key];
    }
  } else if (p.toSalary != null) {
    empPatch.salary = toDbMoney(p.toSalary);
  }
  // رقعةٌ فارغة تجعل drizzle يرمي «No values to set» — والحالة ممكنة (طلبٌ اعتُمد ولم
  // يعُد يغيّر شيئاً). لا شيء ليُطبَّق ⇒ تُختَم الترقية مطبَّقةً بلا كتابةٍ على الموظف.
  if (Object.keys(empPatch).length === 0) return;
  await tx
    .update(employees)
    .set(empPatch)
    .where(eq(employees.id, p.employeeId));
}

/**
 * إلغاء وعكس ترقية معتمدة خاطئة قبل اعتماد/دفع مسيّر رواتب شهر السريان (أو بعد إعادة المسيّر لمسودة):
 * يعيد حزمة الأجر والمسمّى الوظيفي التي غيّرتها هذه الترقية إلى حالتها السابقة (fromTitle / fromSalary / fromWage)
 * ويختم سجل الترقية بحالة cancelled مع توثيق السبب.
 */
export async function reverseApprovedPromotion(
  id: number,
  actor: PromotionActor,
  reason: string,
) {
  const revReason = reason?.trim() ?? "";
  if (revReason.length < 3) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب إلغاء الترقية المعتمدة مطلوب",
        why: "يجب توثيق سبب التراجع عن الترقية المعتمدة في السجل الإداري (3 أحرف على الأقل)",
        doThis: "أدخل سبب إلغاء الترقية الخاطئة ثم أعد المحاولة",
      }),
    });
  }
  const scope = companyBranchScope(actor);
  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    const [probe] = await tx
      .select({
        id: employeePromotions.id,
        employeeId: employeePromotions.employeeId,
      })
      .from(employeePromotions)
      .where(eq(employeePromotions.id, id))
      .limit(1);
    if (!probe) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء الترقية",
          why: "سجل الترقية المطلوب غير موجود",
          doThis: "حدّث القائمة وتحقق من الطلب",
        }),
      });
    }
    const [emp] = await tx
      .select({
        id: employees.id,
        userId: employees.userId,
        branchId: employees.branchId,
      })
      .from(employees)
      .where(
        and(
          eq(employees.id, probe.employeeId),
          scope.branchId == null
            ? undefined
            : eq(employees.branchId, scope.branchId),
        ),
      )
      .for("update")
      .limit(1);
    if (!emp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء الترقية",
          why: "الموظف خارج نطاق الفرع المصرّح به أو غير موجود",
          doThis: "تحقق من صلاحيات الفرع وحدّث الصفحة",
        }),
      });
    }
    assertNotSelfBeneficiary(verifiedActor, emp.userId, {
      what: "غير مصرّح بإلغاء ترقيتك المعتمدة بنفسك",
      why: "مبدأ فصل المهام يحظر تعديل حزمة أجرك ذاتياً لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مدير مخوّل مستقل تنفيذ الإلغاء",
    });

    const [p] = await tx
      .select()
      .from(employeePromotions)
      .where(eq(employeePromotions.id, id))
      .for("update")
      .limit(1);
    if (!p || Number(p.employeeId) !== Number(probe.employeeId)) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء الترقية",
          why: "سجل الترقية المطلوب غير موجود أو تغيّر أثناء القفل",
          doThis: "حدّث قائمة الترقيات وأعد المحاولة",
        }),
      });
    }
    if (p.status !== "approved") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن عكس هذه الترقية",
          why: `حالة الترقية الحالية هي (${p.status}) وليست معتمدة`,
          doThis:
            p.status === "pending"
              ? "استخدم «إلغاء الطلب» للطلبات المعلّقة"
              : "هذه الترقية ملغاة أو مرفوضة مسبقاً",
        }),
      });
    }
    if (
      !verifiedActor.isOwner &&
      p.createdBy != null &&
      Number(p.createdBy) === Number(actor.userId)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح بعكس ترقية أنشأتها بنفسك",
          why: "مبدأ فصل المهام يستلزم مراجعاً مستقلاً أو المالك النشط لعكس قرار ترقية معتمد",
          doThis: "اطلب من المالك أو مدير مخوّل مستقل تنفيذ إلغاء الترقية الخاطئة",
        }),
      });
    }

    const effPeriod = String(p.effectiveDate).slice(0, 7);
    const [lockedPayroll] = await tx
      .select({ id: payrollRuns.id, period: payrollRuns.period, status: payrollRuns.status })
      .from(payrollRuns)
      .innerJoin(
        payrollItems,
        and(
          eq(payrollItems.runId, payrollRuns.id),
          eq(payrollItems.revisionNo, payrollRuns.revisionNo),
          eq(payrollItems.employeeId, Number(p.employeeId)),
        ),
      )
      .where(
        and(
          gte(payrollRuns.period, effPeriod),
          inArray(payrollRuns.status, ["approved", "paid"]),
        ),
      )
      .limit(1);
    if (lockedPayroll) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إلغاء الترقية لوجود مسيّر رواتب مقفل بعد تاريخ سريانها",
          why: `مسيّر رواتب شهر ${lockedPayroll.period} بحالة (${lockedPayroll.status === "paid" ? "مدفوع" : "معتمد"}) قد احتُسب على أساس هذه الترقية`,
          doThis: "أعد مسيّر الرواتب إلى مسودة أولاً أو أنشئ قرار تعديل أجر جديد بتاريخ سريان حديث",
        }),
      });
    }

    if (p.appliedAt != null) {
      const [newerApplied] = await tx
        .select({ id: employeePromotions.id, effectiveDate: employeePromotions.effectiveDate })
        .from(employeePromotions)
        .where(
          and(
            eq(employeePromotions.employeeId, p.employeeId),
            eq(employeePromotions.status, "approved"),
            isNotNull(employeePromotions.appliedAt),
            ne(employeePromotions.id, id),
            sql`(${employeePromotions.effectiveDate} > ${p.effectiveDate} OR (${employeePromotions.effectiveDate} = ${p.effectiveDate} AND ${employeePromotions.id} > ${id}))`,
          ),
        )
        .limit(1);
      if (newerApplied) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "توجد ترقية أحدث مطبّقة على الموظف بعد هذه الترقية",
            why: `الترقية #${newerApplied.id} بتاريخ ${newerApplied.effectiveDate} طُبّقت بعد هذه الترقية`,
            doThis: "ألغِ الترقيات الأحدث أولاً بالترتيب العكسي للحفاظ على سلامة سجل الأجر",
          }),
        });
      }

      // استعادة الحالة الأجرية الفعّالة السابقة: نبدأ من لقطة fromWage/fromTitle/fromSalary لهذه الترقية،
      // ثم نعيد تطبيق فروق أي ترقيات معتمدة ومطبّقة سبقتها ولم تُلغَ، حتى لا يطمس عكسُ الترقية الأحدث
      // أثرَ ترقيةٍ سابقة كانت معلّقة وقت إنشاء هذه الترقية ثم اعتُمدت قبلها!
      const priorAppliedPromos = await tx
        .select({
          id: employeePromotions.id,
          fromTitle: employeePromotions.fromTitle,
          toTitle: employeePromotions.toTitle,
          fromSalary: employeePromotions.fromSalary,
          toSalary: employeePromotions.toSalary,
          fromWage: employeePromotions.fromWage,
          toWage: employeePromotions.toWage,
        })
        .from(employeePromotions)
        .where(
          and(
            eq(employeePromotions.employeeId, p.employeeId),
            eq(employeePromotions.status, "approved"),
            isNotNull(employeePromotions.appliedAt),
            ne(employeePromotions.id, id),
          ),
        )
        .orderBy(asc(employeePromotions.effectiveDate), asc(employeePromotions.id));

      let effectivePriorTitle: string | null = p.fromTitle ?? null;
      let effectivePriorSalary: string | null = p.fromSalary ?? null;
      const effectivePriorCols: Record<string, unknown> =
        p.fromWage && typeof p.fromWage === "object"
          ? { ...wageProfileColumns(p.fromWage as WageProfile) }
          : {};

      for (const prev of priorAppliedPromos) {
        if (prev.toTitle && prev.toTitle !== (prev.fromTitle ?? "")) {
          effectivePriorTitle = prev.toTitle;
        }
        if (prev.toWage && typeof prev.toWage === "object") {
          const prevTo = wageProfileColumns(prev.toWage as WageProfile);
          const prevFrom =
            prev.fromWage && typeof prev.fromWage === "object"
              ? wageProfileColumns(prev.fromWage as WageProfile)
              : null;
          for (const key of Object.keys(prevTo) as (keyof typeof prevTo)[]) {
            if (!prevFrom || JSON.stringify(prevTo[key]) !== JSON.stringify(prevFrom[key])) {
              effectivePriorCols[key] = prevTo[key];
            }
          }
          if (prevTo.salary != null) {
            effectivePriorSalary = String(prevTo.salary);
          }
        } else if (prev.toSalary != null) {
          effectivePriorSalary = toDbMoney(prev.toSalary);
          effectivePriorCols.salary = toDbMoney(prev.toSalary);
        }
      }

      const revertPatch: Record<string, unknown> = {};
      if (p.toTitle && p.toTitle !== (p.fromTitle ?? "")) {
        revertPatch.position = effectivePriorTitle;
      }
      if (p.toWage && typeof p.toWage === "object" && p.fromWage && typeof p.fromWage === "object") {
        const to = wageProfileColumns(p.toWage as WageProfile);
        const from = wageProfileColumns(p.fromWage as WageProfile);
        for (const key of Object.keys(to) as (keyof typeof to)[]) {
          if (JSON.stringify(to[key]) !== JSON.stringify(from[key])) {
            revertPatch[key] =
              key in effectivePriorCols ? effectivePriorCols[key] : from[key];
          }
        }
      } else if (p.toSalary != null && effectivePriorSalary != null) {
        revertPatch.salary = toDbMoney(effectivePriorSalary);
      }
      if (Object.keys(revertPatch).length > 0) {
        await tx
          .update(employees)
          .set(revertPatch)
          .where(eq(employees.id, p.employeeId));
      }
    }

    await tx
      .update(employeePromotions)
      .set({
        status: "cancelled",
        cancelledBy: actor.userId,
        cancelledAt: new Date(),
        cancelReason: revReason.slice(0, 255),
        appliedAt: null,
      })
      .where(eq(employeePromotions.id, id));

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: emp.branchId ?? actor.branchId },
      {
        action: "promotion.reverseApproved",
        entityType: "employeePromotion",
        entityId: id,
        oldValue: {
          status: p.status,
          toTitle: p.toTitle,
          toSalary: p.toSalary,
          appliedAt: p.appliedAt,
        },
        newValue: {
          status: "cancelled",
          reason: revReason.slice(0, 255),
          restoredTitle: p.fromTitle,
          restoredSalary: p.fromSalary,
        },
      },
    );

    return { id, status: "cancelled" as const };
  });
}

/**
 * كنسة الترقيات المستحقّة (تدقيق ١٧/٧): تُطبّق كل ترقيةٍ معتمَدةٍ مؤجَّلةٍ (appliedAt=null) بلغ
 * تاريخُها (effectiveDate ≤ asOf) على راتب/مسمّى الموظف، وتَختم appliedAt. تُستدعى داخل معاملة توليد
 * الرواتب (asOf = آخر يوم في فترة المسيّر) قبل قراءة الرواتب ⇒ الترقية تسري في شهرها بلا تدخّل يدويّ.
 */
export async function applyDuePromotions(
  tx: Tx,
  asOf: string,
): Promise<number> {
  const due = await tx
    .select()
    .from(employeePromotions)
    .where(
      and(
        eq(employeePromotions.status, "approved"),
        isNull(employeePromotions.appliedAt),
        lte(employeePromotions.effectiveDate, asOf),
      ),
    )
    // ترتيبٌ حتميّ (مراجعة Codex P1): عند تنازع طلبَين على نفس الحقل يفوز **الأحدث
    // سرياناً ثمّ إنشاءً** — بلا ترتيبٍ كان الفائز رهنَ ترتيب المُحرّك للصفوف.
    .orderBy(employeePromotions.effectiveDate, employeePromotions.id);
  for (const p of due) {
    await applyPromotionToEmployee(tx, p);
    await tx
      .update(employeePromotions)
      .set({ appliedAt: new Date() })
      .where(eq(employeePromotions.id, p.id));
  }
  return due.length;
}

/* ===== إنهاء الخدمات ===== */

/** استعلام إنهاءات الخدمة (مع اسم الموظف) — بمعرّف لصفّ واحد أو بلا معرّف للقائمة كاملةً. */
async function terminationRows(actor: PromotionActor, id?: number, employeeId?: number) {
  const db = requireDb();
  const scope = companyBranchScope(actor);
  const branchPredicate =
    scope.branchId == null ? undefined : eq(employees.branchId, scope.branchId);
  const base = db
    .select({
      id: employeeTerminations.id,
      employeeId: employeeTerminations.employeeId,
      terminationType: employeeTerminations.terminationType,
      lastDay: employeeTerminations.lastDay,
      settlement: employeeTerminations.settlement,
      earnedGrossWages: employeeTerminations.earnedGrossWages,
      wageReductions: employeeTerminations.wageReductions,
      advanceRecovery: employeeTerminations.advanceRecovery,
      penaltyRecovery: employeeTerminations.penaltyRecovery,
      commissionClawbackRecovery:
        employeeTerminations.commissionClawbackRecovery,
      incomeTax: employeeTerminations.incomeTax,
      employeeSocialSecurity: employeeTerminations.employeeSocialSecurity,
      employerSocialSecurity: employeeTerminations.employerSocialSecurity,
      leaveCompensation: employeeTerminations.leaveCompensation,
      noticeCompensation: employeeTerminations.noticeCompensation,
      eosBenefit: employeeTerminations.eosBenefit,
      otherSettlement: employeeTerminations.otherSettlement,
      otherSettlementLabel: employeeTerminations.otherSettlementLabel,
      settlementEvidenceNote: employeeTerminations.settlementEvidenceNote,
      zeroAmountsAttested: employeeTerminations.zeroAmountsAttested,
      settlementPaymentMethod: employeeTerminations.settlementPaymentMethod,
      settlementCashBucket: employeeTerminations.settlementCashBucket,
      settlementShiftId: employeeTerminations.settlementShiftId,
      settlementPaymentReference: employeeTerminations.settlementPaymentReference,
      excessDebtHandling: employeeTerminations.excessDebtHandling,
      excessDebtWaivedAmount: employeeTerminations.excessDebtWaivedAmount,
      settlementSnapshotHash: employeeTerminations.settlementSnapshotHash,
      eosProvisionAvailable: employeeTerminations.eosProvisionAvailable,
      eosProvisionConsumed: employeeTerminations.eosProvisionConsumed,
      eosProvisionReleased: employeeTerminations.eosProvisionReleased,
      eosExpenseRecognized: employeeTerminations.eosExpenseRecognized,
      recognizedAt: employeeTerminations.recognizedAt,
      recognizedBy: employeeTerminations.recognizedBy,
      recognitionEventId: employeeTerminations.recognitionEventId,
      remainingAdvanceAtRecognition:
        employeeTerminations.remainingAdvanceAtRecognition,
      paymentReversedAt: employeeTerminations.paymentReversedAt,
      paymentReversalReason: employeeTerminations.paymentReversalReason,
      recognitionReversedAt: employeeTerminations.recognitionReversedAt,
      recognitionReversalReason: employeeTerminations.recognitionReversalReason,
      settlementPaidAt: sql<Date | null>`(
        SELECT pae.\`occurredAt\`
        FROM \`payrollAccountingEvents\` pae
        WHERE pae.\`terminationId\` = ${employeeTerminations.id}
          AND pae.\`payrollAccountingEventKind\` = 'SALARY_PAYMENT'
        ORDER BY pae.\`id\` DESC LIMIT 1
      )`,
      settlementPaymentReturnedAt: sql<Date | null>`(
        SELECT pae.\`occurredAt\`
        FROM \`payrollAccountingEvents\` pae
        WHERE pae.\`terminationId\` = ${employeeTerminations.id}
          AND pae.\`payrollAccountingEventKind\` = 'SALARY_PAYMENT_RETURN'
        ORDER BY pae.\`id\` DESC LIMIT 1
      )`,
      latestSettlementPaymentEventKind: sql<
        "SALARY_PAYMENT" | "SALARY_PAYMENT_RETURN" | null
      >`(
        SELECT pae.\`payrollAccountingEventKind\`
        FROM \`payrollAccountingEvents\` pae
        WHERE pae.\`terminationId\` = ${employeeTerminations.id}
          AND pae.\`payrollAccountingEventKind\` IN ('SALARY_PAYMENT', 'SALARY_PAYMENT_RETURN')
        ORDER BY pae.\`id\` DESC LIMIT 1
      )`,
      latestSettlementVoucherApprovalStatus: sql<
        "APPROVED" | "PENDING_APPROVAL" | "REJECTED" | null
      >`(
        SELECT r.\`receiptApprovalStatus\`
        FROM \`receipts\` r
        WHERE r.\`referenceNumber\` LIKE CONCAT('TERM-SETTLEMENT-', ${employeeTerminations.id}, '-%')
        ORDER BY r.\`id\` DESC LIMIT 1
      )`,
      latestSettlementVoucherStatus: sql<
        "PENDING" | "COMPLETED" | "FAILED" | "REVERSED" | null
      >`(
        SELECT r.\`receiptStatus\`
        FROM \`receipts\` r
        WHERE r.\`referenceNumber\` LIKE CONCAT('TERM-SETTLEMENT-', ${employeeTerminations.id}, '-%')
        ORDER BY r.\`id\` DESC LIMIT 1
      )`,
      currentRemainingAdvanceBalance: sql<string>`COALESCE((
        SELECT SUM(ea.\`remaining\`)
        FROM \`employeeAdvances\` ea
        WHERE ea.\`employeeId\` = ${employeeTerminations.employeeId}
          AND ea.\`advanceStatus\` = 'ACTIVE'
      ), 0)`,
      reason: employeeTerminations.reason,
      status: employeeTerminations.status,
      createdBy: employeeTerminations.createdBy,
      createdAt: employeeTerminations.createdAt,
      branchId: employees.branchId,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      colorTag: employees.colorTag,
      photoUrl: employees.photoUrl,
    })
    .from(employeeTerminations)
    .leftJoin(employees, eq(employeeTerminations.employeeId, employees.id));
  const conds = [
    id != null ? eq(employeeTerminations.id, id) : undefined,
    employeeId != null ? eq(employeeTerminations.employeeId, employeeId) : undefined,
    branchPredicate,
  ].filter(Boolean);
  const rows =
    id != null
      ? await base.where(and(...conds)).limit(1)
      : conds.length > 0
        ? await base.where(and(...conds)).orderBy(desc(employeeTerminations.id))
        : await base.orderBy(desc(employeeTerminations.id));
  return rows.map((r) => ({ ...r, employeeName: fullEmployeeName(r) }));
}

export async function listTerminations(actor: PromotionActor, employeeId?: number) {
  return terminationRows(actor, undefined, employeeId);
}

export interface TerminationInput {
  employeeId: number;
  terminationType: string;
  lastDay: string;
  breakdown?: TerminationBreakdownInput;
  /** Legacy compatibility: zero only. Non-zero totals must be classified. */
  settlement?: string | null;
  paymentMethod?: "CASH" | "CARD" | "TRANSFER" | "WALLET";
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
  paymentReference?: string | null;
  cardLastFour?: string | null;
  excessDebtHandling?: ExcessDebtHandling | null;
  excessDebtWaiverReason?: string | null;
  waiverReason?: string | null;
  settlementEvidenceNote: string;
  zeroAmountsAttested: boolean;
  reason?: string | null;
  /**
   * سببُ انحراف الأجر المُدخَل عن اشتقاق محرّك الحضور — إلزاميٌّ عند تجاوز الفارق العتبة
   * (بند ٤٣). لا يُخزَّن عموداً مستقلّاً: يُلحَق بـ`settlementEvidenceNote` المخزَّن أصلاً
   * كي يبقى الأثر في مستندٍ واحد، وكي لا تُقحَم هجرةُ مخطّطٍ في شريحةٍ ماليّة.
   */
  wageDivergenceReason?: string | null;
}

/** فارقٌ يُتجاوَز عنه: تقريبُ قسمةٍ لا خلافٌ في الرقم (المحرّك يقسم الراتب على ساعات الشهر). */
const WAGE_RECONCILE_TOLERANCE_IQD = 1000;

/**
 * يطابق `earnedGrossWages` المُدخَل يدوياً باشتقاق محرّك الحضور للشهر الأخير (بند ٤٣).
 *
 * **متى يُنفَّذ ومتى يُعرَض فقط** — التمييز جوهريّ، وبدونه يصير الحارس ضجيجاً يُتجاوَز:
 *   • `lastDay` في المستقبل (إنهاءٌ مخطَّط) ⇒ **عرضٌ فقط**: بصمات الأيام الباقية لم تصل بعد،
 *     فاشتقاق المحرّك ناقصٌ بطبيعته ومقارنتُه تُنتج انحرافاً كاذباً في كل تسويةٍ مسبقة.
 *   • الموظف خارج مسار الحضور (ساعيّ/مُعفى/الأجر بالحضور معطَّل) ⇒ **عرضٌ فقط**: للكشف
 *     أساسٌ آخر، والمقارنة به قائمة لكنّ إلزامها ليس من هذه الشريحة.
 *   • غير ذلك ⇒ **يُنفَّذ**: الفارق فوق العتبة يلزمه سببٌ صريح.
 */
export async function reconcileTerminationWage(
  tx: Tx,
  input: TerminationInput,
  emp: { id: number; payType?: string | null; attendanceExempt?: boolean | null },
): Promise<{
  enforced: boolean;
  diverged: boolean;
  entered: string;
  expected: string;
  difference: string;
  basis: string;
  evidenceSuffix: string | null;
}> {
  const entered = money(input.breakdown?.earnedGrossWages ?? 0);
  const period = input.lastDay.slice(0, 7);
  const statement = await getEmployeeStatement({
    employeeId: input.employeeId,
    period,
    tx,
    employmentEndOverride: input.lastDay,
  });
  const expected = money(statement?.expectedEarnedGrossWages ?? 0);
  const difference = expected.minus(entered).abs();
  const diverged = difference.gt(WAGE_RECONCILE_TOLERANCE_IQD);
  const plannedAhead = input.lastDay > baghdadToday();
  const enforced = !plannedAhead && statement?.dueBasis === "attendance";

  const fmt = (d: Decimal) => round2(d).toFixed(2);
  // الأثر يُكتب متى انحرف الرقم — سواءٌ أُنفِذ الحارس أم عُرض فقط. تسويةٌ مسبقةٌ الدفع تمرّ
  // بلا إلزام، لكنّ فارقها يبقى مكتوباً في مستندها فيُراجَع لاحقاً بدل أن يختفي.
  const evidenceSuffix = diverged
    ? ` [مطابقة الحضور: المحرّك ${fmt(expected)} · المُدخَل ${fmt(entered)} · فارق ${fmt(difference)} د.ع` +
      `${plannedAhead ? " · إنهاءٌ مخطَّط فالاشتقاق ناقص" : ""}` +
      `${input.wageDivergenceReason?.trim() ? ` · السبب: ${input.wageDivergenceReason.trim()}` : ""}]`
    : null;

  return {
    enforced,
    diverged,
    entered: fmt(entered),
    expected: fmt(expected),
    difference: fmt(difference),
    basis: statement?.dueBasis ?? "unknown",
    evidenceSuffix,
  };
}

/** آخر يوم تقويمي في الشهر بصيغة YYYY-MM-DD (مثلاً 2026-10 -> 2026-10-31). */
export function endOfMonthYmd(period: string): string {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/**
 * منطق التداخل الموحّد بين مسيّر رواتب معتمَد/مدفوع وإجراء إنهاء خدمة:
 * - في شهر لاحق (`rowPeriod > lastPeriod`): أي صرف موجب (`hasAnyPositivePay`) يُعدّ تداخلاً.
 * - في شهر إنهاء الخدمة نفسه (`rowPeriod === lastPeriod`):
 *   - إن لم يوجد أجر أساسي أو إضافي (بند عمولة/مكافأة فقط): ليس تداخلاً.
 *   - إن كان `lastDay === endOfMonth(lastPeriod)` وأجور التسوية `earnedGrossWages === 0 && wageReductions === 0`:
 *     ليس تداخلاً — الموظف عمل الشهر كاملاً واستحق راتبه من المسيّر دون ازدواج أجر في المخالصة.
 *   - غير ذلك (أي `earnedGrossWages > 0` أو `lastDay < endOfMonth(lastPeriod)` أو `wageReductions > 0`): تداخل!
 */
export function isTerminationPayrollConflict(params: {
  rowPeriod: string;
  lastDay: string;
  row: {
    gross: unknown;
    overtime: unknown;
    commission: unknown;
    net: unknown;
  };
  termination?: {
    earnedGrossWages?: unknown;
    wageReductions?: unknown;
  } | null;
}): boolean {
  const lastPeriod = params.lastDay.slice(0, 7);
  if (params.rowPeriod < lastPeriod) return false;
  const hasWageOrOvertime =
    money(params.row.gross as never).gt(0) ||
    money(params.row.overtime as never).gt(0);
  const hasAnyPositivePay =
    hasWageOrOvertime ||
    money(params.row.commission as never).gt(0) ||
    money(params.row.net as never).gt(0);
  if (params.rowPeriod > lastPeriod) return hasAnyPositivePay;
  if (!hasWageOrOvertime) return false;
  const eom = endOfMonthYmd(lastPeriod);
  const earnedGross = money((params.termination?.earnedGrossWages ?? 0) as never);
  const wageRed = money((params.termination?.wageReductions ?? 0) as never);
  if (params.lastDay === eom && earnedGross.isZero() && wageRed.isZero()) {
    return false;
  }
  return earnedGross.gt(0) || params.lastDay < eom || wageRed.gt(0);
}

export async function createTermination(
  input: TerminationInput,
  actor: PromotionActor,
) {
  const scope = companyBranchScope(actor);
  if (!input.breakdown && money(input.settlement ?? 0).gt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "لا تُقبل تسوية مجمّعة غير مصنفة. أدخل الأجور والإجازات والإشعار ومكافأة نهاية الخدمة والمستحق الآخر كلّاً على حدة.",
    });
  }
  let breakdown = normalizeTerminationBreakdown(input.breakdown ?? {});
  const settlementEvidenceNote = input.settlementEvidenceNote.trim();
  if (!input.zeroAmountsAttested || settlementEvidenceNote.length < 10) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "بيانات إثبات مراجعة تسوية نهاية الخدمة ناقصة",
        why: "مرجع المراجعة البشرية (10 أحرف على الأقل) وإقرار القيم الصفرية إلزاميان",
        doThis: "أكمل ملاحظة مرجع المراجعة البشرية وفعّل خيار الإقرار ثم أعد الحفظ",
      }),
    });
  }
  const effectivePaymentMethod = input.paymentMethod ?? "CASH";
  const payment = assertTerminationPaymentMethod(
    effectivePaymentMethod,
    input.paymentReference,
    input.cardLastFour,
  );
  const waiverReason =
    input.excessDebtWaiverReason?.trim() || input.waiverReason?.trim() || null;

  const newId = await withTx(async (tx) => {
    const ownerPreview = await resolveApprovalActor(
      tx,
      { ...actor, branchId: actor.branchId ?? 0 },
      { current: false },
    );
    const shouldAutoComplete =
      ownerPreview.isOwner && input.lastDay <= baghdadToday();

    let prelockedMonthCloseGateBranchId: number | undefined;
    let prelockedTreasuryCashSources: readonly LockedCashSource[] | undefined;
    let prelockedDrawerCashSources: readonly LockedCashSource[] | undefined;
    let termLocks: TerminationPrelockedLocks | undefined;

    let emp: typeof employees.$inferSelect | undefined;
    let isVerifiedOwner = false;
    let verifiedActor: { userId: number; isOwner: boolean };

    if (shouldAutoComplete) {
      const [empPreview] = await tx
        .select({ branchId: employees.branchId })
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
      if (!empPreview) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "الموظف غير موجود ضمن النطاق المتاح",
            why: "لم يُعثر على سجل الموظف المطلوب أو أنه خارج نطاق الفرع المصرح لك به",
            doThis: "تحقق من اختيار الموظف والفرع ثم أعد المحاولة",
          }),
        });
      }
      const previewBranchId =
        empPreview.branchId != null ? Number(empPreview.branchId) : null;
      if (
        breakdown.total.gt(0) &&
        previewBranchId != null &&
        Number.isInteger(previewBranchId) &&
        previewBranchId > 0
      ) {
        await lockBranchMonthCloseGate(tx, previewBranchId);
        prelockedMonthCloseGateBranchId = previewBranchId;
        if (payment.method === "CASH") {
          const previewBucket =
            input.cashBucket === "DRAWER" ? "DRAWER" : "TREASURY";
          if (previewBucket === "DRAWER") {
            const previewShiftId =
              input.shiftId != null
                ? Number(input.shiftId)
                : await openShiftIdTx(tx, actor.userId, previewBranchId);
            if (previewShiftId != null && previewShiftId > 0) {
              const lockedDrawer = await lockCashSourceForUpdate(tx, {
                branchId: previewBranchId,
                cashBucket: "DRAWER",
                shiftId: previewShiftId,
              });
              prelockedDrawerCashSources = [lockedDrawer];
            }
          } else {
            const lockedTreasury = await lockCashSourceForUpdate(tx, {
              branchId: previewBranchId,
              cashBucket: "TREASURY",
              shiftId: null,
            });
            prelockedTreasuryCashSources = [lockedTreasury];
          }
        }
      }
      termLocks = await acquireTerminationLocksTx(
        tx,
        input.employeeId,
        actor.userId,
        scope,
      );
      isVerifiedOwner = Boolean(
        termLocks.recognizer?.isActive && termLocks.recognizer.isOwner,
      );
      verifiedActor = { userId: actor.userId, isOwner: isVerifiedOwner };
      const [lockedEmpRow] = await tx
        .select()
        .from(employees)
        .where(eq(employees.id, input.employeeId))
        .limit(1);
      emp = lockedEmpRow;
    } else {
      verifiedActor = await resolveSelfDealingActorTx(tx, actor);
      const resolvedOwnerActor = await resolveApprovalActor(tx, {
        ...actor,
        branchId: actor.branchId ?? 0,
      });
      isVerifiedOwner = resolvedOwnerActor.isOwner;
      const [lockedEmpRow] = await tx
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
        .for("update")
        .limit(1);
      emp = lockedEmpRow;
    }

    if (!emp)
      throw new TRPCError({ code: "NOT_FOUND", message: "الموظف غير موجود" });
    assertNotSelfBeneficiary(verifiedActor, emp.userId, {
      what: "غير مصرّح بإنشاء معاملة إنهاء خدمة لنفسك",
      why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر إنشاء أو احتساب تسوية نهاية خدمتك بنفسك لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مسؤول الموارد البشرية المختص إنشاء معاملة إنهاء الخدمة",
    });

    // حارس منع التكرار: لا يُسمح بإنشاء إجراء إنهاء خدمة ثانٍ لموظف لديه طلب معلّق
    // أو لديه إنهاء خدمة مكتمل وسارٍ أو حالته «منتهي الخدمة».
    const [existingPendingTerm] = await tx
      .select({
        id: employeeTerminations.id,
        lastDay: employeeTerminations.lastDay,
      })
      .from(employeeTerminations)
      .where(
        and(
          eq(employeeTerminations.employeeId, input.employeeId),
          eq(employeeTerminations.status, "pending"),
        ),
      )
      .for("update")
      .limit(1);
    if (existingPendingTerm) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "يوجد إجراء إنهاء خدمة معلّق بالفعل لهذا الموظف",
          why: `الإجراء #${existingPendingTerm.id} (آخر يوم عمل ${existingPendingTerm.lastDay}) لا يزال قيد التنفيذ ولا يجوز إنشاء طلب مكرّر`,
          doThis: "أكمل الإجراء المعلّق الحالي أو عدّله أو ألغِه من سجل إنهاء الخدمات",
        }),
      });
    }
    const [overlappingCompletedTerm] = await tx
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
          gte(employeeTerminations.lastDay, input.lastDay),
        ),
      )
      .for("share")
      .limit(1);
    if (emp.employmentStatus === "terminated" || overlappingCompletedTerm) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what:
            emp.employmentStatus === "terminated"
              ? "الموظف منتهي الخدمة مسبقاً"
              : "تاريخ آخر يوم عمل يتداخل مع إنهاء خدمة مكتمل سابق",
          why:
            emp.employmentStatus === "terminated"
              ? overlappingCompletedTerm
                ? `يوجد إجراء إنهاء خدمة مكتمل وسارٍ (#${overlappingCompletedTerm.id} بتاريخ ${overlappingCompletedTerm.lastDay}) لهذا الموظف`
                : "حالة الموظف الوظيفية مسجّلة مسبقاً «منتهي الخدمة»"
              : `يوجد إجراء إنهاء خدمة مكتمل وسارٍ (#${overlappingCompletedTerm!.id} بتاريخ ${overlappingCompletedTerm!.lastDay}) يغطي تاريخ ${input.lastDay} لفترة خدمة سابقة`,
          doThis:
            emp.employmentStatus === "terminated"
              ? "لا يمكن إنشاء معاملة إنهاء خدمة جديدة لموظف منتهية خدمته بالفعل"
              : "اختر تاريخ آخر يوم عمل لاحقاً لتاريخ إنهاء الخدمة السابق في فترة الخدمة الحالية",
        }),
      });
    }

    // فحص الديون المفتوحة مقابل صافي مستحقات المخالصة (قرار ٥)
    const activeAdvances = await tx
      .select()
      .from(employeeAdvances)
      .where(
        and(
          eq(employeeAdvances.employeeId, input.employeeId),
          eq(employeeAdvances.status, "ACTIVE"),
        ),
      )
      .orderBy(asc(employeeAdvances.id));
    const clawbackIds = await isCommissionClawbackAdvanceMapTx(
      tx,
      activeAdvances,
    );
    const openPenalties = await readOpenPenaltiesForTerminationTx(
      tx,
      input.employeeId,
      { lock: false },
    );
    const classifiedAdvances = activeAdvances.filter(
      (adv) => adv.sourceType !== "LEGACY_UNCLASSIFIED",
    );
    const classifiedAdvBalance = round2(
      classifiedAdvances.reduce(
        (sum, adv) => sum.plus(money(adv.remaining)),
        money(0),
      ),
    );
    const openPenaltyBalance = round2(
      openPenalties.reduce((sum, pen) => sum.plus(pen.remaining), money(0)),
    );
    const totalClassifiedDebts = round2(
      classifiedAdvBalance.plus(openPenaltyBalance),
    );
    const requestedExcessHandling = input.excessDebtHandling ?? null;

    if (
      requestedExcessHandling != null ||
      totalClassifiedDebts.gt(breakdown.netAbsorbableEntitlements)
    ) {
      if (!isVerifiedOwner) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "معالجة فائض ديون نهاية الخدمة محصورة بالمالك النشط",
            why: "تتجاوز ديون الموظف المفتوحة إجمالي مستحقات المخالصة، وقرار إبقاء الذمة أو إعفائها يتطلب صلاحية المالك النشط",
            doThis: "اطلب من مالك النظام النشط تسجيل واعتماد مخالصة نهاية الخدمة",
          }),
        });
      }
      if (!totalClassifiedDebts.gt(breakdown.netAbsorbableEntitlements)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا يوجد فائض دين فوق إجمالي مستحقات المخالصة",
            why: `إجمالي السلف والعقوبات المفتوحة (${toDbMoney(totalClassifiedDebts)} د.ع) لا يتجاوز صافي المستحقات القابلة للمقاصة (${toDbMoney(breakdown.netAbsorbableEntitlements)} د.ع)`,
            doThis: "أزل خيار معالجة فائض الدين وأدخل مبالغ الاسترداد المطلوبة ضمن مستحقات المخالصة",
          }),
        });
      }
      if (totalClassifiedDebts.gt(breakdown.netAbsorbableEntitlements)) {
        if (
          requestedExcessHandling !== "KEEP_AS_CLAIMABLE_RECEIVABLE" &&
          requestedExcessHandling !== "WRITE_OFF_WITH_WAIVER"
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "قرار معالجة فائض ديون الموظف إلزامي",
              why: `إجمالي السلف والعقوبات المفتوحة (${toDbMoney(totalClassifiedDebts)} د.ع) يتجاوز صافي مستحقات المخالصة (${toDbMoney(breakdown.netAbsorbableEntitlements)} د.ع)`,
              doThis: "اختر إما إبقاء المتبقي ذمة قابلة للمطالبة أو إعفاءه بقرار موثق من المالك",
            }),
          });
        }
        // Auto-absorb 100% of netAbsorbableEntitlements when caller left offsets at 0.00
        if (
          breakdown.totalOffsets.isZero() &&
          breakdown.netAbsorbableEntitlements.gt(0)
        ) {
          const regularAvail = round2(
            classifiedAdvances
              .filter((a) => !clawbackIds.has(Number(a.id)))
              .reduce((sum, a) => sum.plus(money(a.remaining)), money(0)),
          );
          const clawbackAvail = round2(
            classifiedAdvances
              .filter((a) => clawbackIds.has(Number(a.id)))
              .reduce((sum, a) => sum.plus(money(a.remaining)), money(0)),
          );
          let rem = breakdown.netAbsorbableEntitlements;
          const autoAdv = round2(Decimal.min(regularAvail, rem));
          rem = round2(rem.minus(autoAdv));
          const autoClaw = round2(Decimal.min(clawbackAvail, rem));
          rem = round2(rem.minus(autoClaw));
          const autoPen = round2(Decimal.min(openPenaltyBalance, rem));
          breakdown = normalizeTerminationBreakdown({
            ...(input.breakdown ?? {}),
            advanceRecovery: toDbMoney(autoAdv),
            commissionClawbackRecovery: toDbMoney(autoClaw),
            penaltyRecovery: toDbMoney(autoPen),
          });
        }
        if (breakdown.total.gt(0)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "يجب استيعاب كامل المستحقات قبل معالجة فائض الدين",
              why: "عند تجاوز ديون الموظف لإجمالي مستحقاته يجب أن يكون صافي التسوية المدفوعة صفراً (0.00 د.ع)",
              doThis: "وزّع كامل صافي المستحقات على الاستردادات بحيث يصبح صافي التسوية 0.00 د.ع",
            }),
          });
        }
      }
      if (
        requestedExcessHandling === "WRITE_OFF_WITH_WAIVER" &&
        (!waiverReason || waiverReason.length < 5)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "سبب إعفاء فائض الدين غير صالح",
            why: "يجب إدخال سبب توثيقي واضح للإعفاء لا يقل عن 5 أحرف",
            doThis: "أدخل سبب الإعفاء التفصيلي ثم أعد المحاولة",
          }),
        });
      }
    }

    let effectiveCashBucket: "TREASURY" | "DRAWER" | null = null;
    let effectiveShiftId: number | null = null;
    if (payment.method === "CASH") {
      effectiveCashBucket =
        input.cashBucket === "DRAWER" ? "DRAWER" : "TREASURY";
      if (effectiveCashBucket === "DRAWER") {
        const empBranchId = Number(emp.branchId ?? actor.branchId ?? 0);
        const resolvedShift =
          input.shiftId != null
            ? Number(input.shiftId)
            : prelockedDrawerCashSources?.[0]?.shiftId ??
              (empBranchId > 0
                ? await openShiftIdTx(tx, actor.userId, empBranchId)
                : null);
        if (resolvedShift == null || resolvedShift <= 0) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا توجد وردية مفتوحة لصرف التسوية من الدرج",
              why: "تم اختيار الصرف النقدي من الدرج دون تحديد وردية مفتوحة صالحة في الفرع",
              doThis: "اختر وردية مفتوحة أو اختر الصرف من خزينة الفرع",
            }),
          });
        }
        effectiveShiftId = resolvedShift;
      }
    }

    const wageCheck = await reconcileTerminationWage(tx, input, emp);
    if (wageCheck.enforced && wageCheck.diverged && !input.wageDivergenceReason?.trim()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          `الأجر المُدخَل ${wageCheck.entered} د.ع يخالف اشتقاق سجلّ الحضور ${wageCheck.expected} د.ع ` +
          `(فارق ${wageCheck.difference} د.ع). صحّح الرقم أو أدخل سبب الاختلاف صراحةً.`,
      });
    }

    const [res] = await tx.insert(employeeTerminations).values({
      employeeId: input.employeeId,
      terminationType: input.terminationType.trim(),
      lastDay: input.lastDay,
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
        ? `${settlementEvidenceNote}${wageCheck.evidenceSuffix}`.slice(0, 500)
        : settlementEvidenceNote,
      zeroAmountsAttested: input.zeroAmountsAttested,
      settlementPaymentMethod: payment.method,
      settlementCashBucket: effectiveCashBucket,
      settlementShiftId: effectiveShiftId,
      settlementPaymentReference: payment.storedReference,
      excessDebtHandling: requestedExcessHandling,
      reason: input.reason?.trim() || null,
      status: "pending",
      createdBy: actor.userId,
    });
    const insertedId = extractInsertId(res);
    if (requestedExcessHandling === "WRITE_OFF_WITH_WAIVER" && waiverReason) {
      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: emp.branchId ?? actor.branchId },
        {
          action: "termination.excessDebt.intent",
          entityType: "employeeTermination",
          entityId: insertedId,
          newValue: {
            excessDebtHandling: requestedExcessHandling,
            waiverReason,
          },
        },
      );
    }

    // الطلب المستقبلي يبقى مؤجلاً حتى يومه التشغيلي؛ أما المستحق اليوم أو سابقاً للمالك
    // فيُكمَل ذرياً داخل نفس المعاملة حتى يتراجع كل شيء عند أي تعارض بلا صفوف pending يتيمة.
    if (shouldAutoComplete && isVerifiedOwner && termLocks?.recognizer) {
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
      await completeTerminationTx(
        tx,
        insertedId,
        input.employeeId,
        { ...actor, isOwner: true, role: "admin" },
        {
          excessDebtWaiverReason: waiverReason,
          prelockedLocks: termLocks,
          prelockedVoucherContext,
        },
      );
    }

    return insertedId;
  });
  return getTermination(newId, actor);
}

async function getTermination(id: number, actor: PromotionActor) {
  return (await terminationRows(actor, id))[0] ?? null;
}

/**
 * إكمال إنهاء الخدمة (ذرّي): حالة الطلب والموظف، حساب النظام والجلسات، ربط جهاز الحضور،
 * وسند التسوية المعلّق وحدة عمل واحدة؛ أي فشل يعيدها جميعاً بلا حالة نصفية.
 */
export interface RetroactivePayrollConflictItem {
  runId: number;
  itemId: number;
  period: string;
  status: "approved" | "paid";
  gross: string;
  overtime: string;
  commission: string;
  net: string;
}

export interface RetroactivePayrollConflictCause {
  code: "RETROACTIVE_PAYROLL_CONFLICT";
  employeeId: number;
  terminationId: number;
  lastDay: string;
  lastPeriod: string;
  hasLaterPeriodConflict: boolean;
  conflicts: RetroactivePayrollConflictItem[];
}

export interface TerminationPrelockedLocks {
  openShifts: Array<{ id: number; branchId: number; openedAt: Date }>;
  recognizer: {
    id: number;
    role: string;
    branchId: number | null;
    isOwner: boolean;
    isActive: boolean;
    accessExpiresAt: Date | null;
  } | null;
  linkedUser: { id: number; role: string; isOwner: boolean; isActive: boolean } | null;
  hasOtherActiveAdmin: boolean;
  employee: {
    id: number;
    branchId: number | null;
    userId: number | null;
    employmentStatus: string;
    firstName: string;
    lastName: string;
    isActive: boolean;
  };
}

/**
 * ترتيب الأقفال الصارم لإنهاء الخدمة:
 *   shifts FOR SHARE -> users (تصاعدياً بالمعرّف، قفل واحد لكل صف بلا ترقية S->X) -> employees FOR UPDATE
 * يمنع أي انعكاس قفل مع معاملات الرواتب أو السلف أو الدرج.
 */
export async function acquireTerminationLocksTx(
  tx: Tx,
  employeeId: number,
  actorUserId: number,
  scope: CompanyBranchScope,
): Promise<TerminationPrelockedLocks> {
  const [empPreview] = await tx
    .select({ userId: employees.userId })
    .from(employees)
    .where(
      and(
        eq(employees.id, employeeId),
        scope.branchId == null
          ? undefined
          : eq(employees.branchId, scope.branchId),
      ),
    )
    .limit(1);
  if (!empPreview) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "سجل إنهاء الخدمة غير موجود",
        why: "تعذّر العثور على الموظف أو أنه خارج نطاق الفرع الحالي",
        doThis: "حدّث القائمة وتحقق من رقم الموظف والفرع",
      }),
    });
  }
  const previewUserId =
    empPreview.userId == null ? null : Number(empPreview.userId);

  const openShifts =
    previewUserId != null
      ? await tx
          .select({
            id: shifts.id,
            branchId: shifts.branchId,
            openedAt: shifts.openedAt,
          })
          .from(shifts)
          .where(and(eq(shifts.userId, previewUserId), eq(shifts.status, "OPEN")))
          .for("share")
      : [];

  // قراءة تمهيدية غير قافلة لحساب الموظف وأول مدير نشط بديل، ثم قفل كافة معرفات users
  // المميزة بترتيب تصاعدي صارم وبقفل واحد لكل صف (FOR UPDATE أو FOR SHARE) بلا ترقية S -> X.
  const actorUserIdNum = Number(actorUserId);
  const [linkedUserPreview] =
    previewUserId != null
      ? await tx
          .select({ id: users.id, role: users.role, isActive: users.isActive })
          .from(users)
          .where(eq(users.id, previewUserId))
          .limit(1)
      : [];
  let candidateOtherAdminId: number | null = null;
  if (
    linkedUserPreview?.isActive &&
    linkedUserPreview.role === "admin" &&
    Number(linkedUserPreview.id) !== actorUserIdNum
  ) {
    const [otherAdminPreview] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.role, "admin"),
          eq(users.isActive, true),
          ne(users.id, Number(linkedUserPreview.id)),
        ),
      )
      .orderBy(asc(users.id))
      .limit(1);
    candidateOtherAdminId = otherAdminPreview ? Number(otherAdminPreview.id) : null;
  }

  const userIdsToLock = Array.from(
    new Set(
      [actorUserIdNum, previewUserId, candidateOtherAdminId].filter(
        (uid): uid is number => uid != null,
      ),
    ),
  ).sort((a, b) => a - b);

  let recognizer: TerminationPrelockedLocks["recognizer"] = null;
  let linkedUser: TerminationPrelockedLocks["linkedUser"] = null;
  let lockedCandidateOtherAdmin: { id: number; role: string; isActive: boolean } | null =
    null;

  for (const uid of userIdsToLock) {
    const needsExclusive =
      uid === previewUserId || uid === candidateOtherAdminId;
    const query = tx
      .select({
        id: users.id,
        role: users.role,
        branchId: users.branchId,
        isOwner: users.isOwner,
        isActive: users.isActive,
        accessExpiresAt: users.accessExpiresAt,
      })
      .from(users)
      .where(eq(users.id, uid));
    const [row] = await (needsExclusive ? query.for("update") : query.for("share")).limit(1);

    if (uid === actorUserIdNum) {
      recognizer = row
        ? {
            id: Number(row.id),
            role: String(row.role),
            branchId: row.branchId == null ? null : Number(row.branchId),
            isOwner: Boolean(row.isOwner),
            isActive: Boolean(row.isActive),
            accessExpiresAt: row.accessExpiresAt ?? null,
          }
        : null;
    }
    if (uid === previewUserId) {
      linkedUser = row
        ? {
            id: Number(row.id),
            role: String(row.role),
            isOwner: Boolean(row.isOwner),
            isActive: Boolean(row.isActive),
          }
        : null;
    }
    if (uid === candidateOtherAdminId) {
      lockedCandidateOtherAdmin = row
        ? {
            id: Number(row.id),
            role: String(row.role),
            isActive: Boolean(row.isActive),
          }
        : null;
    }
  }

  let hasOtherActiveAdmin = true;
  if (
    linkedUser?.isActive &&
    linkedUser.role === "admin" &&
    linkedUser.id !== actorUserIdNum
  ) {
    if (!(linkedUserPreview?.isActive && linkedUserPreview.role === "admin")) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت صلاحيات المستخدم المرتبط أثناء الإجراء",
          why: "تمت ترقية أو تفعيل حساب المستخدم المرتبط كمدير بالتزامن مع إكمال إنهاء الخدمة",
          doThis: "حدّث الشاشة وأعد المحاولة",
        }),
      });
    }
    if (candidateOtherAdminId == null) {
      hasOtherActiveAdmin = false;
    } else if (
      !lockedCandidateOtherAdmin?.isActive ||
      lockedCandidateOtherAdmin.role !== "admin"
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت صلاحيات المدير البديل أثناء الإجراء",
          why: "تم تعديل حالة أو دور المدير النشط البديل بالتزامن مع إكمال إنهاء الخدمة",
          doThis: "حدّث الشاشة وأعد المحاولة",
        }),
      });
    } else {
      hasOtherActiveAdmin = true;
    }
  }

  const [emp] = await tx
    .select({
      id: employees.id,
      branchId: employees.branchId,
      userId: employees.userId,
      employmentStatus: employees.employmentStatus,
      firstName: employees.firstName,
      lastName: employees.lastName,
      isActive: employees.isActive,
    })
    .from(employees)
    .where(
      and(
        eq(employees.id, employeeId),
        scope.branchId == null
          ? undefined
          : eq(employees.branchId, scope.branchId),
      ),
    )
    .for("update")
    .limit(1);
  // لا نكشف للفاعل أن معرّف الإنهاء موجود لكنه تابع لفرع آخر.
  if (!emp) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "سجل إنهاء الخدمة غير موجود",
    });
  }
  const actualUserId = emp.userId == null ? null : Number(emp.userId);
  if (actualUserId !== previewUserId) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تغيّر حساب المستخدم المرتبط بالموظف أثناء الإجراء",
        why: "تم تعديل ربط حساب الدخول للموظف بالتزامن مع إكمال إنهاء الخدمة",
        doThis: "حدّث الشاشة وأعد المحاولة",
      }),
    });
  }

  return {
    openShifts,
    recognizer,
    linkedUser,
    hasOtherActiveAdmin,
    employee: {
      id: Number(emp.id),
      branchId: emp.branchId == null ? null : Number(emp.branchId),
      userId: actualUserId,
      employmentStatus: emp.employmentStatus,
      firstName: emp.firstName,
      lastName: emp.lastName,
      isActive: emp.isActive !== false,
    },
  };
}

export async function completeTerminationTx(
  tx: Tx,
  id: number,
  expectedEmployeeId: number,
  actor: PromotionActor,
  options?: {
    skipRetroactivePayrollRunIds?: number[];
    skipAutoCreatedAdvanceIds?: number[];
    excessDebtWaiverReason?: string | null;
    prelockedLocks?: TerminationPrelockedLocks;
    prelockedVoucherContext?: PrelockedVoucherContext;
    allowManuallyTerminatedWithoutCompleted?: boolean;
  },
) {
  const scope = companyBranchScope(actor);
  let prelockedMonthCloseGateBranchId =
    options?.prelockedVoucherContext?.monthCloseGateBranchId;
  let prelockedTreasuryCashSources: readonly LockedCashSource[] | undefined =
    options?.prelockedVoucherContext?.treasuryCashSources;
  let prelockedDrawerCashSources: readonly LockedCashSource[] | undefined =
    options?.prelockedVoucherContext?.drawerCashSources;

  if (!options?.prelockedLocks) {
    // قراءة تمهيدية غير قافلة لاكتشاف التسوية الموجبة وقفل monthCloseGate/CashSource قبل acquireTerminationLocksTx
    const [termPreview] = await tx
      .select({
        employeeId: employeeTerminations.employeeId,
        settlement: employeeTerminations.settlement,
        settlementPaymentMethod: employeeTerminations.settlementPaymentMethod,
        settlementCashBucket: employeeTerminations.settlementCashBucket,
        settlementShiftId: employeeTerminations.settlementShiftId,
      })
      .from(employeeTerminations)
      .where(
        and(
          eq(employeeTerminations.id, id),
          eq(employeeTerminations.employeeId, expectedEmployeeId),
        ),
      )
      .limit(1);
    const [empPreview] = termPreview
      ? await tx
          .select({ branchId: employees.branchId })
          .from(employees)
          .where(
            and(
              eq(employees.id, expectedEmployeeId),
              scope.branchId == null
                ? undefined
                : eq(employees.branchId, scope.branchId),
            ),
          )
          .limit(1)
      : [];
    const previewBranchId =
      empPreview?.branchId != null ? Number(empPreview.branchId) : null;
    if (
      termPreview &&
      money(termPreview.settlement).gt(0) &&
      previewBranchId != null &&
      Number.isInteger(previewBranchId) &&
      previewBranchId > 0
    ) {
      if (prelockedMonthCloseGateBranchId !== previewBranchId) {
        await lockBranchMonthCloseGate(tx, previewBranchId);
        prelockedMonthCloseGateBranchId = previewBranchId;
      }
      if (termPreview.settlementPaymentMethod === "CASH") {
        const previewBucket =
          termPreview.settlementCashBucket === "DRAWER" ? "DRAWER" : "TREASURY";
        if (previewBucket === "DRAWER") {
          const previewShiftId =
            termPreview.settlementShiftId != null
              ? Number(termPreview.settlementShiftId)
              : await openShiftIdTx(tx, actor.userId, previewBranchId);
          if (
            previewShiftId != null &&
            !prelockedDrawerCashSources?.some(
              (s) =>
                s.branchId === previewBranchId &&
                s.cashBucket === "DRAWER" &&
                s.shiftId === previewShiftId,
            )
          ) {
            const lockedDrawer = await lockCashSourceForUpdate(tx, {
              branchId: previewBranchId,
              cashBucket: "DRAWER",
              shiftId: previewShiftId,
            });
            prelockedDrawerCashSources = [
              ...(prelockedDrawerCashSources ?? []),
              lockedDrawer,
            ];
          }
        } else if (
          !prelockedTreasuryCashSources?.some(
            (s) =>
              s.branchId === previewBranchId &&
              s.cashBucket === "TREASURY" &&
              s.shiftId == null,
          )
        ) {
          const lockedTreasury = await lockCashSourceForUpdate(tx, {
            branchId: previewBranchId,
            cashBucket: "TREASURY",
            shiftId: null,
          });
          prelockedTreasuryCashSources = [
            ...(prelockedTreasuryCashSources ?? []),
            lockedTreasury,
          ];
        }
      }
    }
  }

  const locks =
    options?.prelockedLocks ??
    (await acquireTerminationLocksTx(tx, expectedEmployeeId, actor.userId, scope));
  const emp = locks.employee;
  const [t] = await tx
    .select()
    .from(employeeTerminations)
    .where(
      and(
        eq(employeeTerminations.id, id),
        eq(employeeTerminations.employeeId, expectedEmployeeId),
      ),
    )
    .for("update")
    .limit(1);
  if (!t)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "سجل إنهاء الخدمة غير موجود",
    });
  if (t.status === "completed") throw new Error("إنهاء الخدمة مكتمل مسبقاً");
  const completedCandidates = await tx
    .select({
      id: employeeTerminations.id,
      lastDay: employeeTerminations.lastDay,
      status: employeeTerminations.status,
      recognitionReversedAt: employeeTerminations.recognitionReversedAt,
    })
    .from(employeeTerminations)
    .where(
      and(
        eq(employeeTerminations.employeeId, expectedEmployeeId),
        eq(employeeTerminations.status, "completed"),
        isNull(employeeTerminations.recognitionReversedAt),
        gte(employeeTerminations.lastDay, t.lastDay),
      ),
    )
    .for("share");
  const existingCompleted = completedCandidates.find(
    (row) =>
      row.status === "completed" &&
      row.recognitionReversedAt == null &&
      Number(row.id) !== Number(t.id) &&
      String(row.lastDay).slice(0, 10) >= String(t.lastDay).slice(0, 10),
  );
  if (emp.employmentStatus === "terminated") {
    if (!options?.allowManuallyTerminatedWithoutCompleted || existingCompleted) {
      throw new Error("الموظف منتهي الخدمة مسبقاً");
    }
  } else if (existingCompleted) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تاريخ آخر يوم عمل يتداخل مع إنهاء خدمة مكتمل سابق",
        why: `يوجد إجراء إنهاء خدمة مكتمل وسارٍ (#${existingCompleted.id} بتاريخ ${existingCompleted.lastDay}) يغطي تاريخ ${t.lastDay} لفترة خدمة سابقة`,
        doThis: "اختر تاريخ آخر يوم عمل لاحقاً لتاريخ إنهاء الخدمة السابق في فترة الخدمة الحالية",
      }),
    });
  }

  const clearance = await getEmployeeClearance(expectedEmployeeId, scope, tx, {
    prelockedOpenShifts: locks.openShifts,
    prelockedEmployee: {
      id: emp.id,
      userId: emp.userId,
      firstName: emp.firstName,
      lastName: emp.lastName,
      isActive: emp.isActive,
    },
  });
  // تصفية البنود الحاجزة: البنود المصنّفة SETTLED_IN_TERMINATION (السلف القائمة والعقوبات القابلة للمقاصة)
  // تُسوّى ذرياً داخل مخالصة نهاية الخدمة، بينما تظل العهد والورديات وذمم التوصيل حواجز ملزمة (BLOCKER).
  const blockingItems = clearance.items.filter((i) =>
    "classification" in i && i.classification != null
      ? i.classification === "BLOCKER"
      : i.severity === "BLOCKING" && i.key !== "OUTSTANDING_ADVANCE",
  );
  if (blockingItems.length > 0) {
    const summary = blockingItems.map((i) => i.label).join("، ");
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن إكمال إنهاء خدمة الموظف",
        why: `توجد ذمم وبنود مفتوحة تمنع إنهاء الخدمة (${summary})`,
        doThis: "سوِّ كافة الذمم المفتوحة (الورديات، العهد) قبل إنهاء الخدمة",
      }),
    });
  }

  // All recognition gates run before disabling the user/device or mutating
  // employment. User & shift locks were already acquired in global order before
  // the employee row lock.
  const recognizer = locks.recognizer;
  if (!recognizer?.isActive || !recognizer.isOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "إثبات استحقاق نهاية الخدمة يتطلب مالكاً نشطاً.",
    });
  }
  const breakdown = normalizeTerminationBreakdown({
    earnedGrossWages: t.earnedGrossWages,
    wageReductions: t.wageReductions,
    advanceRecovery: t.advanceRecovery,
    penaltyRecovery: t.penaltyRecovery,
    commissionClawbackRecovery: t.commissionClawbackRecovery,
    incomeTax: t.incomeTax,
    employeeSocialSecurity: t.employeeSocialSecurity,
    employerSocialSecurity: t.employerSocialSecurity,
    leaveCompensation: t.leaveCompensation,
    noticeCompensation: t.noticeCompensation,
    eosBenefit: t.eosBenefit,
    otherSettlement: t.otherSettlement,
    otherSettlementLabel: t.otherSettlementLabel,
  });
  if (!breakdown.total.eq(money(t.settlement))) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "مجموع تفكيك التسوية لا يطابق الإجمالي المخزن.",
    });
  }
  if (!recognizer.isOwner && t.createdBy != null && Number(t.createdBy) === Number(actor.userId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "فصل المهام: منشئ إجراء إنهاء الخدمة لا يثبت استحقاقه ولا يكمله بنفسه.",
    });
  }
  if (t.lastDay > baghdadToday()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "لا يُكمَل إنهاء الخدمة قبل آخر يوم عمل. يبقى الإجراء معلقاً حتى تاريخه.",
    });
  }
  {
    const lastPeriod = t.lastDay.slice(0, 7);
    const skipRunIds = new Set((options?.skipRetroactivePayrollRunIds ?? []).map(Number));
    const overlappingRows = await tx
      .select({
        runId: payrollRuns.id,
        itemId: payrollItems.id,
        revisionNo: payrollRuns.revisionNo,
        period: payrollRuns.period,
        status: payrollRuns.status,
        gross: payrollItems.gross,
        overtime: payrollItems.overtime,
        commission: payrollItems.commission,
        net: payrollItems.net,
      })
      .from(payrollItems)
      .innerJoin(payrollRuns, eq(payrollRuns.id, payrollItems.runId))
      .where(
        and(
          eq(payrollItems.employeeId, Number(t.employeeId)),
          eq(payrollItems.revisionNo, payrollRuns.revisionNo),
          gte(payrollRuns.period, lastPeriod),
          inArray(payrollRuns.status, ["approved", "paid"]),
        ),
      )
      .orderBy(asc(payrollRuns.period), asc(payrollRuns.id))
      // Current locking read: if payroll approval held the employee first,
      // wait for its commit and observe the approved/paid item rather than
      // an older REPEATABLE READ snapshot.
      .for("share");

    const overlappingRunIds = Array.from(
      new Set(overlappingRows.map((row) => Number(row.runId))),
    );
    const reversedEvents =
      overlappingRunIds.length > 0
        ? await tx
            .select({ sourceKey: payrollAccountingEvents.sourceKey })
            .from(payrollAccountingEvents)
            .where(
              and(
                inArray(payrollAccountingEvents.runId, overlappingRunIds),
                eq(payrollAccountingEvents.eventKind, "ACCRUAL_REVERSAL"),
              ),
            )
            .for("share")
        : [];
    const reversedSourceKeys = new Set(reversedEvents.map((e) => e.sourceKey));

    const conflicts: RetroactivePayrollConflictItem[] = [];
    for (const row of overlappingRows) {
      const runId = Number(row.runId);
      if (skipRunIds.has(runId)) continue;
      const itemId = Number(row.itemId);
      const revNo = Number(row.revisionNo);
      if (
        reversedSourceKeys.has(
          `PAYROLL:ACCRUAL-REV:${runId}:${revNo}:${itemId}`,
        )
      ) {
        continue;
      }
      const period = String(row.period);
      const isConflict = isTerminationPayrollConflict({
        rowPeriod: period,
        lastDay: t.lastDay,
        row,
        termination: {
          earnedGrossWages: t.earnedGrossWages,
          wageReductions: t.wageReductions,
        },
      });
      if (isConflict) {
        conflicts.push({
          runId,
          itemId: Number(row.itemId),
          period,
          status: row.status === "paid" ? "paid" : "approved",
          gross: String(row.gross),
          overtime: String(row.overtime),
          commission: String(row.commission),
          net: String(row.net),
        });
      }
    }
    if (conflicts.length > 0) {
      const hasLaterPeriodConflict = conflicts.some((c) => c.period > lastPeriod);
      const periodsSummary = Array.from(new Set(conflicts.map((c) => c.period))).join("، ");
      const cause: RetroactivePayrollConflictCause = {
        code: "RETROACTIVE_PAYROLL_CONFLICT",
        employeeId: Number(t.employeeId),
        terminationId: id,
        lastDay: t.lastDay,
        lastPeriod,
        hasLaterPeriodConflict,
        conflicts,
      };
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: hasLaterPeriodConflict
            ? "توجد رواتب معتمدة أو مدفوعة بعد شهر إنهاء الخدمة"
            : "أجور شهر إنهاء الخدمة مثبتة في مسيّر معتمد أو مدفوع",
          why: hasLaterPeriodConflict
            ? `للموظف بنود رواتب في الفترة (${periodsSummary}) اللاحقة لآخر يوم عمل (${t.lastDay})`
            : `للموظف أجر مثبت في مسيّر شهر ${lastPeriod} ولا يجوز إثبات تسوية نهاية الخدمة فوقه`,
          doThis: hasLaterPeriodConflict
            ? "استخدم مسار المعالجة التصحيحية لإنهاء الخدمة بأثر رجعي وعكس بنود الرواتب اللاحقة أولاً"
            : "اعكس المسيّر أو استخدم مسار المعالجة التصحيحية قبل إكمال إنهاء الخدمة",
        }),
        cause: cause as never,
      });
    }
  }

  let userDisabled = false;
  if (emp.userId != null) {
    const linkedUser = locks.linkedUser;
    if (linkedUser) {
      assertCanDisablePrivilegedUser(
        { ...actor, isOwner: recognizer.isOwner },
        linkedUser,
      );
    }
    if (linkedUser?.isActive) {
      if (Number(linkedUser.id) === Number(actor.userId)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "لا تُنهِ خدمة سجلّك الشخصيّ — سيُعطَّل حسابك وتخرج فوراً. اطلب من مديرٍ آخر تنفيذها.",
        });
      }
      if (linkedUser.role === "admin" && !locks.hasOtherActiveAdmin) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "لا يمكن تعطيل/تخفيض آخر مدير نشط في النظام — عيّن مديراً آخر أولاً.",
        });
      }
      const revokedAt = new Date();
      await tx
        .update(users)
        .set({ isActive: false, sessionsValidFrom: revokedAt })
        .where(eq(users.id, linkedUser.id));
      await tx
        .update(userSessions)
        .set({ revokedAt })
        .where(
          and(
            eq(userSessions.userId, linkedUser.id),
            isNull(userSessions.revokedAt),
          ),
        );
      if (typeof (tx as { delete?: unknown }).delete === "function") {
        await tx
          .delete(productPhotographyLocks)
          .where(eq(productPhotographyLocks.userId, linkedUser.id));
      }
      const disabledUid = Number(linkedUser.id);
      enqueuePostCommit(tx, () => {
        invalidateAuthSessionCache(disabledUid);
        evictUserRealtimeStreams(disabledUid);
      });
      userDisabled = true;
    }
  }

  /*
   * **حدٌّ لا قطع** (0207) — نفس علّة `setEmploymentStatus`، ومسارٌ ثانٍ للإنهاء كان يُبطلها:
   * إكمالُ التسوية يقع بعد يوم العمل الأخير، فقطعُ الربط هنا يمحو نسبةَ بصمات ذلك اليوم
   * إن لم تكن طُويت بعد. `t.lastDay` هو يوم العمل الأخير بعينه، وهو الحدّ الصحيح.
   */
  const deviceRelease = await tx
    .update(hrDeviceUsers)
    .set({ effectiveTo: t.lastDay })
    .where(eq(hrDeviceUsers.employeeId, t.employeeId));
  const deviceLinksReleased = Number(
    (deviceRelease as unknown as [{ affectedRows?: number }])[0]
      ?.affectedRows ?? 0,
  );

  await tx
    .update(employees)
    .set({
      employmentStatus: "terminated",
      isActive: false,
      terminationDate: t.lastDay,
      terminationReason: t.reason ?? null,
    })
    .where(eq(employees.id, t.employeeId));

  let resolvedWaiverReason = options?.excessDebtWaiverReason?.trim() || null;
  if (
    t.excessDebtHandling === "WRITE_OFF_WITH_WAIVER" &&
    !resolvedWaiverReason
  ) {
    const [intentAudit] = await tx
      .select({ newValue: auditLogs.newValue })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.entityType, "employeeTermination"),
          eq(auditLogs.entityId, String(id)),
          eq(auditLogs.action, "termination.excessDebt.intent"),
        ),
      )
      .orderBy(desc(auditLogs.id))
      .limit(1);
    let parsed: Record<string, unknown> | null = null;
    if (typeof intentAudit?.newValue === "string") {
      try {
        parsed = JSON.parse(intentAudit.newValue) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    } else if (intentAudit?.newValue && typeof intentAudit.newValue === "object") {
      parsed = intentAudit.newValue as Record<string, unknown>;
    }
    resolvedWaiverReason =
      (typeof parsed?.waiverReason === "string"
        ? parsed.waiverReason.trim()
        : null) ||
      t.reason?.trim() ||
      t.settlementEvidenceNote?.trim() ||
      null;
  }

  const recognition = await recognizeTerminationSettlementTx(tx, {
    terminationId: id,
    employeeId: Number(t.employeeId),
    branchId: Number(emp.branchId),
    lastDay: t.lastDay,
    breakdown,
    evidenceNote: t.settlementEvidenceNote,
    zeroAmountsAttested: t.zeroAmountsAttested,
    actorUserId: actor.userId,
    recognizedAt: new Date(`${t.lastDay}T12:00:00.000Z`),
    excessDebtHandling: (t.excessDebtHandling as ExcessDebtHandling | null) ?? null,
    excessDebtWaiverReason: resolvedWaiverReason,
    actorIsOwner: recognizer.isOwner,
    skipAutoCreatedAdvanceIds: options?.skipAutoCreatedAdvanceIds,
  });
  await tx
    .update(employeeTerminations)
    .set({ status: "completed" })
    .where(eq(employeeTerminations.id, id));

  // تنظيف تلقائي لأي طلبات إنهاء خدمة معلّقة مكررة (sibling pending) لنفس الموظف عند الإكمال
  const siblingPendings = await tx
    .select({
      id: employeeTerminations.id,
      lastDay: employeeTerminations.lastDay,
      terminationType: employeeTerminations.terminationType,
      settlement: employeeTerminations.settlement,
    })
    .from(employeeTerminations)
    .where(
      and(
        eq(employeeTerminations.employeeId, Number(t.employeeId)),
        eq(employeeTerminations.status, "pending"),
        ne(employeeTerminations.id, id),
      ),
    )
    .orderBy(asc(employeeTerminations.id))
    .for("update");
  if (siblingPendings.length > 0) {
    const siblingIds = siblingPendings.map((s) => Number(s.id));
    if (typeof (tx as { delete?: unknown }).delete === "function") {
      await tx
        .delete(employeeTerminations)
        .where(inArray(employeeTerminations.id, siblingIds));
    }
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: emp.branchId ?? actor.branchId },
      {
        action: "termination.siblingPending.autoCleaned",
        entityType: "employeeTermination",
        entityId: id,
        oldValue: {
          employeeId: Number(t.employeeId),
          cleanedPendingTerminations: siblingPendings,
        },
        newValue: {
          completedTerminationId: id,
          cleanedCount: siblingIds.length,
        },
      },
    );
  }

  const settlement = breakdown.total;
  let settlementVoucher: { receiptId: number; voucherNumber: string } | null =
    null;
  if (settlement.gt(0)) {
    const branchId = Number(emp.branchId);
    if (!Number.isInteger(branchId) || branchId <= 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن إنشاء سند تسوية لموظف بلا فرع مُسنَد",
      });
    }
    const payment = assertTerminationPaymentMethod(
      t.settlementPaymentMethod,
      t.settlementPaymentReference,
    );
    const effectiveCashBucket =
      payment.method === "CASH"
        ? (t.settlementCashBucket === "DRAWER" ? "DRAWER" : "TREASURY")
        : null;
    const effectiveShiftId =
      effectiveCashBucket === "DRAWER"
        ? (t.settlementShiftId != null
            ? Number(t.settlementShiftId)
            : (prelockedDrawerCashSources?.find((s) => s.branchId === branchId)
                ?.shiftId ?? null))
        : null;
    const hasPrelockedGate = prelockedMonthCloseGateBranchId === branchId;
    const hasPrelockedCashSource =
      payment.method !== "CASH" ||
      (effectiveCashBucket === "TREASURY"
        ? Boolean(
            prelockedTreasuryCashSources?.some(
              (s) =>
                s.branchId === branchId &&
                s.cashBucket === "TREASURY" &&
                s.shiftId == null,
            ),
          )
        : Boolean(
            effectiveShiftId != null &&
              prelockedDrawerCashSources?.some(
                (s) =>
                  s.branchId === branchId &&
                  s.cashBucket === "DRAWER" &&
                  s.shiftId === effectiveShiftId,
              ),
          ));
    if (!hasPrelockedGate || !hasPrelockedCashSource) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت بيانات تسوية نهاية الخدمة أثناء الإجراء",
          why: "تغيّر فرع الموظف أو مبلغ التسوية أو طريقة الدفع بالتزامن مع إكمال إنهاء الخدمة",
          doThis: "حدّث الشاشة وأعد المحاولة",
        }),
      });
    }
    const request = await createSystemPaymentRequestTx(tx, {
      branchId,
      amount: toDbMoney(settlement),
      paymentMethod: payment.method,
      partyType: "OTHER",
      counterpartyName: fullEmployeeName(emp),
      description: `تسوية نهاية خدمة — ${t.terminationType}`,
      referenceNumber: `TERM-SETTLEMENT-${id}-A1`,
      cardLastFour: payment.cardLastFour,
      voucherDate: baghdadToday(),
      clientRequestId: `termination-settlement-${id}`,
    }, { ...actor, branchId }, {
      kind: "TERMINATION_SETTLEMENT",
      terminationId: id,
      employeeId: t.employeeId,
      expectedAmount: toDbMoney(settlement),
      attempt: 1,
      originReturnEventId: null,
      paymentEvidenceReference: payment.storedReference,
      settlementSnapshotHash: recognition.snapshotHash,
      obligationId: Number(recognition.obligationId),
      cashBucket: effectiveCashBucket,
      shiftId: effectiveShiftId,
    }, {
      prelockedContext: {
        monthCloseGateBranchId: branchId,
        actor: {
          userId: actor.userId,
          role: recognizer.role,
          branchId: recognizer.branchId,
          isOwner: recognizer.isOwner,
          isActive: recognizer.isActive,
          accessExpiresAt: recognizer.accessExpiresAt,
        },
        treasuryCashSources: prelockedTreasuryCashSources,
        drawerCashSources: prelockedDrawerCashSources,
      },
    });
    settlementVoucher = {
      receiptId: request.receiptId,
      voucherNumber: request.voucherNumber,
    };
  }

  return {
    terminationId: id,
    settlementVoucher,
    recognition,
    userDisabled,
    deviceLinksReleased,
  };
}

export async function completeTermination(
  id: number,
  actor: PromotionActor,
  options?: { excessDebtWaiverReason?: string | null },
) {
  const [candidate] = await requireDb()
    .select({ employeeId: employeeTerminations.employeeId })
    .from(employeeTerminations)
    .where(eq(employeeTerminations.id, id))
    .limit(1);
  if (!candidate) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "سجل إنهاء الخدمة غير موجود",
    });
  }
  return withTx((tx) =>
    completeTerminationTx(tx, id, Number(candidate.employeeId), actor, {
      excessDebtWaiverReason: options?.excessDebtWaiverReason,
    }),
  );
}

/**
 * تعديل إجراء إنهاء خدمة معلّق (status === 'pending') قبل إثبات استحقاقه النهائي.
 */
export async function updatePendingTermination(
  id: number,
  input: Omit<TerminationInput, "employeeId">,
  actor: PromotionActor,
) {
  const scope = companyBranchScope(actor);
  const settlementEvidenceNote = input.settlementEvidenceNote.trim();
  if (!input.zeroAmountsAttested || settlementEvidenceNote.length < 10) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "بيانات إثبات مراجعة تسوية نهاية الخدمة ناقصة",
        why: "مرجع المراجعة البشرية (10 أحرف على الأقل) وإقرار القيم الصفرية إلزاميان",
        doThis: "أكمل ملاحظة مرجع المراجعة البشرية وفعّل خيار الإقرار ثم أعد الحفظ",
      }),
    });
  }
  let breakdown = normalizeTerminationBreakdown(input.breakdown ?? {});
  const effectivePaymentMethod = input.paymentMethod ?? "CASH";
  const payment = assertTerminationPaymentMethod(
    effectivePaymentMethod,
    input.paymentReference,
    input.cardLastFour,
  );
  const waiverReason =
    input.excessDebtWaiverReason?.trim() || input.waiverReason?.trim() || null;

  await withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    const resolvedOwnerActor = await resolveApprovalActor(tx, {
      ...actor,
      branchId: actor.branchId ?? 0,
    });
    const [probe] = await tx
      .select({
        id: employeeTerminations.id,
        employeeId: employeeTerminations.employeeId,
      })
      .from(employeeTerminations)
      .where(eq(employeeTerminations.id, id))
      .limit(1);
    if (!probe) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تعديل إجراء إنهاء الخدمة",
          why: "سجل إنهاء الخدمة المطلوب غير موجود",
          doThis: "حدّث قائمة إنهاء الخدمات وتحقق من السجل",
        }),
      });
    }
    const [emp] = await tx
      .select()
      .from(employees)
      .where(
        and(
          eq(employees.id, probe.employeeId),
          scope.branchId == null
            ? undefined
            : eq(employees.branchId, scope.branchId),
        ),
      )
      .for("update")
      .limit(1);
    if (!emp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تعديل إجراء إنهاء الخدمة",
          why: "الموظف خارج نطاق الفرع المصرّح به أو غير موجود",
          doThis: "تحقق من صلاحيات الفرع وحدّث الصفحة",
        }),
      });
    }
    assertNotSelfBeneficiary(verifiedActor, emp.userId, {
      what: "غير مصرّح بتعديل معاملة إنهاء خدمتك بنفسك",
      why: "مبدأ فصل المهام يحظر تعديل تسوية نهاية خدمتك ذاتياً لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مسؤول الموارد البشرية المختص تنفيذ التعديل",
    });

    const [t] = await tx
      .select()
      .from(employeeTerminations)
      .where(eq(employeeTerminations.id, id))
      .for("update")
      .limit(1);
    if (!t) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تعديل إجراء إنهاء الخدمة",
          why: "سجل إنهاء الخدمة المطلوب لم يعد موجوداً",
          doThis: "حدّث قائمة إنهاء الخدمات وتحقق من السجل",
        }),
      });
    }
    if (t.status !== "pending" || t.recognizedAt != null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن تعديل إجراء إنهاء الخدمة",
          why: "الإجراء مكتمل ومثبت الاستحقاق مسبقاً ولا يُعدَّل إلا وهو بحالة معلّق",
          doThis: "استخدم مسارات عكس الصرف أو عكس الاستحقاق الرسمية للإنهاءات المكتملة",
        }),
      });
    }
    const [overlappingCompletedTerm] = await tx
      .select({
        id: employeeTerminations.id,
        lastDay: employeeTerminations.lastDay,
      })
      .from(employeeTerminations)
      .where(
        and(
          eq(employeeTerminations.employeeId, Number(emp.id)),
          eq(employeeTerminations.status, "completed"),
          isNull(employeeTerminations.recognitionReversedAt),
          gte(employeeTerminations.lastDay, input.lastDay),
        ),
      )
      .for("share")
      .limit(1);
    if (overlappingCompletedTerm) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تاريخ آخر يوم عمل يتداخل مع إنهاء خدمة مكتمل سابق",
          why: `يوجد إجراء إنهاء خدمة مكتمل وسارٍ (#${overlappingCompletedTerm.id} بتاريخ ${overlappingCompletedTerm.lastDay}) يغطي تاريخ ${input.lastDay} لفترة خدمة سابقة`,
          doThis: "اختر تاريخ آخر يوم عمل لاحقاً لتاريخ إنهاء الخدمة السابق في فترة الخدمة الحالية",
        }),
      });
    }

    const activeAdvances = await tx
      .select()
      .from(employeeAdvances)
      .where(
        and(
          eq(employeeAdvances.employeeId, Number(emp.id)),
          eq(employeeAdvances.status, "ACTIVE"),
        ),
      )
      .orderBy(asc(employeeAdvances.id));
    const clawbackIds = await isCommissionClawbackAdvanceMapTx(tx, activeAdvances);
    const openPenalties = await readOpenPenaltiesForTerminationTx(
      tx,
      Number(emp.id),
      { lock: false },
    );
    const classifiedAdvances = activeAdvances.filter(
      (adv) => adv.sourceType !== "LEGACY_UNCLASSIFIED",
    );
    const classifiedAdvBalance = round2(
      classifiedAdvances.reduce(
        (sum, adv) => sum.plus(money(adv.remaining)),
        money(0),
      ),
    );
    const openPenaltyBalance = round2(
      openPenalties.reduce((sum, pen) => sum.plus(pen.remaining), money(0)),
    );
    const totalClassifiedDebts = round2(
      classifiedAdvBalance.plus(openPenaltyBalance),
    );
    const requestedExcessHandling = input.excessDebtHandling ?? null;

    if (
      requestedExcessHandling != null ||
      totalClassifiedDebts.gt(breakdown.netAbsorbableEntitlements)
    ) {
      if (!resolvedOwnerActor.isOwner) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "معالجة فائض ديون نهاية الخدمة محصورة بالمالك النشط",
            why: "تتجاوز ديون الموظف المفتوحة إجمالي مستحقات المخالصة",
            doThis: "اطلب من مالك النظام النشط تعديل واعتماد مخالصة نهاية الخدمة",
          }),
        });
      }
      if (!totalClassifiedDebts.gt(breakdown.netAbsorbableEntitlements)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا يوجد فائض دين فوق إجمالي مستحقات المخالصة",
            why: "إجمالي السلف والعقوبات المفتوحة لا يتجاوز صافي المستحقات القابلة للمقاصة",
            doThis: "أزل خيار معالجة فائض الدين وأدخل مبالغ الاسترداد ضمن المخالصة",
          }),
        });
      }
      if (
        requestedExcessHandling !== "KEEP_AS_CLAIMABLE_RECEIVABLE" &&
        requestedExcessHandling !== "WRITE_OFF_WITH_WAIVER"
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "قرار معالجة فائض ديون الموظف إلزامي",
            why: "إجمالي السلف والعقوبات المفتوحة يتجاوز صافي مستحقات المخالصة",
            doThis: "اختر إبقاء المتبقي ذمة قابلة للمطالبة أو إعفاءه بقرار موثق من المالك",
          }),
        });
      }
      if (
        breakdown.totalOffsets.isZero() &&
        breakdown.netAbsorbableEntitlements.gt(0)
      ) {
        const regularAvail = round2(
          classifiedAdvances
            .filter((a) => !clawbackIds.has(Number(a.id)))
            .reduce((sum, a) => sum.plus(money(a.remaining)), money(0)),
        );
        const clawbackAvail = round2(
          classifiedAdvances
            .filter((a) => clawbackIds.has(Number(a.id)))
            .reduce((sum, a) => sum.plus(money(a.remaining)), money(0)),
        );
        let rem = breakdown.netAbsorbableEntitlements;
        const autoAdv = round2(Decimal.min(regularAvail, rem));
        rem = round2(rem.minus(autoAdv));
        const autoClaw = round2(Decimal.min(clawbackAvail, rem));
        rem = round2(rem.minus(autoClaw));
        const autoPen = round2(Decimal.min(openPenaltyBalance, rem));
        breakdown = normalizeTerminationBreakdown({
          ...(input.breakdown ?? {}),
          advanceRecovery: toDbMoney(autoAdv),
          commissionClawbackRecovery: toDbMoney(autoClaw),
          penaltyRecovery: toDbMoney(autoPen),
        });
      }
      if (breakdown.total.gt(0)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "يجب استيعاب كامل المستحقات قبل معالجة فائض الدين",
            why: "عند تجاوز ديون الموظف لإجمالي مستحقاته يجب أن يكون صافي التسوية المدفوعة صفراً",
            doThis: "وزّع كامل صافي المستحقات على الاستردادات بحيث يصبح صافي التسوية 0.00 د.ع",
          }),
        });
      }
      if (
        requestedExcessHandling === "WRITE_OFF_WITH_WAIVER" &&
        (!waiverReason || waiverReason.length < 5)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "سبب إعفاء فائض الدين غير صالح",
            why: "يجب إدخال سبب توثيقي واضح للإعفاء لا يقل عن 5 أحرف",
            doThis: "أدخل سبب الإعفاء التفصيلي ثم أعد المحاولة",
          }),
        });
      }
    }

    let effectiveCashBucket: "TREASURY" | "DRAWER" | null = null;
    let effectiveShiftId: number | null = null;
    if (payment.method === "CASH") {
      effectiveCashBucket =
        input.cashBucket === "DRAWER" ? "DRAWER" : "TREASURY";
      if (effectiveCashBucket === "DRAWER") {
        const empBranchId = Number(emp.branchId ?? actor.branchId ?? 0);
        const resolvedShift =
          input.shiftId != null
            ? Number(input.shiftId)
            : empBranchId > 0
              ? await openShiftIdTx(tx, actor.userId, empBranchId)
              : null;
        if (resolvedShift == null || resolvedShift <= 0) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا توجد وردية مفتوحة لصرف التسوية من الدرج",
              why: "تم اختيار الصرف النقدي من الدرج دون تحديد وردية مفتوحة صالحة في الفرع",
              doThis: "اختر وردية مفتوحة أو اختر الصرف من خزينة الفرع",
            }),
          });
        }
        effectiveShiftId = resolvedShift;
      }
    }

    const fullInput: TerminationInput = {
      ...input,
      employeeId: Number(emp.id),
    };
    const wageCheck = await reconcileTerminationWage(tx, fullInput, emp);
    if (
      wageCheck.enforced &&
      wageCheck.diverged &&
      !input.wageDivergenceReason?.trim()
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الأجر المكتسب المُدخل يختلف عن اشتقاق سجل الحضور",
          why: `الأجر المُدخل (${wageCheck.entered} د.ع) يختلف عن اشتقاق سجل الحضور (${wageCheck.expected} د.ع) بفارق ${wageCheck.difference} د.ع`,
          doThis: "صحّح مبلغ الأجر المكتسب أو أدخل سبب الاختلاف صراحةً في حقل السبب",
        }),
      });
    }

    await tx
      .update(employeeTerminations)
      .set({
        terminationType: input.terminationType.trim(),
        lastDay: input.lastDay,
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
          ? `${settlementEvidenceNote}${wageCheck.evidenceSuffix}`.slice(0, 500)
          : settlementEvidenceNote,
        zeroAmountsAttested: input.zeroAmountsAttested,
        settlementPaymentMethod: payment.method,
        settlementCashBucket: effectiveCashBucket,
        settlementShiftId: effectiveShiftId,
        settlementPaymentReference: payment.storedReference,
        excessDebtHandling: requestedExcessHandling,
        reason: input.reason?.trim() || null,
      })
      .where(eq(employeeTerminations.id, id));

    if (requestedExcessHandling === "WRITE_OFF_WITH_WAIVER" && waiverReason) {
      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: emp.branchId ?? actor.branchId },
        {
          action: "termination.excessDebt.intent",
          entityType: "employeeTermination",
          entityId: id,
          newValue: {
            excessDebtHandling: requestedExcessHandling,
            waiverReason,
          },
        },
      );
    }
  });

  return getTermination(id, actor);
}

/**
 * إلغاء طلب إنهاء خدمة معلّق (status === 'pending') قبل اعتماده وإثبات استحقاقه.
 * حاسم: الطلب المعلّق لم يُنهِ خدمة الموظف أصلاً، لذلك لا نمسّ `employees.employmentStatus`
 * أو `isActive` أو `terminationDate` أو `terminationReason` أو `hrDeviceUsers` حتى لا
 * نُعيد تفعيل موظف منتهي الخدمة صامتاً أو نطمس حالة إجازة («leave»).
 */
export async function cancelPendingTermination(
  id: number,
  actor: PromotionActor,
  reason?: string | null,
) {
  const scope = companyBranchScope(actor);
  const cancelReason = reason?.trim() || "إلغاء إجراء إنهاء الخدمة المعلق";
  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    const [probe] = await tx
      .select({
        id: employeeTerminations.id,
        employeeId: employeeTerminations.employeeId,
      })
      .from(employeeTerminations)
      .where(eq(employeeTerminations.id, id))
      .limit(1);
    if (!probe) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء إجراء إنهاء الخدمة",
          why: "سجل إنهاء الخدمة المطلوب غير موجود",
          doThis: "حدّث قائمة إنهاء الخدمات وتحقق من السجل",
        }),
      });
    }
    const [emp] = await tx
      .select()
      .from(employees)
      .where(
        and(
          eq(employees.id, probe.employeeId),
          scope.branchId == null
            ? undefined
            : eq(employees.branchId, scope.branchId),
        ),
      )
      .for("update")
      .limit(1);
    if (!emp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء إجراء إنهاء الخدمة",
          why: "الموظف خارج نطاق الفرع المصرّح به أو غير موجود",
          doThis: "تحقق من صلاحيات الفرع وحدّث الصفحة",
        }),
      });
    }
    assertNotSelfBeneficiary(verifiedActor, emp.userId, {
      what: "غير مصرّح بإلغاء معاملة إنهاء خدمتك بنفسك",
      why: "مبدأ فصل المهام يحظر إلغاء معاملة إنهاء خدمتك ذاتياً لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مسؤول الموارد البشرية المختص تنفيذ الإلغاء",
    });

    const [t] = await tx
      .select()
      .from(employeeTerminations)
      .where(eq(employeeTerminations.id, id))
      .for("update")
      .limit(1);
    if (!t) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء إجراء إنهاء الخدمة",
          why: "سجل إنهاء الخدمة المطلوب لم يعد موجوداً",
          doThis: "حدّث قائمة إنهاء الخدمات وتحقق من السجل",
        }),
      });
    }
    if (t.status !== "pending" || t.recognizedAt != null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إلغاء إجراء إنهاء الخدمة المكتمل",
          why: "الإجراء مكتمل ومثبت الاستحقاق مسبقاً؛ الإلغاء المباشر متاح للإجراءات المعلقة فقط",
          doThis: "استخدم مسار «عكس إثبات الاستحقاق» للإنهاءات المكتملة",
        }),
      });
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: emp.branchId ?? actor.branchId },
      {
        action: "termination.cancelPending",
        entityType: "employeeTermination",
        entityId: id,
        oldValue: {
          employeeId: Number(t.employeeId),
          terminationType: t.terminationType,
          lastDay: t.lastDay,
          settlement: t.settlement,
          status: t.status,
          reason: t.reason,
        },
        newValue: {
          status: "cancelled",
          cancelReason: cancelReason.slice(0, 255),
          preservedEmploymentStatus: emp.employmentStatus,
        },
      },
    );

    await tx
      .delete(employeeTerminations)
      .where(eq(employeeTerminations.id, id));

    return {
      id,
      employeeId: Number(emp.id),
      cancelled: true as const,
      employmentStatus: emp.employmentStatus,
    };
  });
}
