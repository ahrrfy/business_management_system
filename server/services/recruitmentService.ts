/* ============================================================================
 * خدمة التوظيف — وحدة الموارد البشرية (server/services/recruitmentService.ts)
 * مسار التقديم: متقدّمون (jobApplicants) عبر مسارين — رابط خارجي عام يملؤه المتقدّم
 * (source=external, stage=new)، أو استمارة ورقية/أرشيف يُدخلها الموظف. تغيير المرحلة
 * والتقييم لاحقاً. لا مبالغ مالية هنا ⇒ بلا money.ts. قراءات عبر requireDb.
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, getTableColumns, like, or } from "drizzle-orm";
import {
  branches,
  jobApplicants,
  jobApplicantCvFiles,
  jobVacancies,
} from "../../drizzle/schema";
import { requireDb, withTx } from "./tx";
import { escapeLike } from "../lib/sqlLike";
import { toDateStr, toDbMoney } from "./money";
import { extractInsertId } from "../lib/insertId";
import {
  resolveTargetBranch,
  type CompanyBranchScope,
} from "./companyBranchScope";
import type { Tx } from "../db";
import {
  insertPreparedJobApplicantCv,
  prepareJobApplicantCv,
  type JobApplicantCvUploadInput,
} from "./jobApplicantCvService";
import { appErrorMessage } from "@shared/errors";

const COMPANY_SCOPE: CompanyBranchScope = { branchId: null };

function normalizeOptionalMoney(
  val?: string | number | null,
): string | null {
  if (val == null) return null;
  const s = String(val).trim();
  if (!s) return null;
  return toDbMoney(s);
}

function vacancyScopeCondition(scope: CompanyBranchScope) {
  return scope.branchId == null
    ? undefined
    : eq(jobVacancies.branchId, scope.branchId);
}

function applicantScopeCondition(scope: CompanyBranchScope) {
  return scope.branchId == null
    ? undefined
    : eq(jobApplicants.branchId, scope.branchId);
}

function vacancyByIdCondition(id: number, scope: CompanyBranchScope) {
  const branch = vacancyScopeCondition(scope);
  return branch
    ? and(eq(jobVacancies.id, id), branch)
    : eq(jobVacancies.id, id);
}

async function lockApplicantInScope(
  tx: Tx,
  id: number,
  scope: CompanyBranchScope,
) {
  if (scope.branchId == null) {
    const [applicant] = await tx
      .select({
        id: jobApplicants.id,
        convertedEmployeeId: jobApplicants.convertedEmployeeId,
      })
      .from(jobApplicants)
      .where(eq(jobApplicants.id, id))
      .for("update")
      .limit(1);
    if (!applicant)
      throw new TRPCError({ code: "NOT_FOUND", message: "المتقدّم غير موجود" });
    return applicant;
  }

  // Applicant ownership is persisted independently from the optional vacancy,
  // so deletion or movement of a vacancy cannot make the applicant disappear.
  const [applicant] = await tx
    .select({
      id: jobApplicants.id,
      convertedEmployeeId: jobApplicants.convertedEmployeeId,
    })
    .from(jobApplicants)
    .where(
      and(eq(jobApplicants.id, id), eq(jobApplicants.branchId, scope.branchId)),
    )
    .for("update")
    .limit(1);
  if (!applicant)
    throw new TRPCError({ code: "NOT_FOUND", message: "المتقدّم غير موجود" });
  return applicant;
}

export interface ApplicantFilters {
  stage?: string;
  source?: string;
  q?: string;
  vacancyId?: number;
}

export async function listApplicants(
  filters?: ApplicantFilters,
  scope: CompanyBranchScope = COMPANY_SCOPE,
) {
  const db = requireDb();
  const conds = [];
  const branch = applicantScopeCondition(scope);
  if (branch) conds.push(branch);
  if (filters?.stage)
    conds.push(eq(jobApplicants.stage, filters.stage as never));
  if (filters?.source) conds.push(eq(jobApplicants.source, filters.source));
  if (filters?.vacancyId)
    conds.push(eq(jobApplicants.vacancyId, filters.vacancyId));
  if (filters?.q) {
    const t = `%${escapeLike(filters.q.trim())}%`;
    conds.push(
      or(
        like(jobApplicants.name, t),
        like(jobApplicants.jobTitle, t),
        like(jobApplicants.phone, t),
        like(jobApplicants.whatsappPhone, t),
        like(jobApplicants.email, t),
        like(jobApplicants.major, t),
        like(jobApplicants.skills, t),
        like(jobApplicants.governorate, t),
        like(jobApplicants.district, t),
        like(jobApplicants.department, t),
      ),
    );
  }
  const where = conds.length ? and(...conds) : undefined;
  return db
    .select({
      ...getTableColumns(jobApplicants),
      cvFileKey: jobApplicantCvFiles.publicKey,
    })
    .from(jobApplicants)
    .leftJoin(jobVacancies, eq(jobApplicants.vacancyId, jobVacancies.id))
    .leftJoin(
      jobApplicantCvFiles,
      eq(jobApplicantCvFiles.applicantId, jobApplicants.id),
    )
    .where(where)
    .orderBy(desc(jobApplicants.createdAt), desc(jobApplicants.id));
}

export async function getApplicant(
  id: number,
  scope: CompanyBranchScope = COMPANY_SCOPE,
) {
  const db = requireDb();
  const branch = applicantScopeCondition(scope);
  const [a] = await db
    .select({
      ...getTableColumns(jobApplicants),
      cvFileKey: jobApplicantCvFiles.publicKey,
    })
    .from(jobApplicants)
    .leftJoin(jobVacancies, eq(jobApplicants.vacancyId, jobVacancies.id))
    .leftJoin(
      jobApplicantCvFiles,
      eq(jobApplicantCvFiles.applicantId, jobApplicants.id),
    )
    .where(
      branch ? and(eq(jobApplicants.id, id), branch) : eq(jobApplicants.id, id),
    )
    .limit(1);
  return a ?? null;
}

export interface ApplicantInput {
  name: string;
  jobTitle?: string | null;
  branchId?: number | null;
  vacancyId?: number | null;
  source?: string | null;
  stage?: string | null;
  phone?: string | null;
  whatsappPhone?: string | null;
  email?: string | null;
  birthDate?: string | null;
  gender?: string | null;
  maritalStatus?: string | null;
  governorate?: string | null;
  district?: string | null;
  degree?: string | null;
  major?: string | null;
  availabilityStatus?: string | null;
  experience?: string | null;
  previousEmployer?: string | null;
  education?: string | null;
  skills?: string | null;
  residentialAddress?: string | null;
  department?: string | null;
  preferredBranch?: string | null;
  employmentType?: string | null;
  shiftPreference?: string | null;
  expectedSalary?: string | number | null;
  availableFrom?: string | null;
  portfolioUrl?: string | null;
  appliedDate?: string | null;
  rating?: number | null;
  interviewDate?: string | null;
  rejectionReason?: string | null;
  notes?: string | null;
  hrNotes?: string | null;
  cv?: JobApplicantCvUploadInput | null;
}

export interface ApplicantReviewPatch {
  stage?: "new" | "review" | "interview" | "accepted" | "rejected" | "archived";
  hrNotes?: string | null;
  interviewDate?: string | null;
  rejectionReason?: string | null;
}

/** خيارات نماذج التوظيف: الفروع المتاحة ضمن نطاق المستخدم. */
export async function formOptions(scope: CompanyBranchScope = COMPANY_SCOPE) {
  const db = requireDb();
  const rows = await db
    .select({ id: branches.id, name: branches.name })
    .from(branches)
    .where(scope.branchId == null ? undefined : eq(branches.id, scope.branchId))
    .orderBy(branches.name);
  return { branches: rows };
}

/**
 * إنشاء متقدّم — يستعمله الموظف (source paper/archive) والاستمارة العامّة (source external).
 * يُهمَل أي مرحلة/مصدر غير معروف ويُستعاض عنه بالافتراضي (الحماية في الراوتر بـ zod).
 */
export async function createApplicant(
  input: ApplicantInput,
  scope?: CompanyBranchScope,
) {
  const db = requireDb();
  const name = input.name.trim();
  if (!name) throw new Error("اسم المتقدّم مطلوب");

  // ربط الوظيفة الشاغرة: عنوان الوظيفة يُؤخذ من سجلّها (مصدر موثوق) لا من المتقدّم — يمنع التزييف عبر الاستمارة العامّة.
  let vacancyId: number | null = null;
  let jobTitle: string | null = input.jobTitle?.trim() || null;
  let branchId: number | null = scope
    ? resolveTargetBranch(scope, input.branchId, { required: false })
    : null;
  let vacancyDepartment: string | null = null;
  let vacancyEmploymentType: string | null = null;
  if (input.vacancyId != null) {
    const v = await getVacancy(input.vacancyId, scope ?? COMPANY_SCOPE);
    if (v && (scope || (v.isPublished && hasPublicVacancyDetails(v)))) {
      vacancyId = v.id;
      branchId = v.branchId ?? branchId;
      jobTitle = v.title; // العنوان الموثوق من سجلّ الوظيفة
      vacancyDepartment = v.department || null;
      vacancyEmploymentType = v.employmentType ?? null;
    } else {
      throw new TRPCError({ code: "NOT_FOUND", message: "الوظيفة غير موجودة" });
    }
  }
  if (branchId == null && input.preferredBranch?.trim()) {
    const pref = input.preferredBranch.trim();
    const branchRows = await db
      .select({ id: branches.id, name: branches.name })
      .from(branches);
    const matchedBranch = branchRows.find((b) => b.name.trim() === pref);
    if (matchedBranch) {
      branchId = matchedBranch.id;
    }
  }

  const expectedSalary = normalizeOptionalMoney(input.expectedSalary);

  // Strictly validate attacker-controlled bytes before opening the transaction.
  const preparedCv = input.cv ? prepareJobApplicantCv(input.cv) : null;
  const applicantId = await db.transaction(async (tx) => {
    const [res] = await tx.insert(jobApplicants).values({
      name,
      jobTitle,
      branchId,
      vacancyId,
      source: input.source?.trim() || "external",
      stage: (input.stage?.trim() || "new") as never,
      phone: input.phone?.trim() || null,
      whatsappPhone: input.whatsappPhone?.trim() || null,
      email: input.email?.trim() || null,
      birthDate: input.birthDate?.trim() || null,
      gender: input.gender?.trim() || null,
      maritalStatus: input.maritalStatus?.trim() || null,
      governorate: input.governorate?.trim() || null,
      district: input.district?.trim() || null,
      degree: input.degree?.trim() || null,
      major: input.major?.trim() || null,
      availabilityStatus: input.availabilityStatus?.trim() || null,
      experience: input.experience?.trim() || null,
      previousEmployer: input.previousEmployer?.trim() || null,
      education: input.education?.trim() || null,
      skills: input.skills?.trim() || null,
      residentialAddress: input.residentialAddress?.trim() || null,
      department: vacancyDepartment || input.department?.trim() || null,
      preferredBranch: input.preferredBranch?.trim() || null,
      employmentType: input.employmentType?.trim() || vacancyEmploymentType,
      shiftPreference: input.shiftPreference?.trim() || null,
      expectedSalary,
      availableFrom: input.availableFrom?.trim() || null,
      portfolioUrl: input.portfolioUrl?.trim() || null,
      appliedDate: input.appliedDate?.trim() || toDateStr(),
      rating:
        input.rating != null
          ? Math.max(0, Math.min(5, Math.trunc(input.rating)))
          : 0,
      interviewDate: input.interviewDate?.trim() || null,
      rejectionReason: input.rejectionReason?.trim() || null,
      notes: input.notes?.trim() || null,
      hrNotes: input.hrNotes?.trim() || null,
      // Public keys are generated only by the server; client-selected keys are ignored.
      cvFileKey: preparedCv?.publicKey ?? null,
    });
    const id = extractInsertId(res);
    if (preparedCv) await insertPreparedJobApplicantCv(tx, id, preparedCv);
    return id;
  });
  return getApplicant(applicantId, scope ?? COMPANY_SCOPE);
}

/** نقل المتقدّم بين مراحل المسار (جديد → مراجعة → مقابلة → مقبول/مرفوض/أرشيف). */
export async function updateStage(
  id: number,
  stage: "new" | "review" | "interview" | "accepted" | "rejected" | "archived",
  scope: CompanyBranchScope = COMPANY_SCOPE,
  extras?: ApplicantReviewPatch,
) {
  await withTx(async (tx) => {
    const locked = await lockApplicantInScope(tx, id, scope);
    if (locked.convertedEmployeeId != null && stage !== "accepted") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لا يمكن تغيير مرحلة متقدّم تم تعيينه كموظف",
          why: `هذا المتقدّم مرتبط فعلياً بسجل الموظف رقم #${locked.convertedEmployeeId}`,
          doThis: "افتح ملف الموظف من قسم الموارد البشرية لإدارة حالته الوظيفية بدلاً من تغيير مرحلة الطلب.",
        }),
      });
    }
    const patch: Record<string, unknown> = { stage };
    if (extras?.hrNotes !== undefined) patch.hrNotes = extras.hrNotes?.trim() || null;
    if (extras?.interviewDate !== undefined)
      patch.interviewDate = extras.interviewDate?.trim() || null;
    if (extras?.rejectionReason !== undefined)
      patch.rejectionReason = extras.rejectionReason?.trim() || null;
    await tx
      .update(jobApplicants)
      .set(patch as never)
      .where(eq(jobApplicants.id, id));
  });
  return getApplicant(id, scope);
}

/** ضبط التقييم المبدئي (٠–٥ نجوم) وتحديث بيانات المراجعة الإدارية (ملاحظات/موعد مقابلة/سبب رفض). */
export async function setRating(
  id: number,
  rating: number | undefined,
  scope: CompanyBranchScope = COMPANY_SCOPE,
  extras?: ApplicantReviewPatch,
) {
  await withTx(async (tx) => {
    const locked = await lockApplicantInScope(tx, id, scope);
    if (
      locked.convertedEmployeeId != null &&
      extras?.stage !== undefined &&
      extras.stage !== "accepted"
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لا يمكن تغيير مرحلة متقدّم تم تعيينه كموظف",
          why: `هذا المتقدّم مرتبط فعلياً بسجل الموظف رقم #${locked.convertedEmployeeId}`,
          doThis: "افتح ملف الموظف من قسم الموارد البشرية لإدارة حالته الوظيفية بدلاً من تغيير مرحلة الطلب.",
        }),
      });
    }
    const patch: Record<string, unknown> = {};
    if (rating !== undefined) {
      patch.rating = Math.max(0, Math.min(5, Math.trunc(rating)));
    }
    if (extras?.stage !== undefined) patch.stage = extras.stage;
    if (extras?.hrNotes !== undefined) patch.hrNotes = extras.hrNotes?.trim() || null;
    if (extras?.interviewDate !== undefined)
      patch.interviewDate = extras.interviewDate?.trim() || null;
    if (extras?.rejectionReason !== undefined)
      patch.rejectionReason = extras.rejectionReason?.trim() || null;
    if (Object.keys(patch).length > 0) {
      await tx
        .update(jobApplicants)
        .set(patch as never)
        .where(eq(jobApplicants.id, id));
    }
  });
  return getApplicant(id, scope);
}

/* ============================================================================
 * الوظائف الشاغرة (jobVacancies) — يديرها HR، ويُعرَض المنشور منها على معرض /apply العام.
 * ========================================================================== */

export interface VacancyInput {
  title: string;
  department?: string | null;
  employmentType?: string | null;
  location?: string | null;
  branchId?: number | null;
  summary?: string | null;
  description?: string | null;
  requirements?: string | null;
  openings?: number | null;
  imageUrl?: string | null;
  isPublished?: boolean | null;
  sortOrder?: number | null;
}

const MIN_PUBLIC_VACANCY_DESCRIPTION_CHARS = 30;
const MIN_PUBLIC_VACANCY_REQUIREMENTS_CHARS = 10;
export type PublicVacancyPublicationStatus =
  | "published"
  | "details_required"
  | "hidden";

function hasPublicVacancyDetails(
  vacancy: Pick<VacancyInput, "description" | "requirements">,
): boolean {
  return (
    (vacancy.description?.trim().length ?? 0) >=
      MIN_PUBLIC_VACANCY_DESCRIPTION_CHARS &&
    (vacancy.requirements?.trim().length ?? 0) >=
      MIN_PUBLIC_VACANCY_REQUIREMENTS_CHARS
  );
}

function publicVacancyPublicationStatus(
  vacancy: Pick<VacancyInput, "description" | "requirements" | "isPublished">,
): PublicVacancyPublicationStatus {
  if (!vacancy.isPublished) return "hidden";
  return hasPublicVacancyDetails(vacancy) ? "published" : "details_required";
}

/** Public vacancy cards must explain the actual work and requirements before accepting applicant data. */
function assertPublicVacancyDetails(
  vacancy: Pick<VacancyInput, "description" | "requirements">,
): void {
  if (hasPublicVacancyDetails(vacancy)) return;
  throw new TRPCError({
    code: "BAD_REQUEST",
    message: appErrorMessage({
      what: "لا يمكن نشر الوظيفة",
      why: `يلزم وصف تفصيلي لا يقل عن ${MIN_PUBLIC_VACANCY_DESCRIPTION_CHARS} حرفاً ومتطلبات أساسية لا تقل عن ${MIN_PUBLIC_VACANCY_REQUIREMENTS_CHARS} أحرف`,
      doThis: "أضف مهام الوظيفة ومتطلباتها بوضوح ثم احفظ الإعلان من جديد",
    }),
  });
}

/** الوظائف المنشورة فقط، مرتّبةً للعرض العام (المعرض). بلا حقول إدارية حسّاسة زائدة. */
export async function listOpenVacancies() {
  const db = requireDb();
  const vacancies = await db
    .select()
    .from(jobVacancies)
    .where(eq(jobVacancies.isPublished, true))
    .orderBy(
      asc(jobVacancies.sortOrder),
      desc(jobVacancies.createdAt),
      desc(jobVacancies.id),
    );
  return vacancies.filter(hasPublicVacancyDetails);
}

/** كل الوظائف (إدارة HR) — منشورة وغير منشورة — مرتّبة للوحة الإدارة. */
export async function listVacancies(
  onlyPublished?: boolean,
  scope: CompanyBranchScope = COMPANY_SCOPE,
) {
  const db = requireDb();
  const conds = [];
  if (onlyPublished) conds.push(eq(jobVacancies.isPublished, true));
  const branch = vacancyScopeCondition(scope);
  if (branch) conds.push(branch);
  const where = conds.length ? and(...conds) : undefined;
  const vacancies = await db
    .select()
    .from(jobVacancies)
    .where(where)
    .orderBy(
      asc(jobVacancies.sortOrder),
      desc(jobVacancies.createdAt),
      desc(jobVacancies.id),
    );
  // Older records can predate the detailed-public-vacancy rule. Do not let a
  // stored `isPublished` flag conceal that they are absent from /apply.
  return vacancies.map((vacancy) => ({
    ...vacancy,
    publicPublicationStatus: publicVacancyPublicationStatus(vacancy),
  }));
}

export async function getVacancy(
  id: number,
  scope: CompanyBranchScope = COMPANY_SCOPE,
) {
  const db = requireDb();
  const [v] = await db
    .select()
    .from(jobVacancies)
    .where(vacancyByIdCondition(id, scope))
    .limit(1);
  return v ?? null;
}

/** عدد المتقدّمين المرتبطين بكل وظيفة — لعرضه على لوحة الإدارة. */
export async function vacancyApplicantCounts(
  scope: CompanyBranchScope = COMPANY_SCOPE,
): Promise<Record<number, number>> {
  const db = requireDb();
  const rows = await db
    .select({ vacancyId: jobApplicants.vacancyId })
    .from(jobApplicants)
    .leftJoin(jobVacancies, eq(jobApplicants.vacancyId, jobVacancies.id))
    .where(vacancyScopeCondition(scope));
  const out: Record<number, number> = {};
  for (const r of rows) {
    if (r.vacancyId != null) out[r.vacancyId] = (out[r.vacancyId] ?? 0) + 1;
  }
  return out;
}

function normalizeVacancy(input: VacancyInput) {
  const title = input.title.trim();
  if (!title) throw new Error("عنوان الوظيفة مطلوب");
  return {
    title,
    department: input.department?.trim() || null,
    employmentType: input.employmentType?.trim() || "full_time",
    location: input.location?.trim() || null,
    branchId: input.branchId ?? null,
    summary: input.summary?.trim() || null,
    description: input.description?.trim() || null,
    requirements: input.requirements?.trim() || null,
    openings:
      input.openings != null ? Math.max(1, Math.trunc(input.openings)) : 1,
    imageUrl: input.imageUrl?.trim() || null,
    isPublished: input.isPublished ?? false,
    sortOrder: input.sortOrder != null ? Math.trunc(input.sortOrder) : 0,
  };
}

export async function createVacancy(
  input: VacancyInput,
  scope: CompanyBranchScope = COMPANY_SCOPE,
) {
  const db = requireDb();
  const branchId = resolveTargetBranch(scope, input.branchId, {
    required: false,
  });
  const vacancy = normalizeVacancy({ ...input, branchId });
  if (vacancy.isPublished) assertPublicVacancyDetails(vacancy);
  const [res] = await db.insert(jobVacancies).values(vacancy);
  return getVacancy(extractInsertId(res), scope);
}

export async function updateVacancy(
  id: number,
  input: VacancyInput,
  scope: CompanyBranchScope = COMPANY_SCOPE,
) {
  const db = requireDb();
  const existing = await getVacancy(id, scope);
  if (!existing)
    throw new TRPCError({ code: "NOT_FOUND", message: "الوظيفة غير موجودة" });
  const branchId = input.branchId === undefined
    ? existing.branchId
    : resolveTargetBranch(scope, input.branchId, {
        required: false,
      });
  const sortOrder = input.sortOrder === undefined ? existing.sortOrder : input.sortOrder;
  const vacancy = normalizeVacancy({ ...input, branchId, sortOrder });
  if (vacancy.isPublished) assertPublicVacancyDetails(vacancy);
  await db
    .update(jobVacancies)
    .set(vacancy)
    .where(vacancyByIdCondition(id, scope));
  return getVacancy(id, scope);
}

/** نشر/إخفاء وظيفة عن المعرض العام دون حذفها. */
export async function setVacancyPublished(
  id: number,
  isPublished: boolean,
  scope: CompanyBranchScope = COMPANY_SCOPE,
) {
  const db = requireDb();
  const existing = await getVacancy(id, scope);
  if (!existing)
    throw new TRPCError({ code: "NOT_FOUND", message: "الوظيفة غير موجودة" });
  if (isPublished) assertPublicVacancyDetails(existing);
  await db
    .update(jobVacancies)
    .set({ isPublished })
    .where(vacancyByIdCondition(id, scope));
  return getVacancy(id, scope);
}

/** حذف وظيفة. المتقدّمون المرتبطون بها يبقون (vacancyId يصبح NULL عبر ON DELETE — لكنّا نفصلهم يدوياً للأمان). */
export async function deleteVacancy(
  id: number,
  scope: CompanyBranchScope = COMPANY_SCOPE,
) {
  return withTx(async (tx) => {
    const [existing] = await tx
      .select({ id: jobVacancies.id })
      .from(jobVacancies)
      .where(vacancyByIdCondition(id, scope))
      .for("update")
      .limit(1);
    if (!existing)
      throw new TRPCError({ code: "NOT_FOUND", message: "الوظيفة غير موجودة" });
    // افصل المتقدّمين عن الوظيفة قبل حذفها (يحفظ عنوان الوظيفة المخزّن في jobTitle ويرفع قيد المفتاح الأجنبي).
    await tx
      .update(jobApplicants)
      .set({ vacancyId: null })
      .where(eq(jobApplicants.vacancyId, id));
    await tx.delete(jobVacancies).where(eq(jobVacancies.id, id));
    return { id };
  });
}
