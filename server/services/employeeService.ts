/* ============================================================================
 * خدمة الموظفين — وحدة الموارد البشرية (server/services/employeeService.ts)
 * شريحة الأساس: CRUD + قائمة بفلاتر + تغيير حالة التوظيف. الأجر الشهري/بالساعة يُخزَّن،
 * أما حساب الرواتب/الحضور فشرائح لاحقة. المبالغ عبر money.ts (toDbMoney).
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { and, desc, eq, getTableColumns, inArray, isNotNull, isNull, like, ne, or, sql } from "drizzle-orm";
import { fullEmployeeName, type EmployeeEducation } from "@shared/hr";
import { branches, employees, employeeTerminations, employeeTransfers, hrDeviceUsers, hrFingerprintDevices, jobApplicants, roles, shifts, users } from "../../drizzle/schema";
// اليوم التجاريّ ببغداد لا UTC: عند الواحدة ليلاً يكون تاريخ UTC هو **أمس**، فيُحدّ الربط
// بيومٍ سابقٍ ويضيع يومُ الإنهاء نفسه — وهو عين ما جاء هذا التغيير لينقذه.
import { baghdadToday } from "./businessDay";
import { invalidateAuthSessionCache } from "../auth/sessionCacheHooks";
import { evictUserRealtimeStreams } from "../realtime";
import type { DB, Tx } from "../db";
import { enqueuePostCommit, requireDb, withTx, type Actor, type MaybeScopedActor } from "./tx";
import { toDbMoney } from "./money";
import { extractInsertId } from "../lib/insertId";
import { escLike, escapeLike } from "../lib/sqlLike";
import { phoneSuffix10 } from "../lib/phone";
import { assertNotLastActiveAdmin, createUserTx, type CreateUserInput } from "./userService";
import { assertCanDisablePrivilegedUser } from "./userAdminPolicy";
import { getEmployeeUsage, isFkBlocked, usageBlockMessage } from "./entityUsage";
import { listEmployeeDeviceLinks } from "./hrDeviceService";
import { WAGE_FIELD_LABELS, wageProfileDiff, wageProfileOf } from "./hr/wageProfile";
import { appErrorMessage } from "@shared/errors";
import { logger } from "../logger";
import { getEmployeeClearance } from "./hr/offboarding";
import {
  assertNotSelfBeneficiary,
  resolveSelfDealingActorTx,
} from "./hr/selfDealingGuard";
import { companyBranchScope, resolveTargetBranch, type CompanyBranchScope } from "./companyBranchScope";
import { assertOperationAuthorized } from "../operationAuthorization";
import type { OperationUser } from "@shared/operationPermissions";
import Decimal from "decimal.js";

const COMPANY_SCOPE: CompanyBranchScope = { branchId: null };

function employeeScopeCondition(scope: CompanyBranchScope) {
  return scope.branchId == null ? undefined : eq(employees.branchId, scope.branchId);
}

function employeeByIdCondition(id: number, scope: CompanyBranchScope) {
  const branch = employeeScopeCondition(scope);
  return branch ? and(eq(employees.id, id), branch) : eq(employees.id, id);
}

export interface EmployeeFilters {
  q?: string;
  department?: string;
  branchId?: number;
  status?: string;
  /** طريقة الأجر (monthly/hourly) — فلترة اختيارية لمنتقيات مقصورة على نمط أجرٍ بعينه. */
  payType?: string;
  includeInactive?: boolean;
  limit?: number;
  offset?: number;
}

export async function listEmployees(filters?: EmployeeFilters, scope: CompanyBranchScope = COMPANY_SCOPE) {
  const db = requireDb();
  const conds = [];
  const scopedBranch = employeeScopeCondition(scope);
  if (scopedBranch) conds.push(scopedBranch);
  if (!filters?.includeInactive) conds.push(eq(employees.isActive, true));
  if (filters?.department) conds.push(eq(employees.department, filters.department));
  if (filters?.branchId) conds.push(eq(employees.branchId, filters.branchId));
  if (filters?.status) conds.push(eq(employees.employmentStatus, filters.status as never));
  if (filters?.payType) conds.push(eq(employees.payType, filters.payType as never));
  if (filters?.q) {
    const qNorm = filters.q
      .trim()
      .replace(/[\u0660-\u0669]/g, (c) => String(c.charCodeAt(0) - 0x0660))
      .replace(/[\u06F0-\u06F9]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
      .replace(/\s+/g, " ");
    const t = `%${escapeLike(qNorm)}%`;
    const tEsc = `%${escLike(qNorm)}%`;
    const orConds = [
      like(employees.firstName, t),
      like(employees.fatherName, t),
      like(employees.grandfatherName, t),
      like(employees.lastName, t),
      sql`CONCAT_WS(' ', NULLIF(${employees.firstName}, ''), NULLIF(${employees.fatherName}, ''), NULLIF(${employees.grandfatherName}, ''), NULLIF(${employees.lastName}, '')) LIKE ${tEsc} ESCAPE '!'`,
      sql`CONCAT_WS(' ', NULLIF(${employees.firstName}, ''), NULLIF(${employees.fatherName}, ''), NULLIF(${employees.lastName}, '')) LIKE ${tEsc} ESCAPE '!'`,
      sql`CONCAT_WS(' ', NULLIF(${employees.firstName}, ''), NULLIF(${employees.lastName}, '')) LIKE ${tEsc} ESCAPE '!'`,
      like(employees.department, t),
      like(employees.email, t),
      like(employees.phone, t),
      like(employees.nationalId, t),
      like(employees.position, t),
    ];
    const suf = phoneSuffix10(qNorm);
    if (suf) {
      orConds.push(sql`${employees.phone} LIKE ${`%${escLike(suf)}`} ESCAPE '!'`);
    }
    conds.push(or(...orConds));
  }
  const where = conds.length ? and(...conds) : undefined;
  const limit = Math.min(filters?.limit ?? 50, 500);
  const offset = filters?.offset ?? 0;

  const rows = await db
    .select({
      ...getTableColumns(employees),
      branchName: branches.name,
      // مربوط بجهاز حضور؟ EXISTS مترابط لا JOIN — الربط قد يتعدّد (جهازان) فالانضمام يُضاعف الصفوف.
      // يُغذّي شارة «غير مربوط» في القائمة: بلا ربطٍ لا تصل بصماته أصلاً لسجل الحضور.
      deviceLinked: sql<number>`EXISTS (SELECT 1 FROM ${hrDeviceUsers} WHERE ${hrDeviceUsers.employeeId} = ${employees.id})`,
    })
    .from(employees)
    .leftJoin(branches, eq(employees.branchId, branches.id))
    .where(where)
    .orderBy(desc(employees.id))
    .limit(limit)
    .offset(offset);
  const [{ count }] = await db.select({ count: sql<number>`count(*)` }).from(employees).where(where);

  return {
    rows: rows.map((r) => ({ ...r, annualLeaveBalance: r.annualLeaveBalance == null ? null : Number(r.annualLeaveBalance), sickLeaveBalance: r.sickLeaveBalance == null ? null : Number(r.sickLeaveBalance), fullName: fullEmployeeName(r), deviceLinked: Number(r.deviceLinked) === 1 })),
    total: Number(count),
  };
}

export async function listPosSalesRepresentatives(scope: CompanyBranchScope = COMPANY_SCOPE) {
  const db = requireDb();
  const conds = [
    eq(employees.isActive, true),
    eq(employees.employmentStatus, "active"),
    isNotNull(employees.userId),
  ];
  const scopedBranch = employeeScopeCondition(scope);
  if (scopedBranch) conds.push(scopedBranch);
  const rows = await db
    .select({
      id: employees.id,
      userId: employees.userId,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      department: employees.department,
      position: employees.position,
      branchName: branches.name,
    })
    .from(employees)
    .leftJoin(branches, eq(employees.branchId, branches.id))
    .where(and(...conds))
    .orderBy(desc(employees.id))
    .limit(200);

  return {
    rows: rows.map((r) => {
      const fullName = fullEmployeeName(r);
      return {
        id: r.id,
        userId: r.userId,
        name: fullName,
        fullName,
        department: r.department ?? null,
        position: r.position ?? r.department ?? null,
        branchName: r.branchName ?? null,
      };
    }),
  };
}

export async function getEmployee(id: number, scope: CompanyBranchScope = COMPANY_SCOPE, tx?: Tx) {
  const db = tx ?? requireDb();
  if (!tx) {
    const todayYmd = baghdadToday();
    const [hasDueTransfer] = await db
      .select({ one: sql<number>`1` })
      .from(employeeTransfers)
      .where(
        and(
          eq(employeeTransfers.employeeId, id),
          eq(employeeTransfers.status, "APPROVED"),
          sql`${employeeTransfers.effectiveDate} <= ${todayYmd}`,
        ),
      )
      .limit(1)
      .catch((err) => {
        logger.warn({ err, employeeId: id }, "employee.get.due_transfer_check_failed");
        return [];
      });
    if (hasDueTransfer) {
      const { applyDueEmployeeTransfersTx } = await import("./employeeTransferService");
      await withTx((t) => applyDueEmployeeTransfersTx(t, todayYmd, id)).catch((err) => {
        logger.warn({ err, employeeId: id }, "employee.get.due_transfer_apply_failed");
        return 0;
      });
    }
  }
  const [e] = await db
    .select({ ...getTableColumns(employees), branchName: branches.name })
    .from(employees)
    .leftJoin(branches, eq(employees.branchId, branches.id))
    .where(employeeByIdCondition(id, scope))
    .limit(1);
  if (!e) return null;
  let managerName: string | null = null;
  if (e.managerId) {
    const [m] = await db.select().from(employees).where(employeeByIdCondition(e.managerId, scope)).limit(1);
    if (m) managerName = fullEmployeeName(m);
  }
  // الحساب المرتبط (إن وُجد) — لتعبئة قسم «حساب النظام» في شاشة التعديل (نمط managerName).
  // customRoleLabel: تسمية الدور المخصّص النشط (شرط isActive يطابق دلالة الإنفاذ في loadActiveCustomRole).
  let linkedUser: { id: number; name: string | null; email: string | null; username: string | null; role: string; customRoleLabel: string | null } | null = null;
  if (e.userId) {
    const [u] = await db
      .select({ id: users.id, name: users.name, email: users.email, username: users.username, role: users.role, customRoleLabel: roles.label })
      .from(users)
      .leftJoin(roles, and(eq(users.customRoleId, roles.id), eq(roles.isActive, true)))
      .where(eq(users.id, e.userId))
      .limit(1);
    if (u) linkedUser = u;
  }
  // ربوط جهاز الحضور — تُعرَض وتُدار من بطاقة الموظف، ومصدر حقيقتها يبقى hrDeviceUsers
  // (علاقة تحتمل جهازين للفرعين واستبدال جهازٍ تالف، لا حقلاً مكرَّراً على employees).
  const deviceLinks = await listEmployeeDeviceLinks(id, scope);
  const [pendingTerm] = await db
    .select({
      id: employeeTerminations.id,
      lastDay: employeeTerminations.lastDay,
      terminationType: employeeTerminations.terminationType,
    })
    .from(employeeTerminations)
    .where(and(eq(employeeTerminations.employeeId, id), eq(employeeTerminations.status, "pending")))
    .orderBy(desc(employeeTerminations.id))
    .limit(1);
  return {
    ...e,
    annualLeaveBalance: e.annualLeaveBalance == null ? null : Number(e.annualLeaveBalance),
    sickLeaveBalance: e.sickLeaveBalance == null ? null : Number(e.sickLeaveBalance),
    fullName: fullEmployeeName(e),
    managerName,
    linkedUser,
    deviceLinks,
    pendingTermination: pendingTerm
      ? {
          id: Number(pendingTerm.id),
          lastDay: String(pendingTerm.lastDay),
          terminationType: pendingTerm.terminationType,
        }
      : null,
  };
}

/** Mask employee identifiers outside the authenticated branch as NOT_FOUND. */
export async function assertEmployeeInScope(id: number, scope: CompanyBranchScope, tx?: Tx): Promise<void> {
  const db = tx ?? requireDb();
  const [row] = await db
    .select({ id: employees.id })
    .from(employees)
    .where(employeeByIdCondition(id, scope))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "الموظف غير موجود" });
}

/** خيارات النماذج: الفروع + المدراء المحتملون (موظفون على رأس العمل). */
export async function formOptions(scope: CompanyBranchScope = COMPANY_SCOPE) {
  const db = requireDb();
  const branchScope = employeeScopeCondition(scope);
  const managerConditions = [eq(employees.isActive, true), eq(employees.employmentStatus, "active")];
  if (branchScope) managerConditions.push(branchScope);
  const [brs, mgrs] = await Promise.all([
    db
      .select({ id: branches.id, name: branches.name })
      .from(branches)
      .where(scope.branchId == null ? undefined : eq(branches.id, scope.branchId))
      .orderBy(branches.name),
    db
      .select({ id: employees.id, firstName: employees.firstName, fatherName: employees.fatherName, grandfatherName: employees.grandfatherName, lastName: employees.lastName, position: employees.position, hireDate: employees.hireDate })
      .from(employees)
      .where(and(...managerConditions))
      .orderBy(employees.firstName),
  ]);
  return {
    branches: brs,
    managers: mgrs.map((m) => ({ id: m.id, name: fullEmployeeName(m), position: m.position, hireDate: m.hireDate ?? null })),
  };
}

export interface EmployeeInput {
  firstName: string;
  fatherName?: string | null;
  grandfatherName?: string | null;
  lastName: string;
  position?: string | null;
  department?: string | null;
  branchId?: number | null;
  managerId?: number | null;
  applicantId?: number | null;
  payType: "monthly" | "hourly";
  preferredPayoutMethod?: "CASH" | "CARD" | "TRANSFER" | "WALLET";
  salary?: string | null;
  allowances?: string | null;
  dayRates?: Record<string, number> | null;
  workSchedule?: Record<string, { hours: number; rate?: number | null; start?: string | null; startTime?: string | null }> | null;
  attendanceExempt?: boolean;
  hireDate?: string | null;
  gender?: string | null;
  birthDate?: string | null;
  maritalStatus?: string | null;
  nationality?: string | null;
  phone?: string | null;
  email?: string | null;
  governorate?: string | null;
  district?: string | null;
  addressLandmark?: string | null;
  nationalId?: string | null;
  emergencyContactName?: string | null;
  emergencyContactPhone?: string | null;
  colorTag?: string | null;
  photoUrl?: string | null;
  education?: EmployeeEducation[] | null;
  annualLeaveBalance?: number | null;
  sickLeaveBalance?: number | null;
  confirmDuplicateName?: boolean;
  allowDuplicatePhone?: boolean;
}

function toValues(input: EmployeeInput) {
  const leaveDays = (value: number | null | undefined) => {
    const days = new Decimal(value ?? 0);
    if (!days.isFinite() || days.isNegative() || days.decimalPlaces() > 2 || days.gt("9999999.99")) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
        what: "رصيد الإجازات غير صالح",
        why: "الرصيد يجب أن يكون موجباً أو صفراً وبمنزلتين عشريتين كحد أقصى",
        doThis: "صحّح عدد أيام الإجازة وأعد الحفظ",
      }) });
    }
    return days.toFixed(2);
  };
  return {
    firstName: input.firstName.trim(),
    fatherName: input.fatherName?.trim() || null,
    grandfatherName: input.grandfatherName?.trim() || null,
    lastName: input.lastName.trim(),
    position: input.position?.trim() || null,
    department: input.department?.trim() || null,
    branchId: input.branchId ?? null,
    managerId: input.managerId ?? null,
    payType: input.payType,
    preferredPayoutMethod: input.preferredPayoutMethod ?? "CASH",
    salary: input.salary != null && input.salary !== "" ? toDbMoney(input.salary) : null,
    allowances: toDbMoney(input.allowances ?? "0"),
    dayRates: input.dayRates ?? null,
    workSchedule: input.workSchedule ?? null,
    // الإعفاء من الحضور مفهومٌ شهريٌّ بحت: أجر الساعيّ = ساعاتُ حضوره المسجَّلة، فلا راتبَ
    // ثابتاً يُعفى منه. تثبيتُه هنا يمنع حالةً متناقضةً في القاعدة مهما أرسلت الواجهة.
    attendanceExempt: input.payType === "hourly" ? false : (input.attendanceExempt ?? false),
    hireDate: input.hireDate || null,
    gender: input.gender?.trim() || null,
    birthDate: input.birthDate || null,
    maritalStatus: input.maritalStatus?.trim() || null,
    nationality: input.nationality?.trim() || null,
    phone: input.phone?.trim() || null,
    email: input.email?.trim() || null,
    governorate: input.governorate?.trim() || null,
    district: input.district?.trim() || null,
    addressLandmark: input.addressLandmark?.trim() || null,
    nationalId: input.nationalId?.trim() || null,
    emergencyContactName: input.emergencyContactName?.trim() || null,
    emergencyContactPhone: input.emergencyContactPhone?.trim() || null,
    colorTag: input.colorTag?.trim() || null,
    photoUrl: input.photoUrl || null,
    education: input.education ?? null,
    annualLeaveBalance: leaveDays(input.annualLeaveBalance),
    sickLeaveBalance: leaveDays(input.sickLeaveBalance),
  };
}

function normalizeArabicToken(value: string | null | undefined): string {
  return (value ?? "")
    .trim()
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export interface DuplicateEmployeeMatch {
  id: number;
  fullName: string;
  phone: string | null;
  branchId: number | null;
  employmentStatus: string;
  redactedOutOfBranch?: boolean;
}

export async function checkEmployeeDuplicate(
  input: {
    firstName?: string | null;
    fatherName?: string | null;
    grandfatherName?: string | null;
    lastName?: string | null;
    phone?: string | null;
    excludeId?: number | null;
  },
  runner?: DB | Tx,
  scope: CompanyBranchScope = COMPANY_SCOPE,
): Promise<{
  phoneDuplicates: DuplicateEmployeeMatch[];
  nameDuplicates: DuplicateEmployeeMatch[];
  exactLineageNameDuplicates: DuplicateEmployeeMatch[];
}> {
  const db = runner ?? requireDb();
  const targetPhone10 = phoneSuffix10(input.phone ?? undefined);
  const fNorm = normalizeArabicToken(input.firstName);
  const faNorm = normalizeArabicToken(input.fatherName);
  const gfNorm = normalizeArabicToken(input.grandfatherName);
  const lNorm = normalizeArabicToken(input.lastName);
  const targetTwoPart = fNorm && lNorm ? `${fNorm}|${lNorm}` : null;
  const targetLineage =
    fNorm && faNorm && lNorm
      ? `${fNorm}|${faNorm}|${gfNorm}|${lNorm}`
      : null;

  if (!targetPhone10 && !targetTwoPart) {
    return {
      phoneDuplicates: [],
      nameDuplicates: [],
      exactLineageNameDuplicates: [],
    };
  }

  const rows = await db
    .select({
      id: employees.id,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      phone: employees.phone,
      branchId: employees.branchId,
      employmentStatus: employees.employmentStatus,
      isActive: employees.isActive,
    })
    .from(employees)
    .where(
      input.excludeId != null ? ne(employees.id, input.excludeId) : undefined,
    );

  const phoneDuplicates: DuplicateEmployeeMatch[] = [];
  const nameDuplicates: DuplicateEmployeeMatch[] = [];
  const exactLineageNameDuplicates: DuplicateEmployeeMatch[] = [];

  for (const r of rows) {
    if (r.employmentStatus === "terminated" || r.isActive === false) continue;
    const rowBranchId = r.branchId != null ? Number(r.branchId) : null;
    const outOfScopedBranch =
      scope.branchId != null && rowBranchId !== Number(scope.branchId);
    const matchObj: DuplicateEmployeeMatch = outOfScopedBranch
      ? {
          id: 0,
          fullName: "موظف نشط في فرع آخر",
          phone: null,
          branchId: null,
          employmentStatus: "active",
          redactedOutOfBranch: true,
        }
      : {
          id: Number(r.id),
          fullName: fullEmployeeName(r),
          phone: r.phone ?? null,
          branchId: rowBranchId,
          employmentStatus: r.employmentStatus,
          redactedOutOfBranch: false,
        };
    if (targetPhone10) {
      const rowPhone10 = phoneSuffix10(r.phone ?? undefined);
      if (rowPhone10 && rowPhone10 === targetPhone10) {
        phoneDuplicates.push(matchObj);
      }
    }
    if (targetTwoPart) {
      const rf = normalizeArabicToken(r.firstName);
      const rfa = normalizeArabicToken(r.fatherName);
      const rgf = normalizeArabicToken(r.grandfatherName);
      const rl = normalizeArabicToken(r.lastName);
      if (`${rf}|${rl}` === targetTwoPart) {
        if (!faNorm || !rfa || (rfa === faNorm && (!gfNorm || !rgf || rgf === gfNorm))) {
          nameDuplicates.push(matchObj);
        }
      }
      if (targetLineage && `${rf}|${rfa}|${rgf}|${rl}` === targetLineage) {
        exactLineageNameDuplicates.push(matchObj);
      }
    }
  }

  return {
    phoneDuplicates,
    nameDuplicates,
    exactLineageNameDuplicates,
  };
}

async function assertNoDuplicateActiveEmployeeTx(
  tx: Tx,
  input: EmployeeInput,
  excludeId?: number,
  scope: CompanyBranchScope = COMPANY_SCOPE,
): Promise<void> {
  const dup = await checkEmployeeDuplicate(
    {
      firstName: input.firstName,
      fatherName: input.fatherName,
      grandfatherName: input.grandfatherName,
      lastName: input.lastName,
      phone: input.phone,
      excludeId,
    },
    tx,
    scope,
  );
  if (!input.allowDuplicatePhone && dup.phoneDuplicates.length > 0) {
    const first = dup.phoneDuplicates[0]!;
    const targetDesc = first.redactedOutOfBranch
      ? "موظف نشط في فرع آخر"
      : `الموظف «${first.fullName}» (#${first.id})`;
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "رقم الهاتف مسجّل مسبقاً لموظف نشط آخر",
        why: `الرقم يطابق هاتف ${targetDesc}`,
        doThis: "تحقق من عدم تكرار بطاقة الموظف أو أدخل رقم هاتف مختلف",
      }),
    });
  }
  if (!input.confirmDuplicateName && dup.exactLineageNameDuplicates.length > 0) {
    const first = dup.exactLineageNameDuplicates[0]!;
    const targetDesc = first.redactedOutOfBranch
      ? "موظف نشط في فرع آخر"
      : `الموظف القائم «${first.fullName}» (#${first.id})`;
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "يوجد موظف نشط بنفس الاسم الثلاثي/الرباعي",
        why: `الاسم يطابق سجل ${targetDesc}`,
        doThis: "راجع ملف الموظف القائم لتفادي التكرار، أو أكّد الحفظ إن كان تشابه أسماء حقيقياً",
      }),
    });
  }
}

/** إدراج موظف داخل معاملة قائمة (يُعيد المعرّف فقط) — للتركيب الذرّي مع إنشاء/ربط الحساب. */
export async function createEmployeeTx(
  tx: Tx,
  input: EmployeeInput,
  scope: CompanyBranchScope = COMPANY_SCOPE,
): Promise<number> {
  await assertNoDuplicateActiveEmployeeTx(tx, input, undefined, scope);
  const [res] = await tx.insert(employees).values({ ...toValues(input), employmentStatus: "active", isActive: true });
  return extractInsertId(res);
}

/** ربط المتقدّم بالموظف المُعيَّن ذرّياً داخل المعاملة ومنع تكرار التعيين لنفس المتقدّم. */
async function linkApplicantConversionTx(
  tx: Tx,
  applicantId: number,
  employeeId: number,
  scope: CompanyBranchScope,
): Promise<void> {
  const branchCond =
    scope.branchId == null ? undefined : eq(jobApplicants.branchId, scope.branchId);
  const whereCond = branchCond
    ? and(eq(jobApplicants.id, applicantId), branchCond)
    : eq(jobApplicants.id, applicantId);
  const [applicant] = await tx
    .select({
      id: jobApplicants.id,
      convertedEmployeeId: jobApplicants.convertedEmployeeId,
    })
    .from(jobApplicants)
    .where(whereCond)
    .for("update")
    .limit(1);
  if (!applicant) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المتقدّم المطلوب تحويله إلى موظف غير موجود",
        why: `لا يوجد سجلّ متقدّم بالمعرّف #${applicantId} ضمن نطاق فرعك الحالي`,
        doThis: "عُد إلى شاشة التوظيف وتحقّق من بطاقة المتقدّم وفرع المتابعة قبل إعادة المحاولة",
      }),
    });
  }
  if (applicant.convertedEmployeeId != null) {
    const [existingEmp] = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(eq(employees.id, applicant.convertedEmployeeId))
      .limit(1);
    if (existingEmp) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تم تعيين هذا المتقدّم مسبقاً كموظف",
          why: `يرتبط طلب التوظيف #${applicantId} بسجلّ الموظف القائم #${applicant.convertedEmployeeId}`,
          doThis: `افتح ملفّ الموظف #${applicant.convertedEmployeeId} لمراجعة بياناته وتعديله بدلاً من إنشاء سجلّ مكرّر`,
        }),
      });
    }
  }
  await tx
    .update(jobApplicants)
    .set({ stage: "accepted", convertedEmployeeId: employeeId })
    .where(eq(jobApplicants.id, applicantId));
}

export async function createEmployee(input: EmployeeInput, scope: CompanyBranchScope = COMPANY_SCOPE) {
  if (input.managerId != null) await assertEmployeeInScope(input.managerId, scope);
  const branchId = resolveTargetBranch(scope, input.branchId, { required: false });
  const id = await withTx(async (tx) => {
    const empId = await createEmployeeTx(tx, { ...input, branchId }, scope);
    if (input.applicantId != null) {
      await linkApplicantConversionTx(tx, input.applicantId, empId, scope);
    }
    return empId;
  });
  return getEmployee(id, scope);
}

/**
 * تعديل بيانات الموظف. يُعيد `wageChange` (البصمة الأجرية قبل/بعد + الحقول التي تغيّرت)
 * ليُسجَّل في التدقيق — تغييرُ أجرٍ بلا أثرٍ يُسمّي القيمة القديمة كان يجعل قفزة
 * `payrollRuns.totalNet` غير قابلة للتفسير.
 *
 * ⚠️ **الأجر لا يُغيَّر من هنا لغير المدير**، ومعنى «الأجر» هو **البصمة الأجرية** كاملةً
 * (`hr/wageProfile.ts`): الراتب والبدلات وجدول الدوام وأسعار الأيام والإعفاء من الحضور
 * وطريقة الأجر. حصرُ الحارس بحقلَي `salary`/`allowances` كان يترك بابَ التفافٍ مفتوحاً:
 * صاحبُ hr/FULL يخفض ساعات جدوله فيرتفع سعر ساعته المُشتقّ ويتحوّل فائضُ حضوره أوفر
 * تايم بالسعر الأعلى ⇒ يُضاعف أجره بلا لمس حقل «الراتب» (مراجعة Codex على PR #446).
 * المسار المشروع لكلّ ذلك: «الترقيات» — فصلُ مهام (معتمِد ≠ مُنشئ) وتاريخ سريان وسجلّ،
 * وهي تحمل **حزمة الأجر كاملةً** منذ هجرة 0143 فلا يبقى تغييرٌ بلا طريق.
 *
 * وحقول الحزمة **المحذوفة من الحمولة تبقى كما هي** (`undefined` = لا تُمسّ): النموذج
 * لا يرسل `dayRates` للموظف الشهريّ، وكان `?? null` يمحو أسعار أيامه صامتاً عند أيّ
 * تعديلٍ عابر — خسارةُ بيانات وتغييرُ بصمةٍ زائفٌ في آن.
 */
export async function updateEmployee(
  id: number,
  input: EmployeeInput,
  actor?: { userId: number; role: string; isOwner?: boolean },
  scope: CompanyBranchScope = COMPANY_SCOPE,
) {
  return withTx(async (tx) => {
    const verifiedActor = actor
      ? await resolveSelfDealingActorTx(tx, actor)
      : null;
    const [e] = await tx.select().from(employees).where(employeeByIdCondition(id, scope)).for("update").limit(1);
    if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "الموظف غير موجود" });

    if (verifiedActor) {
      assertNotSelfBeneficiary(verifiedActor, e.userId, {
        what: "غير مصرّح بتعديل سجلك الوظيفي أو بياناتك الأجرية بنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر تعديل رصيد الإجازات أو المسمّى أو الفرع أو الراتب والبدلات وجدول الدوام والحالة الوظيفية لنفسك لغير المالك النشط",
        doThis: "اطلب من مالك النظام أو مسؤول مخوّل آخر مراجعة وتنفيذ التعديل (وتغييرات الأجر تمرّ عبر مسار الترقيات المعتمد)",
      });
    }

    if (input.managerId != null) await assertEmployeeInScope(input.managerId, scope, tx);
    await assertNoDuplicateActiveEmployeeTx(tx, input, id, scope);
    const branchId = resolveTargetBranch(scope, input.branchId, { required: false });
    const base = toValues({ ...input, branchId });
    const keptExempt = input.attendanceExempt === undefined ? !!e.attendanceExempt : !!input.attendanceExempt;
    const next = {
      ...base,
      ...(input.salary === undefined ? { salary: e.salary } : {}),
      ...(input.allowances === undefined ? { allowances: e.allowances } : {}),
      ...(input.dayRates === undefined ? { dayRates: e.dayRates } : {}),
      ...(input.workSchedule === undefined ? { workSchedule: e.workSchedule } : {}),
      ...(input.preferredPayoutMethod === undefined ? { preferredPayoutMethod: e.preferredPayoutMethod } : {}),
      attendanceExempt: input.payType === "hourly" ? false : keptExempt,
    };

    const fromWage = wageProfileOf(e);
    const toWage = wageProfileOf(next);
    const changedWage = wageProfileDiff(fromWage, toWage);
    if (changedWage.length && actor && actor.role !== "admin") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          `تغيير الأجر لا يتمّ من شاشة تعديل الموظف (${changedWage.map((f) => WAGE_FIELD_LABELS[f]).join("، ")}) — ` +
          "استعمل «الترقيات» (تمرّ باعتماد مديرٍ آخر وتاريخ سريان وسجلّ تاريخيّ).",
      });
    }

    const branchChanged =
      next.branchId !== undefined &&
      next.branchId !== e.branchId &&
      next.branchId != null;
    if (branchChanged && e.userId != null) {
      const [openShift] = await tx
        .select({ id: shifts.id })
        .from(shifts)
        .where(and(eq(shifts.userId, e.userId), eq(shifts.status, "OPEN")))
        .limit(1);
      if (openShift) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن تغيير فرع الموظف أثناء وجود وردية مفتوحة باسمه",
            why: `المستخدم المرتبط بالموظف يحمل وردية مفتوحة (#${openShift.id}) في الفرع الحالي`,
            doThis: "أغلق الوردية المفتوحة وسوِّ صندوقها أولاً ثم غيّر فرع الموظف",
          }),
        });
      }
    }

    await tx.update(employees).set(next).where(employeeByIdCondition(id, scope));
    if (branchChanged && e.branchId != null) {
      const oldBranchDevices = await tx
        .select({ id: hrFingerprintDevices.id })
        .from(hrFingerprintDevices)
        .where(eq(hrFingerprintDevices.branchId, Number(e.branchId)));
      const oldDeviceIds = oldBranchDevices.map((d) => Number(d.id));
      if (oldDeviceIds.length > 0) {
        await tx
          .update(hrDeviceUsers)
          .set({ effectiveTo: baghdadToday() })
          .where(
            and(
              eq(hrDeviceUsers.employeeId, id),
              inArray(hrDeviceUsers.deviceId, oldDeviceIds),
              isNull(hrDeviceUsers.effectiveTo),
            ),
          );
      }
    }
    if (branchChanged && e.userId != null && next.branchId != null) {
      const linkedUserId = e.userId;
      await tx
        .update(users)
        .set({ branchId: next.branchId, sessionsValidFrom: new Date() })
        .where(eq(users.id, linkedUserId));
      invalidateAuthSessionCache(linkedUserId);
      enqueuePostCommit(tx, () => {
        invalidateAuthSessionCache(linkedUserId);
        evictUserRealtimeStreams(linkedUserId);
      });
    }
    const updated = await getEmployee(id, scope, tx);
    return {
      ...updated!,
      wageChange: changedWage.length ? { fields: changedWage, from: fromWage, to: toWage } : null,
    };
  });
}

/**
 * حذف موظف نهائياً — مسموح فقط للموظف «النظيف» (لا حضور/عُهد/رواتب/إجازات/ترقيات/إنهاءات).
 * غير النظيف يُمنع حذفه ويُعرض «إنهاء الخدمة» بديلاً. قيد FK حارس نهائي ضدّ التيتيم.
 */
export async function deleteEmployee(
  id: number,
  scope: CompanyBranchScope = COMPANY_SCOPE,
  actor?: OperationUser | null,
) {
  return withTx(async (tx) => {
    const [e] = await tx.select().from(employees).where(employeeByIdCondition(id, scope)).for("update").limit(1);
    if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "الموظف غير موجود" });
    const usage = await getEmployeeUsage(id, tx);
    if (!usage.clean) {
      throw new TRPCError({ code: "BAD_REQUEST", message: usageBlockMessage("هذا الموظف", usage) });
    }
    const linkedApplicants = await tx
      .select({ id: jobApplicants.id, branchId: jobApplicants.branchId })
      .from(jobApplicants)
      .where(eq(jobApplicants.convertedEmployeeId, id))
      .for("update");
    if (linkedApplicants.length > 0) {
      if (actor) assertOperationAuthorized(actor, "recruitment.updateStage");
      if (scope.branchId != null && linkedApplicants.some((a) => a.branchId !== scope.branchId)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا يمكن حذف هذا الموظف",
            why: "يرتبط هذا الموظف بطلب توظيف خارج نطاق فرعك الحالي",
            doThis: "اطلب من مدير النظام أو مسؤول التوظيف المخوّل فكّ الارتباط أو حذف السجلّ",
          }),
        });
      }
    }
    try {
      if (linkedApplicants.length > 0) {
        const applicantBranchCond =
          scope.branchId == null ? undefined : eq(jobApplicants.branchId, scope.branchId);
        await tx
          .update(jobApplicants)
          .set({ convertedEmployeeId: null })
          .where(
            applicantBranchCond
              ? and(eq(jobApplicants.convertedEmployeeId, id), applicantBranchCond)
              : eq(jobApplicants.convertedEmployeeId, id),
          );
      }
      await tx.delete(employees).where(eq(employees.id, id));
    } catch (err) {
      if (isFkBlocked(err)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "تعذّر الحذف: الموظف مرتبط بسجلّات في النظام — أنهِ خدمته بدل حذفه.",
        });
      }
      throw err;
    }
    return { id, deleted: true, unlinkedApplicantIds: linkedApplicants.map((a) => a.id) };
  });
}

export const OFFICIAL_TERMINATION_CALLER = Symbol.for(
  "erp.hr.officialTerminationCaller",
);

/** تغيير حالة التوظيف: إنهاء خدمة (مع تاريخ وسبب) أو إعادة لرأس العمل أو وضعه بإجازة. */
export async function setEmploymentStatus(
  id: number,
  status: "active" | "leave" | "terminated",
  opts?: {
    terminationDate?: string;
    terminationReason?: string;
    actorUserId?: number;
    actorRole?: string;
    actorIsOwner?: boolean;
    officialTerminationCaller?: symbol;
  },
  scope: CompanyBranchScope = COMPANY_SCOPE,
) {
  if (
    status === "terminated" &&
    opts?.officialTerminationCaller !== OFFICIAL_TERMINATION_CALLER
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا يمكن إنهاء خدمة الموظف من مسار تبديل الحالة المباشر",
        why: "إنهاء الخدمة يتطلّب احتساب المستحقات القانونية وإغلاق العهد والوصول عبر المسار الرسمي",
        doThis: "استخدم شاشة «الترقيات وإنهاء الخدمة» لإصدار وإتمام قرار إنهاء الخدمة رسمياً",
      }),
    });
  }
  const actorUserId = opts?.actorUserId ?? null;
  const effects = await withTx(async (tx) => {
    const verifiedActor =
      actorUserId != null
        ? await resolveSelfDealingActorTx(tx, {
            userId: actorUserId,
            role: opts?.actorRole,
            isOwner: opts?.actorIsOwner,
          })
        : null;
    const [e] = await tx.select().from(employees).where(employeeByIdCondition(id, scope)).for("update").limit(1);
    if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "الموظف غير موجود" });
    if (verifiedActor) {
      assertNotSelfBeneficiary(verifiedActor, e.userId, {
        what: "غير مصرّح بتغيير حالتك الوظيفية بنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر تعديل حالة توظيفك شخصياً لغير المالك النشط",
        doThis: "اطلب من مالك النظام أو مسؤول الموارد البشرية المختص تنفيذ الإجراء",
      });
    }
    if (status === "terminated") {
      const clearance = await getEmployeeClearance(id, scope, tx);
      if (!clearance.clearedToExit) {
        const blockingItems = clearance.items.filter((i) => i.severity === "BLOCKING");
        const summary = blockingItems.map((i) => i.label).join("، ");
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن إنهاء خدمة الموظف",
            why: `توجد ذمم وبنود مفتوحة تمنع إنهاء الخدمة (${summary})`,
            doThis: "سوِّ كافة الذمم المفتوحة (الورديات، العهد، السلف) قبل إنهاء الخدمة",
          }),
        });
      }
    }

    const priorStatus = e.employmentStatus;
    const priorTerminationDate = e.terminationDate ? String(e.terminationDate) : null;
    const priorTerminationReason = e.terminationReason ?? null;

    let resolvedActorRole = opts?.actorRole;
    let resolvedActorIsOwner = opts?.actorIsOwner;
    if (actorUserId != null && resolvedActorRole == null) {
      const [actorRow] = await tx
        .select({ role: users.role, isOwner: users.isOwner })
        .from(users)
        .where(eq(users.id, actorUserId))
        .limit(1);
      if (actorRow) {
        resolvedActorRole = actorRow.role;
        resolvedActorIsOwner = resolvedActorIsOwner ?? Boolean(actorRow.isOwner);
      }
    }
    const hasExplicitActor =
      actorUserId != null || resolvedActorRole != null || resolvedActorIsOwner != null;
    const canReactivateTerminated =
      !hasExplicitActor ||
      resolvedActorIsOwner === true ||
      resolvedActorRole === "admin" ||
      resolvedActorRole === "manager";

    if (status !== "terminated" && priorStatus === "terminated" && !canReactivateTerminated) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرح باعادة تفعيل موظف منتهي الخدمة",
          why: "اعادة الموظف المفصول او المنتهية خدمته الى راس العمل محصورة بادارة الموارد البشرية او الادارة العليا",
          doThis: "اطلب من مدير الموارد البشرية او مدير النظام مراجعة ملف الموظف واعادة تعيينه اصوليا",
        }),
      });
    }

    if (status !== "terminated") {
      let userReactivated = false;
      if (e.userId) {
        const [u] = await tx
          .select({
            id: users.id,
            role: users.role,
            isOwner: users.isOwner,
            isActive: users.isActive,
            customRoleId: users.customRoleId,
          })
          .from(users)
          .where(eq(users.id, e.userId))
          .for("update")
          .limit(1);
        if (u) {
          if (hasExplicitActor) {
            assertCanDisablePrivilegedUser(
              { role: resolvedActorRole, isOwner: resolvedActorIsOwner },
              u,
            );
          }
          if (status === "active" && priorStatus === "terminated" && canReactivateTerminated && !u.isActive) {
            let roleAllowsActivation = true;
            if (u.customRoleId != null) {
              const [cr] = await tx
                .select({ isActive: roles.isActive })
                .from(roles)
                .where(eq(roles.id, u.customRoleId))
                .limit(1);
              if (!cr || cr.isActive === false) {
                roleAllowsActivation = false;
              }
            }
            if (roleAllowsActivation) {
              const linkedUserId = e.userId;
              await tx.update(users).set({ isActive: true }).where(eq(users.id, linkedUserId));
              invalidateAuthSessionCache(linkedUserId);
              enqueuePostCommit(tx, () => {
                invalidateAuthSessionCache(linkedUserId);
                evictUserRealtimeStreams(linkedUserId);
              });
              userReactivated = true;
            }
          }
        }
      }

      const [completedTerm] = await tx
        .select({ id: employeeTerminations.id })
        .from(employeeTerminations)
        .where(
          and(
            eq(employeeTerminations.employeeId, id),
            eq(employeeTerminations.status, "completed"),
          ),
        )
        .limit(1);
      if (completedTerm) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن إعادة تفعيل موظف يحمل سجل إنهاء خدمة مكتمل بهذه الطريقة",
            why: `يوجد سجل إنهاء خدمة مكتمل (#${completedTerm.id}) يحدّ تاريخ نهاية الخدمة وربط البصمة تاريخياً`,
            doThis: "استخدم مسار عكس إنهاء الخدمة الموثق أو أنشئ سجل توظيف جديد للحفاظ على سلامة الحضور والرواتب التاريخية",
          }),
        });
      }

      const cappedLinks = await tx
        .select({
          id: hrDeviceUsers.id,
          deviceId: hrDeviceUsers.deviceId,
          enrollId: hrDeviceUsers.enrollId,
        })
        .from(hrDeviceUsers)
        .where(and(eq(hrDeviceUsers.employeeId, id), isNotNull(hrDeviceUsers.effectiveTo)))
        .for("update");

      const todayYmd = baghdadToday();
      for (const link of cappedLinks) {
        const [conflict] = await tx
          .select({ id: hrDeviceUsers.id, employeeId: hrDeviceUsers.employeeId })
          .from(hrDeviceUsers)
          .where(
            and(
              eq(hrDeviceUsers.deviceId, link.deviceId),
              eq(hrDeviceUsers.enrollId, link.enrollId),
              isNotNull(hrDeviceUsers.employeeId),
              ne(hrDeviceUsers.employeeId, id),
              or(
                isNull(hrDeviceUsers.effectiveTo),
                sql`${hrDeviceUsers.effectiveTo} >= ${todayYmd}`,
              ),
            ),
          )
          .limit(1);
        if (conflict) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعارض في رقم بصمة جهاز الحضور",
              why: `رقم البصمة (${link.enrollId}) على الجهاز #${link.deviceId} مسند حاليا للموظف #${conflict.employeeId}`,
              doThis: "افصل او عدل ربط جهاز البصمة المتعارض من شاشة اجهزة الحضور قبل اعادة التفعيل",
            }),
          });
        }
      }

      await tx
        .update(employees)
        .set({
          employmentStatus: status,
          isActive: true,
          terminationDate: null,
          terminationReason: null,
        })
        .where(employeeByIdCondition(id, scope));

      let deviceLinksRestored = 0;
      if (cappedLinks.length > 0) {
        const restored = await tx
          .update(hrDeviceUsers)
          .set({ effectiveTo: null })
          .where(and(eq(hrDeviceUsers.employeeId, id), isNotNull(hrDeviceUsers.effectiveTo)));
        deviceLinksRestored = Number((restored as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? 0);
      }
      return {
        userDisabled: false,
        userReactivated,
        priorStatus,
        priorTerminationDate,
        priorTerminationReason,
        deviceLinksReleased: 0,
        deviceLinksRestored,
      };
    }

    await tx
      .update(employees)
      .set({
        employmentStatus: status,
        isActive: false,
        terminationDate: opts?.terminationDate ?? null,
        terminationReason: opts?.terminationReason ?? null,
      })
      .where(employeeByIdCondition(id, scope));

    /*
     * إنهاء الخدمة يُغلق بابَي وصولٍ يبقيان مفتوحين لولا ذلك — ذرّياً مع تغيير الحالة:
     *
     * (١) حساب النظام: موظفٌ مفصول بحسابٍ فعّال يظلّ يدخل النظام ويبيع ويقبض من الغد.
     *     sessionsValidFrom يُبطل جلساته القائمة فوراً (لا ينتظر انتهاء الكوكي).
     *     الحساب يُعطَّل ولا يُحذف — سجلّاته المالية تبقى منسوبةً إليه.
     *
     * (٢) ربط جهاز الحضور: رقم الجهاز يُعاد استعماله لموظفٍ جديد (سلوك شائع في أجهزة
     *     محدودة السعة). لو بقي الربط، صارت بصمات الموظف الجديد تُنسب للمفصول وتُطوى
     *     إلى أيام حضور باسمه. تحرير الربط يترك الصفّ ورقمَه ونسخة قوالبه (تاريخٌ لا يُمحى)
     *     ويصفّر employeeId فقط ⇒ البصمات الجديدة تدخل طابور المراجعة بدل الإسناد الخاطئ.
     *     أيام الحضور المطويّة سابقاً لا تُمسّ.
     */
    let userDisabled = false;
    if (e.userId) {
      const [u] = await tx
        .select({ id: users.id, role: users.role, isOwner: users.isOwner, isActive: users.isActive })
        .from(users)
        .where(eq(users.id, e.userId))
        .for("update")
        .limit(1);
      if (u) {
        assertCanDisablePrivilegedUser(
          { role: opts?.actorRole, isOwner: opts?.actorIsOwner },
          u,
        );
      }
      if (u?.isActive) {
        // لا يُقفَل النظام على نفسه: آخر مدير نشط لا يُعطَّل (نفس حارس setUserActive)،
        // ومَن ينهي خدمة سجلّه الشخصيّ لا يُطرَد من جلسته في منتصف العملية.
        if (u.role === "admin") await assertNotLastActiveAdmin(tx, u.id);
        if (actorUserId != null && Number(u.id) === Number(actorUserId)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "لا تُنهِ خدمة سجلّك الشخصيّ — سيُعطَّل حسابك وتخرج فوراً. اطلب من مديرٍ آخر تنفيذها.",
          });
        }
        const linkedUserId = e.userId;
        await tx.update(users).set({ isActive: false, sessionsValidFrom: new Date() }).where(eq(users.id, linkedUserId));
        invalidateAuthSessionCache(linkedUserId);
        enqueuePostCommit(tx, () => {
          invalidateAuthSessionCache(linkedUserId);
          evictUserRealtimeStreams(linkedUserId);
        });
        userDisabled = true;
      }
    }
    /*
     * ⛔ **لا يُقطع الربط — يُحدُّ بتاريخ الإنهاء** (0207، تدقيق ١٧/٨ بند ٢١).
     *
     * كان هنا `{ employeeId: null, effectiveFrom: null }`: قطعٌ فوريّ أياً كان تاريخ الإنهاء.
     * وإنهاءُ الخدمة يقع طبيعياً **يومَ العمل الأخير نفسه**، فبصماتُ ذلك اليوم تصل بعد القطع
     * بلا صاحبٍ ⇒ يومُ عملٍ كاملٌ يُسجَّل صفر ساعات. ولا يُكتشف: أجرُ شهر الفصل يُكتب يدوياً
     * في تسوية نهاية الخدمة بلا مطابقةٍ مع سجلّ الحضور (بند ٤٣، شريحةٌ تالية).
     *
     * فبدل القطع نضع `effectiveTo` — والبصمات حتى ذلك اليوم **شاملاً** تُنسَب، وما بعده لا.
     * حارسُ إعادة استعمال رقم الجهاز يبقى قائماً بالطرفين معاً.
     *
     * وغيابُ تاريخ الإنهاء (إنهاءٌ بلا تاريخ) يقع على **اليوم التجاريّ الجاري**: تركُه `null`
     * يعني ربطاً بلا نهاية فتُنسب للمفصول بصماتُ من يرث رقمه — وهو العطب الذي بُني له
     * `effectiveFrom` أصلاً، معكوساً.
     */
    const linkEndsOn = status === "terminated" ? opts?.terminationDate ?? baghdadToday() : null;
    const res = await tx
      .update(hrDeviceUsers)
      .set({ effectiveTo: linkEndsOn })
      .where(eq(hrDeviceUsers.employeeId, id));
    const deviceLinksReleased = Number((res as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? 0);
    return {
      userDisabled,
      userReactivated: false,
      priorStatus,
      priorTerminationDate,
      priorTerminationReason,
      deviceLinksReleased,
      deviceLinksRestored: 0,
    };
  });
  const e = await getEmployee(id, scope);
  return { ...e!, ...effects };
}

/* ============================================================================
 * ربط حساب النظام بالموظف — ثلاثة أوضاع: بلا حساب / إنشاء جديد / ربط موجود.
 * كل شيء ذرّي (withTx): إنشاء المستخدم + إدراج الموظف + الربط في معاملة واحدة ⇒
 * أي فشل (بريد مكرّر، سياسة كلمة مرور…) يُرجِع الكل فلا يبقى مستخدم يتيم بلا موظف.
 * علاقة واحد-لواحد: قيد DB فريد (uq_employee_user) + فحص خدمة (دفاع مزدوج).
 * ========================================================================== */

/** هل الخطأ تكرارٌ على قيد ربط الحساب (uq_employee_user)؟ (نمط rethrowDup في userService). */
function isDupUserId(e: any): boolean {
  const code = e?.code ?? e?.cause?.code ?? e?.cause?.cause?.code;
  if (code !== "ER_DUP_ENTRY") return false;
  const msg = String(e?.sqlMessage ?? e?.cause?.sqlMessage ?? e?.message ?? "");
  return /uq_employee_user|userId/i.test(msg);
}

/** يتحقّق أن المستخدم موجود وغير مرتبط بموظف آخر (داخل معاملة، بقفل صفّ المستخدم). */
async function assertUserLinkable(tx: Tx, userId: number, excludeEmployeeId?: number): Promise<void> {
  const u = (await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update").limit(1))[0];
  if (!u) throw new TRPCError({ code: "NOT_FOUND", message: "الحساب المراد ربطه غير موجود" });
  const conds = [eq(employees.userId, userId)];
  if (excludeEmployeeId) conds.push(ne(employees.id, excludeEmployeeId));
  const taken = (await tx.select({ id: employees.id }).from(employees).where(and(...conds)).limit(1))[0];
  if (taken) throw new TRPCError({ code: "CONFLICT", message: "هذا الحساب مرتبط بموظف آخر" });
}

/** يدمج تعبئة حساب المستخدم من حقول الموظف (تجنّب الإدخال المزدوج). */
function mergeUserFromEmployee(
  user: CreateUserInput,
  emp: { phone?: string | null; position?: string | null; hireDate?: string | null; branchId?: number | null },
): CreateUserInput {
  return {
    ...user,
    phone: user.phone ?? emp.phone ?? null,
    jobTitle: user.jobTitle ?? emp.position ?? null,
    hiredAt: user.hiredAt ?? emp.hireDate ?? null,
    branchId: user.branchId ?? emp.branchId ?? null,
  };
}

export type AccountSpec =
  | { mode: "none" }
  | { mode: "new"; user: CreateUserInput }
  | { mode: "link"; userId: number };

/**
 * إنشاء موظف مع (اختياراً) حساب نظام مرتبط — ذرّياً.
 * - none: موظف فقط.
 * - new: ينشئ مستخدماً (مع تعبئة الهاتف/المسمّى/الفرع من الموظف) ويربطه.
 * - link: يربط حساباً قائماً غير مرتبط بموظف آخر.
 */
export async function createEmployeeWithAccount(
  input: EmployeeInput,
  account: AccountSpec,
  actor: MaybeScopedActor,
  scope: CompanyBranchScope = companyBranchScope(actor),
): Promise<{ employeeId: number; userId: number | null }> {
  return withTx(async (tx) => {
    let userId: number | null = null;
    if (account.mode === "new") {
      const merged = mergeUserFromEmployee(account.user, input);
      ({ userId } = await createUserTx(tx, merged, actor));
    } else if (account.mode === "link") {
      await assertUserLinkable(tx, account.userId);
      userId = account.userId;
    }
    const employeeId = await createEmployeeTx(tx, input, scope);
    if (userId != null) {
      try {
        await tx.update(employees).set({ userId }).where(eq(employees.id, employeeId));
      } catch (e) {
        if (isDupUserId(e)) throw new TRPCError({ code: "CONFLICT", message: "هذا الحساب مرتبط بموظف آخر" });
        throw e;
      }
    }
    if (input.applicantId != null) {
      await linkApplicantConversionTx(tx, input.applicantId, employeeId, scope);
    }
    return { employeeId, userId };
  });
}

/** ربط حساب قائم بموظف قائم (وضع التعديل). يرفض إن كان للموظف حساب مسبقاً. */
export async function linkEmployeeAccount(employeeId: number, userId: number) {
  await withTx(async (tx) => {
    const [e] = await tx.select({ id: employees.id, userId: employees.userId }).from(employees).where(eq(employees.id, employeeId)).for("update").limit(1);
    if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "الموظف غير موجود" });
    if (e.userId) throw new TRPCError({ code: "CONFLICT", message: "هذا الموظف مرتبط بحساب بالفعل — افكك الربط أولاً" });
    await assertUserLinkable(tx, userId, employeeId);
    try {
      await tx.update(employees).set({ userId }).where(eq(employees.id, employeeId));
    } catch (err) {
      if (isDupUserId(err)) throw new TRPCError({ code: "CONFLICT", message: "هذا الحساب مرتبط بموظف آخر" });
      throw err;
    }
  });
  return getEmployee(employeeId);
}

/** فكّ ربط الحساب عن الموظف — يفصل فقط (userId=null) ولا يحذف المستخدم. */
export async function unlinkEmployeeAccount(employeeId: number) {
  await withTx(async (tx) => {
    const [e] = await tx.select({ id: employees.id, userId: employees.userId }).from(employees).where(eq(employees.id, employeeId)).for("update").limit(1);
    if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "الموظف غير موجود" });
    if (!e.userId) throw new TRPCError({ code: "BAD_REQUEST", message: "لا يوجد حساب مرتبط بهذا الموظف" });
    await tx.update(employees).set({ userId: null }).where(eq(employees.id, employeeId));
  });
  return getEmployee(employeeId);
}

/** إنشاء حساب نظام جديد لموظف قائم وربطه — ذرّياً (وضع التعديل). */
export async function createAccountForEmployee(employeeId: number, user: CreateUserInput, actor: MaybeScopedActor) {
  let userId = 0;
  await withTx(async (tx) => {
    const [e] = await tx
      .select({ id: employees.id, userId: employees.userId, phone: employees.phone, position: employees.position, hireDate: employees.hireDate, branchId: employees.branchId })
      .from(employees)
      .where(eq(employees.id, employeeId))
      .for("update")
      .limit(1);
    if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "الموظف غير موجود" });
    if (e.userId) throw new TRPCError({ code: "CONFLICT", message: "هذا الموظف مرتبط بحساب بالفعل" });
    const merged = mergeUserFromEmployee(user, e);
    ({ userId } = await createUserTx(tx, merged, actor));
    try {
      await tx.update(employees).set({ userId }).where(eq(employees.id, employeeId));
    } catch (err) {
      if (isDupUserId(err)) throw new TRPCError({ code: "CONFLICT", message: "هذا الحساب مرتبط بموظف آخر" });
      throw err;
    }
  });
  return { employee: await getEmployee(employeeId), userId };
}

/** قائمة الحسابات القابلة للربط: مستخدمون نشطون غير مرتبطين بأي موظف (مع بحث اختياري). */
export async function listLinkableUsers(opts: { q?: string; limit?: number; employeeId?: number } = {}) {
  const db = requireDb();
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
  const conds: any[] = [eq(users.isActive, true)];
  // غير مرتبط بأي موظف — أو مرتبط بنفس الموظف الجاري تعديله (للسماح بإعادة اختياره).
  if (opts.employeeId) {
    conds.push(or(isNull(employees.id), eq(employees.id, opts.employeeId)));
  } else {
    conds.push(isNull(employees.id));
  }
  if (opts.q?.trim()) {
    const q = `%${escapeLike(opts.q.trim())}%`;
    conds.push(or(like(users.name, q), like(users.email, q), like(users.username, q)));
  }
  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email, username: users.username, role: users.role })
    .from(users)
    .leftJoin(employees, eq(employees.userId, users.id))
    .where(and(...conds))
    .orderBy(users.name)
    .limit(limit);
  return rows;
}
