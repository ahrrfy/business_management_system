/* ============================================================================
 * خطط العمولات وإسناداتها — وحدة «الأهداف والعمولات» (S1)
 *
 * السياسة المعتمدة (قرارات المالك ٦/٧/٢٦):
 *  - الخطة: أساس NET_SALES (صافي المبيعات − المرتجعات) — enum يحجز COLLECTED/PROFIT
 *    مستقبلاً والمحرّك يرفض غير NET_SALES صراحةً.
 *  - نمطا شرائح: TARGET_PCT (العتبة = نسبة تحقيق الهدف ٪) أو AMOUNT_SLAB (العتبة =
 *    صافي مبيعات بالدينار). النسبة تُطبَّق على **كامل** الأساس الفعلي (لا شرائح هامشية)
 *    + مكافأة مقطوعة اختيارية للشريحة — بساطة يفهمها الموظف.
 *  - رتابة إلزامية: النِّسَب والمكافآت لا تتناقص مع صعود العتبات ⇒ يستحيل «بِع أكثر
 *    تربح أقل» (تحقّق بنيوي عند الحفظ لا عند الاحتساب).
 *  - إسناد واحد مفتوح لكل موظف: فترات شهرية YYYY-MM، الإسناد الجديد يُغلق المفتوح
 *    السابق آلياً عند prevPeriod(from). منع التداخل تطبيقياً تحت قفل FOR UPDATE على
 *    صفّ الموظف (MySQL بلا قيد استبعاد مدى) — التسلسل يمنع سباق إسنادين متزامنين.
 *  - الإسناد يشترط employees.userId (نسبة المبيعات تتبع users.id في الدفتر).
 *
 * الحذف الناعم فقط للخطط (isActive=false): أسطر التشغيلات والإسنادات التاريخية
 * تُشير إليها بـFK — الحذف الفيزيائي محظور بنيوياً.
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { fullEmployeeName } from "@shared/hr";
import {
  branches,
  commissionAssignments,
  commissionPlans,
  commissionPlanTiers,
  commissionRunLines,
  commissionRuns,
  employees,
} from "../../../drizzle/schema";
import { extractInsertId } from "../../lib/insertId";
import { logAuditTx } from "../auditService";
import { money, toDbMoney } from "../money";
import { requireDb, withTx, type Actor } from "../tx";
import {
  assertNotSelfBeneficiary,
  resolveSelfDealingActorTx,
} from "../hr/selfDealingGuard";
import { assertCommissionPeriodMutableTx, assertPeriod, prevPeriod } from "./period";
import { assertCompanyCommissionAuthority } from "./scope";

export const PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER = "[PLAN_UPDATED_NEEDS_RECOMPUTE]";
export const UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER = "[UPSTREAM_REOPENED_NEEDS_RECOMPUTE]";

export type TierMode = "TARGET_PCT" | "AMOUNT_SLAB";
export type PlanBasis = "NET_SALES" | "COLLECTED" | "PROFIT";

export interface PlanTierInput {
  /** العتبة الدنيا للشريحة: نسبة إنجاز ٪ (TARGET_PCT) أو مبلغ دينار (AMOUNT_SLAB). */
  threshold: string;
  /** نسبة العمولة ٪ على كامل الأساس (0..100، حتى ٤ منازل عشرية). */
  ratePct: string;
  /** مكافأة مقطوعة تُضاف عند بلوغ الشريحة (≥ 0). */
  fixedBonus: string;
}

export interface CreatePlanInput {
  name: string;
  basis?: PlanBasis;
  tierMode: TierMode;
  tiers: PlanTierInput[];
  perInvoiceFixedAmount?: string;
  perInvoiceMinNetAmount?: string;
  bountyPerWorkOrder?: string;
  bountyPerOnlineOrder?: string;
  cashierBalancingAllowance?: string;
  cashierDisqualificationThreshold?: string;
  notes?: string | null;
}

export interface UpdatePlanInput extends CreatePlanInput {
  planId: number;
}

const MAX_TIERS = 12;
/** سقف عتبة النسبة المئوية (TARGET_PCT): ١٠٠٠٪ إنجاز — أي مسرّع واقعي دونه. */
const MAX_PCT_THRESHOLD = new Decimal(1000);
/** سقف مبالغ الدينار (عتبة/مكافأة) — يطابق decimal(15,2). */
const MAX_IQD = new Decimal("9999999999999.99");

function assertPlanName(name: string): string {
  const n = name?.trim();
  if (!n) throw new TRPCError({ code: "BAD_REQUEST", message: "اسم الخطة مطلوب." });
  if (n.length > 120) throw new TRPCError({ code: "BAD_REQUEST", message: "اسم الخطة أطول من ١٢٠ حرفاً." });
  return n;
}

function validateNonNegMoney(raw: string | undefined, label: string, fallback = "0"): Decimal {
  const val = money(raw ?? fallback);
  if (val.lt(0) || val.gt(MAX_IQD)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: `قيمة «${label}» خارج الحدود المسموحة`,
        why: `القيمة المُدخلة (${val.toFixed(2)}) يجب أن تكون موجبة أو صفراً ولا تتجاوز الحد الأقصى للعملة.`,
        doThis: "أدخل مبلغاً صحيحاً موجباً أو اتركه صفراً ثم أعد حفظ الخطة.",
      }),
    });
  }
  return val;
}

function validatePlanExtras(input: CreatePlanInput) {
  const basis: PlanBasis = input.basis ?? "NET_SALES";
  if (basis !== "NET_SALES" && basis !== "COLLECTED" && basis !== "PROFIT") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "أساس احتساب خطة العمولات غير صالح",
        why: `الأساس «${String(basis)}» غير مدعوم في محرك العمولات.`,
        doThis: "اختر أحد الأسس المعتمدة (صافي المبيعات، التحصيل الفعلي، أو صافي الربح) ثم أعد الحفظ.",
      }),
    });
  }
  const perInvoiceFixedAmount = validateNonNegMoney(input.perInvoiceFixedAmount, "عمولة الفاتورة الواحدة المقطوعة");
  const perInvoiceMinNetAmount = validateNonNegMoney(input.perInvoiceMinNetAmount, "الحد الأدنى لصافي الفاتورة");
  const bountyPerWorkOrder = validateNonNegMoney(input.bountyPerWorkOrder, "حافز أمر الشغل");
  const bountyPerOnlineOrder = validateNonNegMoney(input.bountyPerOnlineOrder, "حافز طلب المتجر");
  const cashierBalancingAllowance = validateNonNegMoney(input.cashierBalancingAllowance, "حافز مطابقة درج الكاشير");
  const cashierDisqualificationThreshold = validateNonNegMoney(
    input.cashierDisqualificationThreshold,
    "سقف التسامح للعجز النقدي",
    "5000",
  );
  const hasNonTierIncentive =
    perInvoiceFixedAmount.gt(0) ||
    bountyPerWorkOrder.gt(0) ||
    bountyPerOnlineOrder.gt(0) ||
    cashierBalancingAllowance.gt(0);
  return {
    basis,
    perInvoiceFixedAmount,
    perInvoiceMinNetAmount,
    bountyPerWorkOrder,
    bountyPerOnlineOrder,
    cashierBalancingAllowance,
    cashierDisqualificationThreshold,
    hasNonTierIncentive,
  };
}

/** تحقّق شرائح الخطة: تصاعد صارم للعتبات + رتابة النِّسَب والمكافآت + الحدود العقلانية. */
function validateTiers(
  tierMode: TierMode,
  tiers: PlanTierInput[],
  hasNonTierIncentive = false,
): { threshold: Decimal; ratePct: Decimal; fixedBonus: Decimal }[] {
  if (!Array.isArray(tiers) || tiers.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الخطة تحتاج شريحة واحدة على الأقل." });
  }
  if (tiers.length > MAX_TIERS) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `عدد الشرائح يتجاوز الحدّ (${MAX_TIERS}).` });
  }
  const parsed = tiers.map((t, i) => {
    const threshold = money(t.threshold);
    const ratePct = money(t.ratePct);
    const fixedBonus = money(t.fixedBonus);
    if (threshold.lt(0)) throw new TRPCError({ code: "BAD_REQUEST", message: `عتبة الشريحة ${i + 1} سالبة.` });
    const thresholdCap = tierMode === "TARGET_PCT" ? MAX_PCT_THRESHOLD : MAX_IQD;
    if (threshold.gt(thresholdCap)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `عتبة الشريحة ${i + 1} تتجاوز الحدّ المعقول.` });
    }
    if (ratePct.lt(0) || ratePct.gt(100)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `نسبة الشريحة ${i + 1} يجب أن تكون بين 0 و100.` });
    }
    if (fixedBonus.lt(0) || fixedBonus.gt(MAX_IQD)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `مكافأة الشريحة ${i + 1} خارج الحدود.` });
    }
    if (ratePct.isZero() && fixedBonus.isZero() && tiers.length === 1 && !hasNonTierIncentive) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "خطة بشريحة واحدة صفرية النسبة والمكافأة بلا عمولة فاتورة أو حافز لا معنى لها." });
    }
    return { threshold, ratePct, fixedBonus };
  });
  for (let i = 1; i < parsed.length; i++) {
    if (!parsed[i].threshold.gt(parsed[i - 1].threshold)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "عتبات الشرائح يجب أن تكون تصاعدية بلا تكرار." });
    }
    // الرتابة: النسبة على كامل الأساس ⇒ أي هبوط في النسبة أو المكافأة مع صعود العتبة
    // يخلق منطقة «بِع أكثر تربح أقل» — نرفضها بنيوياً هنا لا في المحرّك.
    if (parsed[i].ratePct.lt(parsed[i - 1].ratePct)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "نسب الشرائح لا يجوز أن تتناقص مع صعود العتبة." });
    }
    if (parsed[i].fixedBonus.lt(parsed[i - 1].fixedBonus)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "مكافآت الشرائح لا يجوز أن تتناقص مع صعود العتبة." });
    }
  }
  return parsed;
}

/** تسلسل ratePct بدقّة ٤ منازل (عمود decimal(7,4)) — toDbMoney يقصّ على منزلتين فلا يصلح هنا. */
function toDbRatePct(v: Decimal): string {
  return v.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

/* ─────────────────────────── قراءة ─────────────────────────── */

export interface PlanTierRow {
  id: number;
  sort: number;
  threshold: string;
  ratePct: string;
  fixedBonus: string;
}

export interface PlanListRow {
  id: number;
  name: string;
  basis: PlanBasis;
  tierMode: TierMode;
  perInvoiceFixedAmount: string;
  perInvoiceMinNetAmount: string;
  bountyPerWorkOrder: string;
  bountyPerOnlineOrder: string;
  cashierBalancingAllowance: string;
  cashierDisqualificationThreshold: string;
  isActive: boolean;
  notes: string | null;
  createdAt: string;
  tiers: PlanTierRow[];
  /** عدد الإسنادات المفتوحة (effectiveTo IS NULL) — «مُسنَدة لمن الآن». */
  openAssignments: number;
}

export async function listPlans(scopedBranchId: number | null = null): Promise<PlanListRow[]> {
  const db = requireDb();
  const plans = await db.select().from(commissionPlans).orderBy(desc(commissionPlans.isActive), asc(commissionPlans.name));
  if (plans.length === 0) return [];

  const tiers = await db.select().from(commissionPlanTiers).orderBy(asc(commissionPlanTiers.planId), asc(commissionPlanTiers.sort));
  const openCounts = await db
    .select({ planId: commissionAssignments.planId, cnt: sql<number>`COUNT(*)` })
    .from(commissionAssignments)
    .innerJoin(employees, eq(employees.id, commissionAssignments.employeeId))
    .where(
      and(
        isNull(commissionAssignments.effectiveTo),
        scopedBranchId == null ? undefined : eq(employees.branchId, scopedBranchId),
      ),
    )
    .groupBy(commissionAssignments.planId);
  const countByPlan = new Map(openCounts.map((r) => [Number(r.planId), Number(r.cnt)]));

  const tiersByPlan = new Map<number, PlanTierRow[]>();
  for (const t of tiers) {
    const list = tiersByPlan.get(Number(t.planId)) ?? [];
    list.push({ id: Number(t.id), sort: t.sort, threshold: t.threshold, ratePct: t.ratePct, fixedBonus: t.fixedBonus });
    tiersByPlan.set(Number(t.planId), list);
  }

  return plans.map((p) => ({
    id: Number(p.id),
    name: p.name,
    basis: p.basis,
    tierMode: p.tierMode,
    perInvoiceFixedAmount: toDbMoney(p.perInvoiceFixedAmount ?? "0"),
    perInvoiceMinNetAmount: toDbMoney(p.perInvoiceMinNetAmount ?? "0"),
    bountyPerWorkOrder: toDbMoney(p.bountyPerWorkOrder ?? "0"),
    bountyPerOnlineOrder: toDbMoney(p.bountyPerOnlineOrder ?? "0"),
    cashierBalancingAllowance: toDbMoney(p.cashierBalancingAllowance ?? "0"),
    cashierDisqualificationThreshold: toDbMoney(p.cashierDisqualificationThreshold ?? "5000"),
    isActive: p.isActive,
    notes: p.notes ?? null,
    createdAt: p.createdAt.toISOString(),
    tiers: tiersByPlan.get(Number(p.id)) ?? [],
    openAssignments: countByPlan.get(Number(p.id)) ?? 0,
  }));
}

/* ─────────────────────────── كتابة الخطط ─────────────────────────── */

export async function createPlan(input: CreatePlanInput, actor: Actor): Promise<{ planId: number }> {
  const name = assertPlanName(input.name);
  const extras = validatePlanExtras(input);
  const tiers = validateTiers(input.tierMode, input.tiers, extras.hasNonTierIncentive);
  const notes = input.notes?.trim() || null;
  if (notes && notes.length > 255) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الملاحظات أطول من ٢٥٥ حرفاً." });
  }
  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    assertCompanyCommissionAuthority({
      role: verifiedActor.role ?? actor.role ?? "user",
      branchId: verifiedActor.branchId ?? actor.branchId,
      isOwner: verifiedActor.isOwner,
    });
    const res = await tx.insert(commissionPlans).values({
      name,
      basis: extras.basis,
      tierMode: input.tierMode,
      perInvoiceFixedAmount: toDbMoney(extras.perInvoiceFixedAmount),
      perInvoiceMinNetAmount: toDbMoney(extras.perInvoiceMinNetAmount),
      bountyPerWorkOrder: toDbMoney(extras.bountyPerWorkOrder),
      bountyPerOnlineOrder: toDbMoney(extras.bountyPerOnlineOrder),
      cashierBalancingAllowance: toDbMoney(extras.cashierBalancingAllowance),
      cashierDisqualificationThreshold: toDbMoney(extras.cashierDisqualificationThreshold),
      isActive: true,
      notes,
      createdBy: actor.userId,
    });
    const planId = extractInsertId(res);
    if (tiers.length > 0) {
      await tx.insert(commissionPlanTiers).values(
        tiers.map((t, i) => ({
          planId,
          sort: i,
          threshold: toDbMoney(t.threshold),
          ratePct: toDbRatePct(t.ratePct),
          fixedBonus: toDbMoney(t.fixedBonus),
        })),
      );
    }
    return { planId };
  });
}

export async function updatePlan(
  input: UpdatePlanInput,
  actor: Actor,
): Promise<{
  planId: number;
  affectedDraftRuns: { runId: number; period: string }[];
}> {
  const name = assertPlanName(input.name);
  const extras = validatePlanExtras(input);
  const tiers = validateTiers(input.tierMode, input.tiers, extras.hasNonTierIncentive);
  const notes = input.notes?.trim() || null;
  if (notes && notes.length > 255) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الملاحظات أطول من ٢٥٥ حرفاً." });
  }
  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    assertCompanyCommissionAuthority({
      role: verifiedActor.role ?? actor.role ?? "user",
      branchId: verifiedActor.branchId ?? actor.branchId,
      isOwner: verifiedActor.isOwner,
    });
    // ترتيب الأقفال الكلي (مطابق لـ computeCommissionRun): نقفل مسودّات التشغيلات قبل خطة العمولة
    // لتفادي أي تقاطع أقفال مع احتساب متزامن يحمل قفل التشغيلة ويحتاج قفلاً مشتركاً على الخطة (FK planId).
    const openDrafts = await tx
      .select({
        id: commissionRuns.id,
        period: commissionRuns.period,
        notes: commissionRuns.notes,
      })
      .from(commissionRuns)
      .where(eq(commissionRuns.status, "draft"))
      .orderBy(asc(commissionRuns.period), asc(commissionRuns.id))
      .for("update");
    const [plan] = await tx.select().from(commissionPlans).where(eq(commissionPlans.id, input.planId)).for("update");
    if (!plan) throw new TRPCError({ code: "NOT_FOUND", message: "الخطة غير موجودة." });

    // استبدال الشرائح كاملاً: أسطر التشغيلات المعتمدة لقطات مستقلة (ratePct/fixedBonus/tierIndex
    // منسوخة فيها) ⇒ تعديل الشرائح آمن تاريخياً؛ المسودّات تُعاد بحسابها الجديد عند recompute.
    await tx.delete(commissionPlanTiers).where(eq(commissionPlanTiers.planId, input.planId));
    if (tiers.length > 0) {
      await tx.insert(commissionPlanTiers).values(
        tiers.map((t, i) => ({
          planId: input.planId,
          sort: i,
          threshold: toDbMoney(t.threshold),
          ratePct: toDbRatePct(t.ratePct),
          fixedBonus: toDbMoney(t.fixedBonus),
        })),
      );
    }
    await tx
      .update(commissionPlans)
      .set({
        name,
        basis: extras.basis,
        tierMode: input.tierMode,
        perInvoiceFixedAmount: toDbMoney(extras.perInvoiceFixedAmount),
        perInvoiceMinNetAmount: toDbMoney(extras.perInvoiceMinNetAmount),
        bountyPerWorkOrder: toDbMoney(extras.bountyPerWorkOrder),
        bountyPerOnlineOrder: toDbMoney(extras.bountyPerOnlineOrder),
        cashierBalancingAllowance: toDbMoney(extras.cashierBalancingAllowance),
        cashierDisqualificationThreshold: toDbMoney(extras.cashierDisqualificationThreshold),
        notes,
      })
      .where(eq(commissionPlans.id, input.planId));

    // وسم المسودّات المفتوحة التي تشير إلى هذه الخطة حتى تنتبه الواجهة لضرورة إعادة الاحتساب
    const affectedDraftRuns: { runId: number; period: string }[] = [];
    if (openDrafts.length > 0) {
      const [refLines, planAssignments] = await Promise.all([
        tx
          .select({ runId: commissionRunLines.runId })
          .from(commissionRunLines)
          .where(eq(commissionRunLines.planId, input.planId)),
        tx
          .select({
            effectiveFrom: commissionAssignments.effectiveFrom,
            effectiveTo: commissionAssignments.effectiveTo,
          })
          .from(commissionAssignments)
          .where(eq(commissionAssignments.planId, input.planId)),
      ]);
      const lineRunIds = new Set(refLines.map((l) => Number(l.runId)));
      for (const dr of openDrafts) {
        const coveredByAssignment = planAssignments.some(
          (a) =>
            a.effectiveFrom <= dr.period &&
            (a.effectiveTo == null || a.effectiveTo >= dr.period),
        );
        if (!lineRunIds.has(Number(dr.id)) && !coveredByAssignment) continue;
        affectedDraftRuns.push({ runId: Number(dr.id), period: dr.period });
        const curNotes = String(dr.notes ?? "").trim();
        if (!curNotes.includes(PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER)) {
          const nextNotes = curNotes
            ? `${curNotes} | ${PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER}`
            : PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER;
          await tx
            .update(commissionRuns)
            .set({ notes: nextNotes })
            .where(eq(commissionRuns.id, dr.id));
        }
      }
    }

    return { planId: input.planId, affectedDraftRuns };
  });
}

export async function setPlanActive(
  planId: number,
  isActive: boolean,
  actor?: Actor,
): Promise<void> {
  await withTx(async (tx) => {
    if (actor) {
      const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
      assertCompanyCommissionAuthority({
        role: verifiedActor.role ?? actor.role ?? "user",
        branchId: verifiedActor.branchId ?? actor.branchId,
        isOwner: verifiedActor.isOwner,
      });
    }
    const [plan] = await tx.select().from(commissionPlans).where(eq(commissionPlans.id, planId)).for("update");
    if (!plan) throw new TRPCError({ code: "NOT_FOUND", message: "الخطة غير موجودة." });
    await tx.update(commissionPlans).set({ isActive }).where(eq(commissionPlans.id, planId));
  });
}

/* ─────────────────────────── الإسنادات ─────────────────────────── */

export interface AssignmentBoardRow {
  employeeId: number;
  employeeName: string;
  position: string | null;
  branchName: string | null;
  /** حالة التوظيف — الواجهة تعلّم «في إجازة» ولا تعرض «منتهي الخدمة» أصلاً. */
  employmentStatus: "active" | "leave" | "terminated";
  assignment: {
    id: number;
    planId: number;
    planName: string;
    planIsActive: boolean;
    effectiveFrom: string;
  } | null;
}

/** لوحة الإسناد: كل موظف مرتبط بحساب مستخدم (شرط نسبة المبيعات) غير منتهي الخدمة،
 *  مع إسناده المفتوح إن وُجد. الاستعلام واحد مجمَّع — لا N+1. */
export async function listAssignmentBoard(scopedBranchId: number | null = null): Promise<AssignmentBoardRow[]> {
  const db = requireDb();
  const rows = await db
    .select({
      employeeId: employees.id,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      position: employees.position,
      employmentStatus: employees.employmentStatus,
      branchName: branches.name,
      assignmentId: commissionAssignments.id,
      planId: commissionAssignments.planId,
      planName: commissionPlans.name,
      planIsActive: commissionPlans.isActive,
      effectiveFrom: commissionAssignments.effectiveFrom,
    })
    .from(employees)
    .leftJoin(branches, eq(branches.id, employees.branchId))
    .leftJoin(
      commissionAssignments,
      and(eq(commissionAssignments.employeeId, employees.id), isNull(commissionAssignments.effectiveTo)),
    )
    .leftJoin(commissionPlans, eq(commissionPlans.id, commissionAssignments.planId))
    .where(
      and(
        sql`${employees.userId} IS NOT NULL`,
        sql`${employees.employmentStatus} <> 'terminated'`,
        scopedBranchId == null ? undefined : eq(employees.branchId, scopedBranchId),
      ),
    )
    .orderBy(asc(employees.firstName));

  return rows.map((r) => ({
    employeeId: Number(r.employeeId),
    employeeName: fullEmployeeName(r),
    position: r.position ?? null,
    branchName: r.branchName ?? null,
    employmentStatus: r.employmentStatus,
    assignment:
      r.assignmentId != null
        ? {
            id: Number(r.assignmentId),
            planId: Number(r.planId),
            planName: r.planName ?? "",
            planIsActive: Boolean(r.planIsActive ?? true),
            effectiveFrom: r.effectiveFrom ?? "",
          }
        : null,
  }));
}

export interface AssignPlanInput {
  employeeId: number;
  planId: number;
  /** أول شهر يسري فيه الإسناد (YYYY-MM). */
  effectiveFrom: string;
}

export interface AssignPlanResult {
  assignmentId: number;
  /** الإسناد المفتوح السابق الذي أُغلق آلياً (إن وُجد) — للتوثيق في الواجهة والتدقيق. */
  closedPrevious: { assignmentId: number; planId: number; closedAt: string } | null;
}

export async function assignPlan(
  input: AssignPlanInput,
  actor: Actor,
  scopedBranchId: number | null = null,
): Promise<AssignPlanResult> {
  const from = assertPeriod(input.effectiveFrom);
  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    await assertCommissionPeriodMutableTx(tx, from, { checkOnOrAfter: true });
    const [emp] = await tx.select().from(employees).where(eq(employees.id, input.employeeId)).for("update");
    if (!emp) throw new TRPCError({ code: "NOT_FOUND", message: "الموظف غير موجود." });
    assertNotSelfBeneficiary(verifiedActor, emp.userId, {
      what: "غير مصرّح بإسناد خطة عمولة لنفسك",
      why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر تغيير خطة عمولاتك الشخصية بنفسك لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مسؤول مخوّل آخر إسناد خطة العمولة",
    });
    if (scopedBranchId != null && Number(emp.branchId) !== scopedBranchId) {
      throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن تعديل إسناد موظف في فرع آخر." });
    }
    if (emp.userId == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "الموظف غير مرتبط بحساب مستخدم — اربطه أولاً من شاشة الموظف؛ نسبة المبيعات تتبع حساب المستخدم.",
      });
    }
    if (emp.employmentStatus === "terminated") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا يُسنَد لموظف منتهي الخدمة." });
    }
    const [plan] = await tx.select().from(commissionPlans).where(eq(commissionPlans.id, input.planId)).limit(1);
    if (!plan) throw new TRPCError({ code: "NOT_FOUND", message: "الخطة غير موجودة." });
    if (!plan.isActive) throw new TRPCError({ code: "BAD_REQUEST", message: "الخطة غير فعّالة — فعّلها أولاً." });

    const existing = await tx
      .select()
      .from(commissionAssignments)
      .where(eq(commissionAssignments.employeeId, input.employeeId));

    let closedPrevious: AssignPlanResult["closedPrevious"] = null;
    for (const a of existing) {
      if (a.effectiveTo == null) {
        if (Number(a.planId) === input.planId && a.effectiveFrom <= from) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "هذه الخطة مُسنَدة فعلاً لهذا الموظف." });
        }
        if (a.effectiveFrom >= from) {
          // إغلاقه عند prevPeriod(from) يعطي مدىً فارغاً/سالباً ⇒ نرفض بدل تخريب التاريخ.
          throw new TRPCError({
            code: "CONFLICT",
            message: `يوجد إسناد مفتوح يبدأ في ${a.effectiveFrom} — أنهِه أولاً أو اختر شهراً بعده.`,
          });
        }
        const closeAt = prevPeriod(from);
        await tx
          .update(commissionAssignments)
          .set({ effectiveTo: closeAt })
          .where(eq(commissionAssignments.id, a.id));
        closedPrevious = { assignmentId: Number(a.id), planId: Number(a.planId), closedAt: closeAt };
      } else if (a.effectiveTo >= from) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `يتقاطع مع إسناد سابق ساري حتى ${a.effectiveTo} — اختر شهراً بعده.`,
        });
      }
    }

    const res = await tx.insert(commissionAssignments).values({
      employeeId: input.employeeId,
      planId: input.planId,
      effectiveFrom: from,
      effectiveTo: null,
      createdBy: actor.userId,
    });
    return { assignmentId: extractInsertId(res), closedPrevious };
  });
}

export interface EndAssignmentInput {
  assignmentId: number;
  /** آخر شهر يسري فيه الإسناد (YYYY-MM، شاملاً). */
  effectiveTo: string;
}

export async function endAssignment(
  input: EndAssignmentInput,
  scopedBranchId: number | null = null,
  actor?: Actor,
): Promise<void> {
  const to = assertPeriod(input.effectiveTo);
  await withTx(async (tx) => {
    const verifiedActor = actor
      ? await resolveSelfDealingActorTx(tx, actor)
      : null;
    const [a] = await tx
      .select()
      .from(commissionAssignments)
      .where(eq(commissionAssignments.id, input.assignmentId))
      .for("update");
    if (!a) throw new TRPCError({ code: "NOT_FOUND", message: "الإسناد غير موجود." });
    if (scopedBranchId != null || verifiedActor != null) {
      const [emp] = await tx
        .select({ branchId: employees.branchId, userId: employees.userId })
        .from(employees)
        .where(eq(employees.id, a.employeeId))
        .limit(1);
      if (scopedBranchId != null && (!emp || Number(emp.branchId) !== scopedBranchId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن إنهاء إسناد موظف في فرع آخر." });
      }
      if (verifiedActor) {
        assertNotSelfBeneficiary(verifiedActor, emp?.userId, {
          what: "غير مصرّح بإنهاء إسناد خطة عمولتك بنفسك",
          why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر تعديل أو إنهاء إسناد خطة عمولتك الشخصية بنفسك لغير المالك النشط",
          doThis: "اطلب من مالك النظام أو مسؤول مخوّل آخر تعديل الإسناد",
        });
      }
    }
    if (a.effectiveTo != null) throw new TRPCError({ code: "BAD_REQUEST", message: "الإسناد مُنهى فعلاً." });
    if (to < a.effectiveFrom) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "شهر الإنهاء قبل شهر البدء." });
    }
    await assertCommissionPeriodMutableTx(tx, to, { checkOnOrAfter: true });
    await tx.update(commissionAssignments).set({ effectiveTo: to }).where(eq(commissionAssignments.id, input.assignmentId));
  });
}

export interface ReplaceAssignmentInput {
  assignmentId: number;
  planId: number;
  reason?: string | null;
}

/**
 * تصحيح إسناد خاطئ في شهر بدايته نفسه (استبدال الخطة في مكانها) حين لا توجد تشغيلة عمولات
 * معتمدة لشهر البداية أو ما بعده. يسمح بتصحيح الربط فوراً دون الاضطرار للانتظار شهراً تالياً.
 */
export async function replaceAssignment(
  input: ReplaceAssignmentInput,
  actor: Actor,
  scopedBranchId: number | null = null,
): Promise<{
  assignmentId: number;
  employeeId: number;
  oldPlanId: number;
  newPlanId: number;
  effectiveFrom: string;
  affectedDraftPeriods: string[];
}> {
  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    const [previewAssign] = await tx
      .select({ employeeId: commissionAssignments.employeeId })
      .from(commissionAssignments)
      .where(eq(commissionAssignments.id, input.assignmentId))
      .limit(1);
    if (!previewAssign) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تصحيح إسناد خطة العمولة",
          why: `لم يُعثر على سجل إسناد بالمعرّف #${input.assignmentId}`,
          doThis: "حدّث لوحة الإسناد وتحقق من بقاء الإسناد قبل إعادة المحاولة",
        }),
      });
    }

    // Lock employees BEFORE commissionAssignments to match assignPlan's lock order.
    const [emp] = await tx
      .select({ id: employees.id, branchId: employees.branchId, userId: employees.userId })
      .from(employees)
      .where(eq(employees.id, previewAssign.employeeId))
      .for("update")
      .limit(1);
    if (!emp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تصحيح إسناد خطة العمولة",
          why: `الموظف المرتبط بالإسناد (#${previewAssign.employeeId}) غير موجود في سجل الموظفين`,
          doThis: "حدّث الصفحة وراجع ملف الموظف في شاشة الموارد البشرية",
        }),
      });
    }

    const [a] = await tx
      .select()
      .from(commissionAssignments)
      .where(eq(commissionAssignments.id, input.assignmentId))
      .for("update");
    if (!a) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تصحيح إسناد خطة العمولة",
          why: `لم يُعثر على سجل إسناد بالمعرّف #${input.assignmentId}`,
          doThis: "حدّث لوحة الإسناد وتحقق من بقاء الإسناد قبل إعادة المحاولة",
        }),
      });
    }
    if (scopedBranchId != null && Number(emp.branchId) !== scopedBranchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح بتصحيح إسناد هذا الموظف",
          why: "الموظف يتبع فرعاً آخر خارج نطاق صلاحية فرعك",
          doThis: "اطلب من مدير فرع الموظف أو الإدارة المركزية تنفيذ التصحيح",
        }),
      });
    }
    assertNotSelfBeneficiary(verifiedActor, emp.userId, {
      what: "غير مصرّح بتعديل إسناد خطة عمولتك بنفسك",
      why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر تعديل خطة عمولتك الشخصية بنفسك لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مسؤول مخوّل آخر تصحيح الإسناد",
    });

    await assertCommissionPeriodMutableTx(tx, a.effectiveFrom, { checkOnOrAfter: true });

    if (Number(a.planId) === Number(input.planId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يوجد تغيير في خطة العمولة المختارة",
          why: "الخطة الجديدة مطابقة للخطة المُسنَدة حالياً للموظف",
          doThis: "اختر خطة عمولة مختلفة أو أغلق نافذة التصحيح",
        }),
      });
    }
    const [newPlan] = await tx
      .select()
      .from(commissionPlans)
      .where(eq(commissionPlans.id, input.planId))
      .limit(1);
    if (!newPlan) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر استبدال خطة العمولة",
          why: `لم يُعثر على خطة عمولات بالمعرّف #${input.planId}`,
          doThis: "حدّث قائمة الخطط واختر خطة قائمة ثم أعد الحفظ",
        }),
      });
    }
    if (!newPlan.isActive) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إسناد خطة عمولة معطّلة",
          why: `الخطة «${newPlan.name}» غير فعّالة حالياً`,
          doThis: "فعّل الخطة أولاً من تبويب خطط العمولات أو اختر خطة فعّالة أخرى",
        }),
      });
    }

    const oldPlanId = Number(a.planId);
    await tx
      .update(commissionAssignments)
      .set({ planId: input.planId })
      .where(eq(commissionAssignments.id, input.assignmentId));

    const openDrafts = await tx
      .select({ id: commissionRuns.id, period: commissionRuns.period, notes: commissionRuns.notes })
      .from(commissionRuns)
      .where(
        and(
          eq(commissionRuns.status, "draft"),
          sql`${commissionRuns.period} >= ${a.effectiveFrom}`,
        ),
      )
      .for("update");
    const affectedDraftPeriods: string[] = [];
    for (const dr of openDrafts) {
      if (a.effectiveTo != null && dr.period > a.effectiveTo) continue;
      affectedDraftPeriods.push(dr.period);
      const curNotes = String(dr.notes ?? "").trim();
      if (!curNotes.includes(PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER)) {
        const nextNotes = curNotes
          ? `${curNotes} | ${PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER}`
          : PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER;
        await tx
          .update(commissionRuns)
          .set({ notes: nextNotes })
          .where(eq(commissionRuns.id, dr.id));
      }
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: emp.branchId != null ? Number(emp.branchId) : actor.branchId },
      {
        action: "commissions.replaceAssignment",
        entityType: "commissionAssignment",
        entityId: input.assignmentId,
        oldValue: { planId: oldPlanId, effectiveFrom: a.effectiveFrom, effectiveTo: a.effectiveTo },
        newValue: {
          planId: input.planId,
          effectiveFrom: a.effectiveFrom,
          reason: input.reason?.trim() || null,
          affectedDraftPeriods,
        },
      },
    );

    return {
      assignmentId: Number(a.id),
      employeeId: Number(a.employeeId),
      oldPlanId,
      newPlanId: input.planId,
      effectiveFrom: a.effectiveFrom,
      affectedDraftPeriods,
    };
  });
}

export interface CancelAssignmentInput {
  assignmentId: number;
  reason?: string | null;
}

/**
 * إلغاء إسناد خطة خاطئ بالكامل من شهر بدايته حين لا توجد تشغيلة عمولات معتمدة لشهر البداية أو ما بعده.
 */
export async function cancelAssignment(
  input: CancelAssignmentInput,
  actor: Actor,
  scopedBranchId: number | null = null,
): Promise<{
  cancelled: true;
  assignmentId: number;
  employeeId: number;
  effectiveFrom: string;
  affectedDraftPeriods: string[];
}> {
  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    const [previewAssign] = await tx
      .select({ employeeId: commissionAssignments.employeeId })
      .from(commissionAssignments)
      .where(eq(commissionAssignments.id, input.assignmentId))
      .limit(1);
    if (!previewAssign) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء إسناد خطة العمولة",
          why: `لم يُعثر على سجل إسناد بالمعرّف #${input.assignmentId}`,
          doThis: "حدّث لوحة الإسناد وتحقق مما إذا كان الإسناد قد أُلغي مسبقاً",
        }),
      });
    }

    // Lock employees BEFORE commissionAssignments to match assignPlan's lock order.
    const [emp] = await tx
      .select({ id: employees.id, branchId: employees.branchId, userId: employees.userId })
      .from(employees)
      .where(eq(employees.id, previewAssign.employeeId))
      .for("update")
      .limit(1);
    if (!emp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء إسناد خطة العمولة",
          why: `الموظف المرتبط بالإسناد (#${previewAssign.employeeId}) غير موجود في سجل الموظفين`,
          doThis: "حدّث الصفحة وراجع ملف الموظف في شاشة الموارد البشرية",
        }),
      });
    }

    const [a] = await tx
      .select()
      .from(commissionAssignments)
      .where(eq(commissionAssignments.id, input.assignmentId))
      .for("update");
    if (!a) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء إسناد خطة العمولة",
          why: `لم يُعثر على سجل إسناد بالمعرّف #${input.assignmentId}`,
          doThis: "حدّث لوحة الإسناد وتحقق مما إذا كان الإسناد قد أُلغي مسبقاً",
        }),
      });
    }
    if (scopedBranchId != null && Number(emp.branchId) !== scopedBranchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح بإلغاء إسناد هذا الموظف",
          why: "الموظف يتبع فرعاً آخر خارج نطاق صلاحية فرعك",
          doThis: "اطلب من مدير فرع الموظف أو الإدارة المركزية إلغاء الإسناد",
        }),
      });
    }
    assertNotSelfBeneficiary(verifiedActor, emp.userId, {
      what: "غير مصرّح بإلغاء إسناد خطة عمولتك بنفسك",
      why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر إلغاء خطة عمولتك الشخصية بنفسك لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مسؤول مخوّل آخر إلغاء الإسناد",
    });

    await assertCommissionPeriodMutableTx(tx, a.effectiveFrom, { checkOnOrAfter: true });

    await tx
      .delete(commissionAssignments)
      .where(eq(commissionAssignments.id, input.assignmentId));

    const openDrafts = await tx
      .select({ id: commissionRuns.id, period: commissionRuns.period, notes: commissionRuns.notes })
      .from(commissionRuns)
      .where(
        and(
          eq(commissionRuns.status, "draft"),
          sql`${commissionRuns.period} >= ${a.effectiveFrom}`,
        ),
      )
      .for("update");
    const affectedDraftPeriods: string[] = [];
    for (const dr of openDrafts) {
      if (a.effectiveTo != null && dr.period > a.effectiveTo) continue;
      affectedDraftPeriods.push(dr.period);
      const curNotes = String(dr.notes ?? "").trim();
      if (!curNotes.includes(PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER)) {
        const nextNotes = curNotes
          ? `${curNotes} | ${PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER}`
          : PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER;
        await tx
          .update(commissionRuns)
          .set({ notes: nextNotes })
          .where(eq(commissionRuns.id, dr.id));
      }
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: emp.branchId != null ? Number(emp.branchId) : actor.branchId },
      {
        action: "commissions.cancelAssignment",
        entityType: "commissionAssignment",
        entityId: input.assignmentId,
        oldValue: {
          employeeId: Number(a.employeeId),
          planId: Number(a.planId),
          effectiveFrom: a.effectiveFrom,
          effectiveTo: a.effectiveTo,
        },
        newValue: {
          cancelled: true,
          reason: input.reason?.trim() || null,
          affectedDraftPeriods,
        },
      },
    );

    return {
      cancelled: true as const,
      assignmentId: Number(a.id),
      employeeId: Number(a.employeeId),
      effectiveFrom: a.effectiveFrom,
      affectedDraftPeriods,
    };
  });
}
