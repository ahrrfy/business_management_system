import { assertStudioOperationBinding, assertStudioOperationTx, canStudioPhotographTx } from "../authorization/studioOperationAuthority";
import { TRPCError } from "@trpc/server";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, sql } from "drizzle-orm";
import { productImageJobs, productImages, productStudioCampaignAssignees, productStudioCampaignCategories, productStudioCampaignProducts, productStudioCampaigns, productUnits, productVariants, products, users } from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import { requireDb } from "../tx";
import { logger } from "../../logger";
import { canCrossBranches } from "../../lib/branchAuthority";
import { createAppNotification } from "../appNotificationService";
import { enqueueAppNotificationOutbox, reconcileAppNotificationOutbox, type AppNotificationOutboxIntent, type AppNotificationWriter } from "../appNotificationOutboxService";
import { BACKLOG_BATCH_LIMIT, MAX_CAMPAIGN_PRODUCTS, MAX_REQUIRED_IMAGES, type ProductStudioActor, type StudioCampaignStatus } from "./types";
import {
  assertCampaignAccess,
  type CampaignScope,
  campaignScopeCondition,
  cancelCampaignQueuedTasksInTx,
  countMissingStudioProducts,
  isManager,
  loadCampaign,
  missingStudioProductConditions,
  productContentHash,
  type StudioTx,
  withStudioTx,
  writeStudioAuditTx,
} from "./shared";

/**
 * مصوّرو الحملة يخضعون لنفس شروط الإسناد الفرديّ: فرعٌ مطابق وصلاحية وحدة كاملة.
 * بدونها كانت الحملة باباً خلفياً يُدخل من لا يملك الوحدة أو من فرعٍ آخر.
 */
async function assertCampaignAssignees(tx: StudioTx, actor: ProductStudioActor, campaignBranch: number, userIds: number[]): Promise<void> {
  const rows = await tx
    .select({ id: users.id, role: users.role, branchId: users.branchId, permissionsOverride: users.permissionsOverride })
    .from(users)
    .where(and(inArray(users.id, userIds), eq(users.isActive, true)));
  if (rows.length !== userIds.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر حفظ مصوّري الحملة", why: "أحد المصوّرين المختارين لم يعد حساباً نشطاً — أُوقف أو حُذف بعد فتحك الشاشة", doThis: "حدّث الشاشة، ثمّ أعد اختيار المصوّرين من القائمة واحفظ" }) });
  }
  for (const row of rows) {
    if (Number(row.branchId) !== Number(campaignBranch)) {
      throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر إضافة الموظّف إلى مصوّري الحملة", why: "الموظّف يتبع فرعاً غير فرع الحملة، ومصوّرو الحملة من فرعها وحده", doThis: "اختر مصوّرين من فرع الحملة، أو أنشئ حملةً مستقلّةً لذلك الفرع" }) });
    }
    if (!(await canStudioPhotographTx(tx, Number(row.id)))) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر إضافة الموظّف إلى مصوّري الحملة", why: "الموظّف لا يملك صلاحية «استوديو المنتجات»، ومن لا يملكها لا تظهر له مهامّ الحملة", doThis: "اضغط «امنح الصلاحية» أمام اسمه في قائمة الموظّفين ثمّ أعد الحفظ" }) });
    }
  }
  void actor;
}

function campaignBranchId(actor: ProductStudioActor, requested?: number): number {
  const branchId = requested ?? actor.branchId;
  if (branchId == null || !Number.isSafeInteger(Number(branchId)) || Number(branchId) < 1) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر حفظ الحملة", why: "الحملة بلا فرع: لا فرعٌ اختير في النموذج ولا فرعٌ مُسنَدٌ لحسابك يُشتقّ منه", doThis: "اختر فرع الحملة من قائمة الفروع في النموذج ثمّ احفظ" }) });
  }
  if (!canCrossBranches(actor) && Number(branchId) !== Number(actor.branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر حفظ الحملة",
        why: "الفرع المختار غير فرعك، وإنشاء حملةٍ لفرعٍ آخر محصورٌ بمدير النظام",
        doThis: "اختر فرعك في النموذج، أو اطلب من مدير النظام إنشاء الحملة لذلك الفرع",
      }),
    });
  }
  return Number(branchId);
}

export async function createStudioCampaign(
  actor: ProductStudioActor,
  input: {
    name: string;
    branchId?: number;
    status?: "DRAFT" | "ACTIVE";
    startsAt?: Date | null;
    dueAt?: Date | null;
    /**
     * نطاق الحملة:
     *   • ALL — الكتالوج كلّه.
     *   • CATEGORY — فئةٌ واحدة (بشجرتها الفرعيّة) — إرثيّ، متوافق.
     *   • CATEGORIES — عدّة فئات (كلٌّ بشجرتها الفرعيّة) — جديد.
     *   • PRODUCTS — مجموعةٌ من المنتجات صراحةً.
     */
    scopeKind?: "ALL" | "CATEGORY" | "CATEGORIES" | "PRODUCTS";
    scopeCategoryId?: number | null;
    /** الفئات حين يكون النطاق CATEGORIES — واحدة أو أكثر. */
    scopeCategoryIds?: number[];
    scopeProductIds?: number[];
    /** التوجيه الإداريّ لعدد الصور المطلوبة لكل منتج. */
    requiredImages?: number;
    /**
     * سياسة الصور: `ONLY_MISSING` (المنتجات الناقصة فقط) أو `ANY_REGARDLESS`
     * (كل منتجات النطاق، حتى المكتمل — لإضافة صور جديدة).
     */
    imagesPolicy?: "ONLY_MISSING" | "ANY_REGARDLESS";
    /** مصوّرو الحملة — تُسنَد إلى عدّة موظفين، ومنها يسحب كلٌّ منهم ما يمسح باركوده. */
    assigneeIds?: number[];
  },
) {
  assertStudioOperationBinding(actor, "productStudio.createCampaign");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة حملات التصوير وتوزيع مهامها تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية" }) });
  const name = input.name.trim();
  if (name.length < 3 || name.length > 180) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر حفظ الحملة",
        why: "اسم الحملة خارج المدى المسموح — المطلوب من 3 إلى 180 حرفاً",
        doThis: "اكتب اسماً بين 3 و180 حرفاً في حقل اسم الحملة ثمّ احفظ",
      }),
    });
  }
  const status = input.status ?? "DRAFT";
  const startsAt = status === "ACTIVE" ? (input.startsAt ?? new Date()) : (input.startsAt ?? null);
  if (startsAt && input.dueAt && input.dueAt <= startsAt) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر حفظ الحملة",
        why: "الموعد النهائيّ يسبق تاريخ البداية أو يساويه، والحملة لا تنتهي قبل أن تبدأ",
        doThis: "اضبط الموعد النهائيّ على تاريخٍ بعد تاريخ البداية ثمّ احفظ",
      }),
    });
  }
  const branchId = campaignBranchId(actor, input.branchId);
  const scopeKind = input.scopeKind ?? "ALL";
  const imagesPolicy = input.imagesPolicy ?? "ONLY_MISSING";
  const requiredImages = Math.max(1, Math.min(Math.trunc(input.requiredImages ?? 1), MAX_REQUIRED_IMAGES));
  const scopeProductIds = Array.from(new Set((input.scopeProductIds ?? []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)));
  const scopeCategoryIds = Array.from(new Set((input.scopeCategoryIds ?? []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)));
  const assigneeIds = Array.from(new Set((input.assigneeIds ?? []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)));
  // النطاق يجب أن يحمل ما يصفه، وإلّا كانت الحملة فارغةً بلا أن يدري منشئها.
  if (scopeKind === "CATEGORY" && !input.scopeCategoryId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر حفظ الحملة", why: "النطاق «فئة» ولم تُختَر فئة، فتُحفظ حملةٌ فارغةٌ لا يُولَّد لها طابور", doThis: "اختر الفئة من قائمة الفئات، أو بدّل النطاق إلى «الكتالوج كلّه»، ثمّ احفظ" }) });
  }
  if (scopeKind === "CATEGORIES" && scopeCategoryIds.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر حفظ الحملة", why: "النطاق «فئات متعدّدة» ولم تُختَر أيّ فئة، فتُحفظ حملةٌ فارغةٌ لا يُولَّد لها طابور", doThis: "اختر فئةً واحدةً على الأقلّ، أو بدّل النطاق إلى «الكتالوج كلّه»، ثمّ احفظ" }) });
  }
  if (scopeKind === "PRODUCTS" && scopeProductIds.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر حفظ الحملة", why: "النطاق «منتجات» ولم يُختَر أيّ منتج، فتُحفظ حملةٌ فارغةٌ لا يُولَّد لها طابور", doThis: "أضِف منتجاً واحداً على الأقلّ من منتقي المنتجات، أو بدّل النطاق، ثمّ احفظ" }) });
  }
  if (scopeProductIds.length > MAX_CAMPAIGN_PRODUCTS) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر حفظ الحملة", why: `المنتجات المختارة تتجاوز سقف الحملة الواحدة (${MAX_CAMPAIGN_PRODUCTS} منتجاً)`, doThis: `أنقص الاختيار إلى ${MAX_CAMPAIGN_PRODUCTS} منتجاً أو أقلّ، أو وزّعها على أكثر من حملة، ثمّ احفظ` }) });
  }
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.createCampaign");
    const [created] = await tx
      .insert(productStudioCampaigns)
      .values({
        name,
        branchId,
        status,
        startsAt,
        dueAt: input.dueAt ?? null,
        scopeKind,
        scopeCategoryId: scopeKind === "CATEGORY" ? Number(input.scopeCategoryId) : null,
        requiredImages,
        imagesPolicy,
        createdBy: actor.userId,
      })
      .$returningId();
    const campaignId = Number(created.id);
    if (scopeKind === "PRODUCTS") {
      await tx.insert(productStudioCampaignProducts).values(scopeProductIds.map((productId) => ({ campaignId, productId })));
    }
    if (scopeKind === "CATEGORIES") {
      await tx.insert(productStudioCampaignCategories).values(scopeCategoryIds.map((categoryId) => ({ campaignId, categoryId })));
    }
    if (assigneeIds.length > 0) {
      await assertCampaignAssignees(tx, actor, branchId, assigneeIds);
      await tx.insert(productStudioCampaignAssignees).values(assigneeIds.map((userId) => ({ campaignId, userId, createdBy: actor.userId })));
    }
    await writeStudioAuditTx(tx, {
      userId: actor.userId,
      branchId,
      action: "productStudio.campaign.create",
      entityType: "productStudioCampaign",
      entityId: String(campaignId),
      newValue: { name, status, scopeKind, scopeCategoryId: input.scopeCategoryId ?? null, scopeCategoryIds, productCount: scopeProductIds.length, requiredImages, imagesPolicy, assigneeIds },
    });
    return {
      campaignId,
      name,
      branchId,
      status,
      startsAt,
      dueAt: input.dueAt ?? null,
      scopeKind,
      requiredImages,
      assigneeIds,
    };
  });
}

/**
 * قاموسٌ لبنية إشعارِ التغيّر لكل انتقالٍ — العنوان/النص/متطلَّب الفعل. مركزيٌّ كي لا
 * يعود المطوّرُ ليصيغَ رسالةً ثانيةً في مسارٍ آخر، ولا تُهدَر ترجمةٌ بحسب المسار.
 *
 * `survivingJobs` تُبدّل الرسالة لـCOMPLETED/CANCELLED (مراجعة Codex P1 على PR #862):
 * الحالتان النهائيّتان تُلغيان الطابور غير المسنَد فقط، والمهامّ المُسنَدة تبقى قابلةً
 * للإتمام. رسالةُ «لا حاجةَ لعملٍ» على مصوّرٍ لا يزال يملك مهاماً حيّة تدفعه لهجرها
 * فتصير يتيمةً. مصفوفة الرسائل:
 *   PAUSED             — إعلامٌ إعلاميّ (لا يعتمد على survivingJobs)
 *   ACTIVE (استئناف)   — إعلامٌ إعلاميّ
 *   COMPLETED + 0 jobs — تهنئةُ إغلاق
 *   COMPLETED + N jobs — «الحملة أُغلقت لكنّك تحتفظ بـN مهمّة — أنجزها»
 *   CANCELLED + 0 jobs — «طابورها أُلغي، لا حاجةَ لعملٍ إضافيّ»
 *   CANCELLED + N jobs — «مهامّك المسنَدة قائمةٌ ولم تُلغَ — أكملها أو راجع المدير»
 */
function studioCampaignTransitionNotification(status: StudioCampaignStatus, campaignName: string, survivingJobs: number): { title: string; body: string; requiresAction: boolean } | null {
  switch (status) {
    case "PAUSED":
      return {
        title: "حملة تصوير موقوفة مؤقّتاً",
        body: `أوقف المدير حملة «${campaignName}» مؤقّتاً — لن تستطيع سحب منتجاتٍ جديدة منها حتى الاستئناف، ومهامك المسنَدة تبقى قابلةً للإتمام.`,
        requiresAction: false,
      };
    case "ACTIVE":
      return {
        title: "استُؤنفت حملة تصوير",
        body: `أعاد المدير تفعيل حملة «${campaignName}» — يمكنك مسح منتجاتها من جديد.`,
        requiresAction: false,
      };
    case "COMPLETED":
      return survivingJobs > 0
        ? {
            title: "أُغلقت حملة تصوير — مهامّك قائمة",
            body: `أكمل المدير حملة «${campaignName}» لكنّك تحتفظ بـ${survivingJobs} مهمّة مسنَدةً — أنجزها قبل أن تنقضي مواعيدها.`,
            requiresAction: true,
          }
        : {
            title: "أُغلقت حملة تصوير",
            body: `أكمل المدير حملة «${campaignName}» — لا مهامَّ مسنَدة إليك، شكراً على عملك.`,
            requiresAction: false,
          };
    case "CANCELLED":
      return survivingJobs > 0
        ? {
            title: "أُلغيت حملة تصوير — مهامّك لم تُلغَ",
            body: `ألغى المدير حملة «${campaignName}» لكنّه لم يُلغِ مهامّك المسنَدة (${survivingJobs}) — أكملها أو راجع المدير لإلغائها فرداً فرداً.`,
            requiresAction: true,
          }
        : {
            title: "أُلغيت حملة تصوير",
            body: `ألغى المدير حملة «${campaignName}» — طابورها غير المسنَد أُغلق، لا حاجةَ لعملٍ إضافيّ منك.`,
            requiresAction: false,
          };
    default:
      return null;
  }
}

export async function transitionStudioCampaign(
  actor: ProductStudioActor,
  input: {
    campaignId: number;
    status: StudioCampaignStatus;
    startsAt?: Date | null;
    dueAt?: Date | null;
    /** سبب إلغاء الحملة — يُنسَخ على كل مهمة طابورٍ تُلغى معها. */
    reason?: string | null;
    /**
     * ٢٩/٨ (بلاغ مالك: «ألغيت الحملات ولكن مازالت تظهر مهام مسندة»): عند CANCELLED، إن
     * كانت `true` تُلغى **كلّ** المهام الحيّة (ASSIGNED/IN_PROGRESS/PENDING_REVIEW/REJECTED)
     * لا الطابور غير المسنَد فقط. القرار للمدير عبر الشاشة — الافتراضيّ `false` يُصان به
     * عملُ الموظف كما هو تاريخياً (اختبارٌ صريح يحرسه).
     */
    cascadeAssignedTasks?: boolean;
  },
  notificationWriter: AppNotificationWriter = createAppNotification,
) {
  assertStudioOperationBinding(actor, "productStudio.transitionCampaign");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة حملات التصوير وتوزيع مهامها تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية" }) });
  // UUID واحد لكل **حدث انتقال**. يُحفَظ في outbox داخل المعاملة، لذا دورتان
  // PAUSED→ACTIVE متكررتان لا تتشاركان مفتاحاً، بينما إعادة مصالحة الحدث نفسه تبقى
  // idempotent بقيد appNotifications.eventKey الفريد.
  const notificationOccurrenceId = randomUUID();
  const outcome = await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.transitionCampaign");
    const campaign = (
      await tx
        .select()
        .from(productStudioCampaigns)
        .where(eq(productStudioCampaigns.id, input.campaignId))
        .limit(1)
        .for("update")
    )[0];
    if (!campaign) {
      throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر تغيير حالة الحملة", why: "لا حملة بهذا الرقم — حُذفت أو تغيّرت بعد فتحك الشاشة", doThis: "حدّث لوحة الحملات واختر الحملة من جديد" }) });
    }
    assertCampaignAccess(actor, campaign);
    // مصفوفة الانتقالات المشروعة بعد إضافة PAUSED (٢٨/٨، تجميد ذكيّ):
    //   DRAFT     → ACTIVE | CANCELLED
    //   ACTIVE    → PAUSED | COMPLETED | CANCELLED
    //   PAUSED    → ACTIVE | COMPLETED | CANCELLED   (الاستئناف هو PAUSED→ACTIVE)
    //   COMPLETED / CANCELLED نهائيّتان
    // إبقاء الحرسِ صريحاً على شكل جدولٍ يمنع «انزلاقاً» غير مقصود كإعادة تفعيلٍ من CANCELLED.
    const legal =
      (campaign.status === "DRAFT" &&
        (input.status === "ACTIVE" || input.status === "CANCELLED")) ||
      (campaign.status === "ACTIVE" &&
        (input.status === "PAUSED" || input.status === "COMPLETED" || input.status === "CANCELLED")) ||
      (campaign.status === "PAUSED" &&
        (input.status === "ACTIVE" || input.status === "COMPLETED" || input.status === "CANCELLED"));
    if (!legal) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر تغيير حالة الحملة", why: "الانتقال المطلوب غير مشروعٍ من حالتها الراهنة — المكتملة والملغاة نهائيّتان، والمسوّدة تُفعَّل أو تُلغى فقط", doThis: "حدّث لوحة الحملات لتقرأ حالتها الراهنة ثمّ اختر إجراءً متاحاً لها، أو أنشئ حملةً جديدة" }) });
    }
    const startsAt =
      input.status === "ACTIVE"
        ? (input.startsAt ?? campaign.startsAt ?? new Date())
        : campaign.startsAt;
    const dueAt = input.dueAt === undefined ? campaign.dueAt : input.dueAt;
    if (startsAt && dueAt && dueAt <= startsAt) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر تغيير حالة الحملة", why: "الموعد النهائيّ الناتج يسبق تاريخ البداية أو يساويه", doThis: "عدّل الموعد النهائيّ إلى تاريخٍ بعد البداية من زرّ تعديل الحملة، ثمّ أعد تغيير الحالة" }) });
    }
    await tx
      .update(productStudioCampaigns)
      .set({ status: input.status, startsAt, dueAt })
      .where(eq(productStudioCampaigns.id, input.campaignId));
    await writeStudioAuditTx(tx, {
      userId: actor.userId,
      branchId: Number(campaign.branchId),
      action: "productStudio.campaign.transition",
      entityType: "productStudioCampaign",
      entityId: String(input.campaignId),
      oldValue: { status: campaign.status },
      newValue: {
        status: input.status,
        startsAt: startsAt?.toISOString() ?? null,
        dueAt: dueAt?.toISOString() ?? null,
      },
    });
    // إلغاء الحملة يجرّ طابورها: كان الانتقال يمسّ صفّ الحملة وحده، فتبقى مهامها في
    // الطابور وفي المؤشّرات وتحتجز منتجاتها رغم أنّ حملتها أُلغيت.
    // النطاق هو نفسه المُضيَّق في الإلغاء الصريح — غير المسنَد فقط: عملٌ بدأه موظف
    // لا يُمحى تبعاً لقرارٍ إداريّ على الحملة، بل يُلغى فرداً فرداً بقرارٍ مرئيّ.
    const cascade =
      input.status === "CANCELLED"
        ? await cancelCampaignQueuedTasksInTx(tx, actor, campaign, input.reason?.trim() || `أُلغيت مع حملة «${campaign.name}» (#${input.campaignId})`, input.cascadeAssignedTasks === true ? "productStudio.campaign.cancelWithCampaign.cascade" : "productStudio.campaign.cancelWithCampaign", { cascadeAssigned: input.cascadeAssignedTasks === true })
        : { cancelledCount: 0, remaining: 0 };
    // قائمةُ المستلمين تُلتقط داخل المعاملة (مرجعٌ اتّساقيّ) وتُحوَّل إلى نوايا دائمة في
    // المعاملة نفسها. التسليم وحده يجري بعد commit كي لا يُدحرَج الانتقال بسبب عطلٍ عابر.
    //
    // اتحادُ (عضويّة الحملة) ∪ (مالكو مهام حيّة على الحملة) بعد مراجعة Codex P2 على PR #862:
    // `updateCampaignAssignees` يحذف صفَّ العضويّة ويترك المهامَّ سليمةً — فمصوّرٌ أُخرج من
    // الفريق وأبقى بيدِه مهامَّ مسنَدةً كان يفوت الإشعار. الاتحادُ يضمن أنّ صاحبَ عملٍ حيٍّ
    // على الحملة يعرف تغيّرَ حالتها حتى لو حُذفت عضويّته.
    //
    // survivingJobsByUser (Codex P1): كل مستلمٍ يحصل على رسالةٍ تعكس **جزءه** من الطابور
    // المتبقّي بعد الانتقال — لا رسالةٌ عامّة «لا حاجةَ لعملٍ» على مصوّرٍ يملك مهاماً حيّة
    // (CANCELLED/COMPLETED يلغيان الطابور غير المسنَد فقط).
    const assigneeRows = await tx
      .select({ userId: productStudioCampaignAssignees.userId })
      .from(productStudioCampaignAssignees)
      .where(eq(productStudioCampaignAssignees.campaignId, input.campaignId));
    const jobOwnerRows = await tx
      .selectDistinct({ userId: productImageJobs.assignedTo })
      .from(productImageJobs)
      .where(and(
        eq(productImageJobs.campaignId, input.campaignId),
        isNotNull(productImageJobs.assignedTo),
        inArray(productImageJobs.status, ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"]),
      ));
    const recipientIds = Array.from(new Set([
      ...assigneeRows.map((r) => Number(r.userId)),
      ...jobOwnerRows.map((r) => Number(r.userId)),
    ]));
    // عدُّ الأحياء لكل مستلمٍ — نداءٌ واحد GROUP BY assignedTo كي لا نكرّر استعلام لكل مستلم.
    const survivingCounts = recipientIds.length === 0
      ? []
      : await tx
          .select({ userId: productImageJobs.assignedTo, n: sql<number>`count(*)` })
          .from(productImageJobs)
          .where(and(
            eq(productImageJobs.campaignId, input.campaignId),
            inArray(productImageJobs.assignedTo, recipientIds),
            inArray(productImageJobs.status, ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"]),
          ))
          .groupBy(productImageJobs.assignedTo);
    const survivingByUser = new Map<number, number>();
    for (const row of survivingCounts) {
      if (row.userId != null) survivingByUser.set(Number(row.userId), Number(row.n));
    }
    const notificationIntents: AppNotificationOutboxIntent[] = [];
    for (const userId of recipientIds) {
      const notification = studioCampaignTransitionNotification(input.status, campaign.name, survivingByUser.get(userId) ?? 0);
      if (!notification) continue;
      notificationIntents.push({
        branchId: Number(campaign.branchId),
        streamKey: `studio.campaign:${input.campaignId}:user:${userId}`,
        occurrenceId: notificationOccurrenceId,
        notification: {
          userId,
          kind: "TASK_ASSIGNED",
          title: notification.title,
          body: notification.body,
          route: `/catalog/image-studio?campaign=${input.campaignId}`,
          eventKey: `studio.campaign.transition:${input.campaignId}:${notificationOccurrenceId}:${userId}`,
          entityType: "productStudioCampaign",
          entityId: input.campaignId,
          requiresAction: notification.requiresAction,
        },
      });
    }
    // Transactional outbox حقيقي ومفهرس: نجاح المعاملة يعني أنّ كل نية باقية حتى لو
    // تعطلت كتابة appNotifications اللاحقة؛ العامل الدوري يعيدها بلا مسح سجل التدقيق.
    await enqueueAppNotificationOutbox(tx, notificationIntents);
    return {
      campaignId: input.campaignId,
      status: input.status,
      startsAt,
      dueAt,
      cancelledTasks: cascade.cancelledCount,
      /** مهام طابورٍ لم تُلغَ بعد لأنّ الدفعة محدودة — تُستكمل بزرّ إلغاء الطابور. */
      remainingTasks: cascade.remaining,
      /** يُستعمَل خارج المعاملة لتسليم نوايا هذا الحدث فوراً — ليس جزءاً من عقد الواجهة. */
      _notificationOccurrenceId: notificationOccurrenceId,
    };
  });
  // محاولةٌ فورية بعد commit لتحافظ الشاشة على زمن الاستجابة السابق. إن فشلت القراءة
  // أو الكتابة لا يضيع شيء: سجلّ النية الذرّي يبقى، والعامل الدوري يعيد المصالحة.
  try {
    await reconcileStudioCampaignTransitionNotifications(actor, {
      occurrenceId: outcome._notificationOccurrenceId,
      notificationWriter,
    });
  } catch (error) {
    logger.warn({ err: error, campaignId: outcome.campaignId, status: outcome.status, occurrenceId: outcome._notificationOccurrenceId }, "productStudio.campaign.transition.notification_reconcile_failed");
  }
  // الحقل الداخليّ يُقشَّر قبل الإعادة — عقد الواجهة لا يحمل معرّف نية الإشعار.
  const { _notificationOccurrenceId: _occurrenceId, ...publicResult } = outcome;
  void _occurrenceId;
  return publicResult;
}

/**
 * يصالح outbox انتقالات الحملات مع صندوق التطبيق الدائم. السحب بقفل skip-locked وlease
 * يمنع احتكار الصفوف الفاشلة للدفعة، و`appNotifications.eventKey` يحسم نافذة الانهيار
 * بين إنشاء الإشعار وختم النية. بعدها يتولى `nativePushOutbox` إعادة محاولات الدفع.
 */
export async function reconcileStudioCampaignTransitionNotifications(
  actor: ProductStudioActor,
  options: { occurrenceId?: string; limit?: number; notificationWriter?: AppNotificationWriter } = {},
): Promise<{ createdCount: number; claimedCount: number; failedCount: number }> {
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة حملات التصوير وتوزيع مهامها تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية" }) });
  if (!canCrossBranches(actor) && actor.branchId == null) {
    throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر إرسال إشعارات الحملة", why: "حسابك بلا فرعٍ مُسنَد، وإشعارات الحملة تُرسَل ضمن نطاق فرعٍ محدَّد", doThis: "اطلب من مدير النظام ربط حسابك بفرعٍ من صفحة المستخدمين، ثمّ أعد المحاولة" }) });
  }
  const result = await reconcileAppNotificationOutbox({
    branchId: canCrossBranches(actor) ? undefined : Number(actor.branchId),
    occurrenceId: options.occurrenceId,
    limit: options.limit,
    notificationWriter: options.notificationWriter,
  });
  // النداء المقيّد بـoccurrenceId هو التسليم الطبيعيّ الفوري لكل انتقال؛ لا نحوله إلى
  // تحذير. التحذير يخصّ ما التقطه العامل لاحقاً، لأنه دليل فشلٍ سابق يستحق المراقبة.
  if (result.createdCount > 0 && !options.occurrenceId) {
    logger.warn({ createdCount: result.createdCount, claimedCount: result.claimedCount, failedCount: result.failedCount }, "productStudio.campaign.transition.notifications_reconciled");
  }
  return { createdCount: result.createdCount, claimedCount: result.claimedCount, failedCount: result.failedCount };
}

export async function listStudioCampaigns(actor: ProductStudioActor) {
  assertStudioOperationBinding(actor, "productStudio.campaigns");
  if (!isManager(actor) && actor.role !== "auditor") throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر عرض قائمة الحملات", why: "استعراض حملات التصوير متاح للمدير أو المدقق فقط", doThis: "اعرض مهامك المسندة من تبويب «مهامي» أو راجع مدير الفرع" }) });
  const conditions = canCrossBranches(actor) ? undefined : eq(productStudioCampaigns.branchId, Number(actor.branchId));
  const db = requireDb();
  const rows = await db
    .select({
      id: productStudioCampaigns.id,
      name: productStudioCampaigns.name,
      branchId: productStudioCampaigns.branchId,
      status: productStudioCampaigns.status,
      startsAt: productStudioCampaigns.startsAt,
      dueAt: productStudioCampaigns.dueAt,
      // `requiredImages` + `imagesPolicy` + `scopeKind`/`scopeCategoryId` تُعاد كي يُحرِّرها
      // المدير بلا استعلامٍ ثانٍ، والشاشة تُميّز الحملات ONLY_MISSING عن ANY_REGARDLESS.
      // فئات النطاق CATEGORIES تُلحق أدناه من الجدول الجانبيّ (طلب Codex P2 على PR #825).
      requiredImages: productStudioCampaigns.requiredImages,
      imagesPolicy: productStudioCampaigns.imagesPolicy,
      scopeKind: productStudioCampaigns.scopeKind,
      scopeCategoryId: productStudioCampaigns.scopeCategoryId,
      createdAt: productStudioCampaigns.createdAt,
      // اسمُ منشئ الحملة + عدد مصوّريها (٢٩/٨) — يُوضّحان الملكيّةَ والفريقَ في السطر
      // الواحد بلا نداءٍ ثانٍ من الواجهة. `assigneeCount` عبر subquery correlated (فرد
      // بفرد، بلا JOIN) لأنّ الحملات قد تصل عشراتٍ لكل صفٍ ٤٥+ مصوّراً في الحالة القصوى.
      //
      // Codex P2: تُستبعَد الحسابات غير المتاحة (isActive=false أو accessExpiresAt ماضٍ)
      // كي لا يُخفي مصوّرٌ مؤقّتٌ منتهي الصلاحية تحذيرَ «صفر فريق». المصوّر المؤقّت يحمل
      // صفَّ عضويّةٍ للحفاظ على الأثر التدقيقيّ حتى بعد الإبطال (revokeTemporaryPhotographers
      // يجعله `isActive=false` مع `accessExpiresAt=revokedAt` بلا مسِّ صفّ العضويّة).
      createdByName: users.name,
      assigneeCount: sql<number>`(
        select count(*)
        from ${productStudioCampaignAssignees} psca
        inner join users a on a.id = psca.userId
        where psca.campaignId = ${productStudioCampaigns.id}
          and a.isActive = 1
          and (a.accessExpiresAt is null or a.accessExpiresAt > now())
      )`,
    })
    .from(productStudioCampaigns)
    // LEFT JOIN كي يُقاوم صفَّ حملةٍ يتيمٍ (منشئ محذوف) — لا يُسقطها من القائمة.
    .leftJoin(users, eq(users.id, productStudioCampaigns.createdBy))
    .where(conditions)
    .orderBy(desc(productStudioCampaigns.createdAt), desc(productStudioCampaigns.id));
  if (rows.length === 0) return [];
  const campaignsWithCategoriesScope = rows.filter((r) => r.scopeKind === "CATEGORIES").map((r) => Number(r.id));
  const categoryLinks = campaignsWithCategoriesScope.length === 0
    ? []
    : await db
        .select({
          campaignId: productStudioCampaignCategories.campaignId,
          categoryId: productStudioCampaignCategories.categoryId,
        })
        .from(productStudioCampaignCategories)
        .where(inArray(productStudioCampaignCategories.campaignId, campaignsWithCategoriesScope));
  const categoriesByCampaign = new Map<number, number[]>();
  for (const link of categoryLinks) {
    const cid = Number(link.campaignId);
    if (!categoriesByCampaign.has(cid)) categoriesByCampaign.set(cid, []);
    categoriesByCampaign.get(cid)!.push(Number(link.categoryId));
  }
  return rows.map((r) => ({ ...r, scopeCategoryIds: categoriesByCampaign.get(Number(r.id)) ?? [] }));
}

/**
 * حملاتُ المصوّر التي هو عضوٌ فيها — نافذته الوحيدة على «ماذا يخصّني».
 *
 * قبل هذه الدالة كان `campaigns` محصوراً بالمدير، فالمصوّر لا يرى اسم حملتِه ولا موعدها
 * ولا كم منتجاً بقي منها، ويعمل «أعمى» يمسح باركوداً ثمّ آخر بلا صورةِ تقدّم. فتحُ
 * `campaigns` كاملةً كان سيسرّب حملاتٍ ليس فيها ولا يعنيه أمرها؛ لذا `myCampaigns`
 * قراءةٌ ضيّقة: **الحملات النشطة التي هو عضوٌ فيها فقط**، مع رقمَين تشغيليَّين:
 * ما أنجزه هو، وما تبقّى في الحملة كلّها.
 *
 * `assignedActive` = مهمّةٌ بيده الآن (نطاق `MINE`). `personalDone` = مهمّةٌ اعتُمدت
 * وكان هو مُنفّذها الأخير. `campaignRemaining` بوحدة **المنتجات** لا المهام —
 * توافقاً مع لوحة المدير في `getStudioCampaignBoard`. مؤشّراتٌ ثلاثة تكفي لعينَي المصوّر.
 */
export async function listMyStudioCampaigns(actor: ProductStudioActor) {
  assertStudioOperationBinding(actor, "productStudio.myCampaigns");
  const userId = Number(actor.userId);
  if (!Number.isSafeInteger(userId) || userId < 1) return [];
  const db = requireDb();
  const branchFilter = canCrossBranches(actor)
    ? undefined
    : actor.branchId == null
      ? sql`1 = 0`
      : eq(productStudioCampaigns.branchId, Number(actor.branchId));
  const rows = await db
    .select({
      id: productStudioCampaigns.id,
      name: productStudioCampaigns.name,
      branchId: productStudioCampaigns.branchId,
      status: productStudioCampaigns.status,
      startsAt: productStudioCampaigns.startsAt,
      dueAt: productStudioCampaigns.dueAt,
      scopeKind: productStudioCampaigns.scopeKind,
      scopeCategoryId: productStudioCampaigns.scopeCategoryId,
      requiredImages: productStudioCampaigns.requiredImages,
      personalActive: sql<number>`(
        select count(*) from ${productImageJobs}
        where ${productImageJobs.campaignId} = ${productStudioCampaigns.id}
        and ${productImageJobs.assignedTo} = ${userId}
        and ${productImageJobs.status} in ('ASSIGNED','IN_PROGRESS','REJECTED')
      )`,
      personalPending: sql<number>`(
        select count(*) from ${productImageJobs}
        where ${productImageJobs.campaignId} = ${productStudioCampaigns.id}
        and ${productImageJobs.assignedTo} = ${userId}
        and ${productImageJobs.status} = 'PENDING_REVIEW'
      )`,
      personalDone: sql<number>`(
        select count(*) from ${productImageJobs}
        where ${productImageJobs.campaignId} = ${productStudioCampaigns.id}
        and ${productImageJobs.assignedTo} = ${userId}
        and ${productImageJobs.status} = 'APPROVED'
      )`,
    })
    .from(productStudioCampaigns)
    .innerJoin(
      productStudioCampaignAssignees,
      and(
        eq(productStudioCampaignAssignees.campaignId, productStudioCampaigns.id),
        eq(productStudioCampaignAssignees.userId, userId),
      ),
    )
    // PAUSED (٢٨/٨، تجميد ذكيّ) تُشمَل: المصوّر يفقد بابَ الإنشاء الجديد بالمسح، لكنّ
    // المهام المُسنَدة إليه سلفاً في حملةٍ مُوقَفة لا تختفي عن لوحته — يستطيع إتمامها.
    // الشاشة تميّز الحالتين بشارةٍ (`status` مُعادٌ لكل صفّ)، فالمصوّر يعرف أنّه لن
    // يستطيع سحب منتجٍ جديد تحت هذه الحملة حتى يستأنفها المدير.
    .where(and(inArray(productStudioCampaigns.status, ["ACTIVE", "PAUSED"]), branchFilter))
    .orderBy(asc(productStudioCampaigns.dueAt), asc(productStudioCampaigns.id));

  // إجماليّ الحملة (منتجات نُفّذت / متبقّية) يُشتقّ خارج الاستعلام بنفس صيغة لوحة
  // المدير: تسلسليّاً على عددٍ صغير من الحملات لا يبرّر تعقيداً إضافياً في SQL.
  return Promise.all(
    rows.map(async (row) => {
      const required = Math.max(1, Number(row.requiredImages ?? 1));
      const scope: CampaignScope = {
        id: Number(row.id),
        scopeKind: row.scopeKind as "ALL" | "CATEGORY" | "PRODUCTS",
        scopeCategoryId: row.scopeCategoryId as number | null,
        requiredImages: required,
      };
      const [totals] = await db
        .select({
          total: sql<number>`count(*)`,
          complete: sql<number>`sum(case when (select count(*) from ${productImages} where ${productImages.productId} = ${products.id} and ${productImages.reviewStatus} = 'APPROVED') >= ${required} then 1 else 0 end)`,
        })
        .from(products)
        .where(and(eq(products.isActive, true), eq(products.isService, false), campaignScopeCondition(scope)));
      const totalProducts = Number(totals?.total ?? 0);
      const campaignDone = Number(totals?.complete ?? 0);
      return {
        campaignId: Number(row.id),
        name: row.name,
        branchId: row.branchId == null ? null : Number(row.branchId),
        // PAUSED (٢٨/٨) مضافة إلى القاموس — ينكسر الاستنتاج للواجهة إن نسينا توسيع هذا
        // التمثيل. المصدر الوحيد للسلسلة `shared/studioCampaignStatus.ts`.
        status: row.status as import("@shared/studioCampaignStatus").StudioCampaignStatus,
        startsAt: row.startsAt,
        dueAt: row.dueAt,
        requiredImages: required,
        personal: {
          active: Number(row.personalActive ?? 0),
          pendingReview: Number(row.personalPending ?? 0),
          done: Number(row.personalDone ?? 0),
        },
        campaign: {
          done: campaignDone,
          remaining: Math.max(0, totalProducts - campaignDone),
          totalProducts,
        },
      };
    }),
  );
}

async function missingStudioProducts(db: ReturnType<typeof requireDb> | StudioTx, limit: number, campaign?: CampaignScope) {
  return db
    .select({
      id: products.id,
      name: products.name,
      description: products.description,
    })
    .from(products)
    .where(and(missingStudioProductConditions(campaign?.requiredImages ?? 1, campaign?.imagesPolicy ?? "ONLY_MISSING", campaign?.id), campaign ? campaignScopeCondition(campaign) : undefined))
    .orderBy(asc(products.id))
    .limit(limit);
}

export async function previewStudioCampaignBacklog(actor: ProductStudioActor, campaignId: number) {
  assertStudioOperationBinding(actor, "productStudio.previewCampaignBacklog");
  const campaign = await loadCampaign(actor, campaignId);
  const db = requireDb();
  const count = await countMissingStudioProducts(db, campaign);
  const items = count === 0 ? [] : await missingStudioProducts(db, 100, campaign);
  return {
    campaignId: Number(campaign.id),
    count,
    items: items.map((product) => ({ id: Number(product.id), name: product.name })),
    truncated: count > items.length,
    /** أقصى ما تُنشئه دفعةٌ واحدة؛ تُظهره الشاشة كي يعرف المدير أنّ عليه تكرار التوليد. */
    batchLimit: BACKLOG_BATCH_LIMIT,
  };
}

export async function createStudioCampaignBacklog(
  actor: ProductStudioActor,
  campaignId: number,
  options?: { autoDistribute?: boolean },
) {
  assertStudioOperationBinding(actor, "productStudio.createCampaignBacklog");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة حملات التصوير وتوزيع مهامها تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية" }) });
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.createCampaignBacklog");
    const campaign = (await tx.select().from(productStudioCampaigns).where(eq(productStudioCampaigns.id, campaignId)).limit(1).for("update"))[0];
    if (!campaign)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر توليد مهامّ الحملة",
          why: "لا حملة بهذا الرقم — حُذفت بعد فتحك الشاشة",
          doThis: "حدّث لوحة الحملات واختر الحملة، ثمّ أعد التوليد",
        }),
      });
    assertCampaignAccess(actor, campaign);
    if (campaign.status !== "ACTIVE") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر توليد مهامّ الحملة",
          why: "الحملة ليست نشطة، والتوليد يجري على النشطة وحدها كي لا يُنشأ طابورٌ لحملةٍ مسوّدةٍ أو مُغلقة",
          doThis: "فعّل الحملة من لوحة الحملات ثمّ أعد التوليد",
        }),
      });
    }

    // دفعةٌ محدودة لكل استدعاء. النسخة السابقة كانت تقفل كل منتجٍ نشط بـFOR UPDATE في
    // معاملةٍ واحدة (٤٢٨٥ صفاً في الإنتاج) فتحجب أيّ كتابةٍ على الكتالوج طوال تنفيذها،
    // وتُبقي بوّابة القيد المالي المشتركة محجوزةً معها.
    const missing = await missingStudioProducts(tx, BACKLOG_BATCH_LIMIT, campaign);
    if (missing.length === 0) return { createdCount: 0, remaining: 0 };
    const ids = missing.map((product) => Number(product.id));
    await tx.select({ id: products.id }).from(products).where(inArray(products.id, ids)).for("update");
    const approvedByProduct = new Map<number, number>();
    if (campaign.imagesPolicy === "ONLY_MISSING") {
      const counts = await tx
        .select({ productId: productImages.productId, n: sql<number>`count(*)` })
        .from(productImages)
        .where(and(
          inArray(productImages.productId, ids),
          isNull(productImages.variantId),
          eq(productImages.reviewStatus, "APPROVED"),
        ))
        .groupBy(productImages.productId);
      for (const row of counts) approvedByProduct.set(Number(row.productId), Number(row.n));
    }

    // حرسُ سباق: حملتان نشطتان بنطاقٍ متقاطع تحسبان الناقص قبل أيّ إدراج، ثمّ تتسابقان
    // على القيد الفريد `(productId, activeSlot)`. `onDuplicateKeyUpdate` بضبطٍ ذاتيّ
    // يُحوّل الاصطدام إلى **تخطٍّ صامتٍ ذرّيّ** (`affectedRows=0`) بدل إسقاط الدفعة
    // كاملةً بـER_DUP_ENTRY. `createdCount` يُشتقّ من `affectedRows` لا من طول القائمة،
    // فلا يُبالِغ عند وجود تكراراتٍ. جذر الثغرة: تدقيق ٢٤/٨ (بنك الوكلاء الخامس).
    const insertResult = await tx
      .insert(productImageJobs)
      .values(
        missing.map((product) => ({
          productId: Number(product.id),
          campaignId,
          branchId: Number(campaign.branchId),
          sourceProductHash: productContentHash(product),
          mode: "FLATTEN" as const,
          status: "ASSIGNED" as const,
          priority: "NORMAL" as const,
          dueAt: campaign.dueAt,
          revision: 1,
          assignedTo: null,
          assignedBy: null,
          createdBy: actor.userId,
          activeSlot: Math.min(MAX_REQUIRED_IMAGES, (approvedByProduct.get(Number(product.id)) ?? 0) + 1),
          templateVersion: 1,
        })),
      )
      .onDuplicateKeyUpdate({ set: { productId: sql`productId` } });
    const affected = Number(
      (insertResult as unknown as [{ affectedRows?: number }])[0]?.affectedRows ??
        (insertResult as unknown as { affectedRows?: number }).affectedRows ??
        missing.length,
    );
    // MySQL يعيد ١ لكل صفٍّ مُدرَج و٠ للتصادم الذاتيّ (لا تغيّرَ حقيقي).
    const createdCount = Math.max(0, Math.min(missing.length, affected));
    // «تجاوَزَتنا حملةٌ أخرى» — يُسجَّل في التدقيق ولا يُبثّ في الجسم لأنّ الشاشة القائمة
    // تعتمد الشكل `{createdCount, remaining}` فحسب؛ توسّعُ العقد يتبع الحاجة.
    const skippedDuplicates = missing.length - createdCount;
    const remaining = await countMissingStudioProducts(tx, campaign);
    await writeStudioAuditTx(tx, {
      userId: actor.userId,
      branchId: Number(campaign.branchId),
      action: "productStudio.campaign.createBacklog",
      entityType: "productStudioCampaign",
      entityId: String(campaignId),
      newValue: { createdCount, skippedDuplicates, attempted: missing.length, remaining },
    });
    return { createdCount, remaining };
  });
}

/**
 * توليدٌ كاملٌ لطابور الحملة حتى الصفر (Drain Backlog Loop) — ينشئ كافة المهام المتبقية
 * بدفعاتٍ ذرّية متعاقبة حتى الصفر مع إمكانية التوزيع التلقائيّ على مصوّري الحملة.
 */
export async function drainStudioCampaignBacklog(
  actor: ProductStudioActor,
  campaignId: number,
  options?: { autoDistribute?: boolean },
): Promise<{ totalCreated: number; remaining: number; iterations: number; distributedCount?: number }> {
  assertStudioOperationBinding(actor, "productStudio.drainCampaignBacklog");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة حملات التصوير وتوزيع مهامها تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية" }) });
  if (options?.autoDistribute && actor.operationAuthority) {
    await withStudioTx(tx => assertStudioOperationTx(tx, actor, "productStudio.distributeCampaignTasks"));
  }
  let totalCreated = 0;
  let remaining = 0;
  let iterations = 0;
  const MAX_ITERATIONS = 50;

  while (iterations < MAX_ITERATIONS) {
    iterations++;
    const res = await createStudioCampaignBacklog(actor, campaignId);
    totalCreated += res.createdCount;
    remaining = res.remaining;
    if (res.createdCount === 0 || remaining === 0) {
      break;
    }
  }

  let distributedCount = 0;
  if (options?.autoDistribute) {
    try {
      const dist = await distributeCampaignTasks(actor, { campaignId });
      distributedCount = dist.distributedCount;
    } catch {
      // إن لم يكن للحملة مصوّرون مسندون بعد، يكتمل استنزاف الطابور بنجاح
    }
  }

  return { totalCreated, remaining, iterations, distributedCount };
}

/**
 * توزيعٌ ذكيّ وعادل للمهام غير المسندة في الحملة بالتساوي والتناوب (Round-Robin) على المصوّربن.
 */
export async function distributeCampaignTasks(
  actor: ProductStudioActor,
  input: { campaignId: number; assigneeIds?: number[] },
): Promise<{ distributedCount: number; assigneesCount: number }> {
  assertStudioOperationBinding(actor, "productStudio.distributeCampaignTasks");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة حملات التصوير وتوزيع مهامها تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية" }) });
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.distributeCampaignTasks");
    const campaign = await loadCampaign(actor, input.campaignId);
    let targetAssigneeIds = input.assigneeIds && input.assigneeIds.length > 0 ? input.assigneeIds : [];
    if (targetAssigneeIds.length === 0) {
      const dbAssignees = await tx
        .select({ userId: productStudioCampaignAssignees.userId })
        .from(productStudioCampaignAssignees)
        .where(eq(productStudioCampaignAssignees.campaignId, input.campaignId))
        .orderBy(asc(productStudioCampaignAssignees.id));
      targetAssigneeIds = dbAssignees.map((a) => Number(a.userId));
    }
    if (targetAssigneeIds.length === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر توزيع المهام",
          why: "لم يتم تحديد أي مصوّرين لهذه الحملة",
          doThis: "أضف مصوّرين للحملة أولاً ثم أعد التوزيع",
        }),
      });
    }

    await assertCampaignAssignees(tx, actor, Number(campaign.branchId), targetAssigneeIds);

    const unassignedTasks = await tx
      .select({ id: productImageJobs.id })
      .from(productImageJobs)
      .where(and(
        eq(productImageJobs.campaignId, input.campaignId),
        isNull(productImageJobs.assignedTo),
        isNotNull(productImageJobs.activeSlot),
        eq(productImageJobs.status, "ASSIGNED"),
      ))
      .orderBy(asc(productImageJobs.priority), asc(productImageJobs.id))
      .for("update");

    if (unassignedTasks.length === 0) {
      return { distributedCount: 0, assigneesCount: targetAssigneeIds.length };
    }

    let idx = 0;
    const now = new Date();
    for (const task of unassignedTasks) {
      const assignedTo = targetAssigneeIds[idx % targetAssigneeIds.length];
      idx++;
      await tx
        .update(productImageJobs)
        .set({
          assignedTo,
          assignedBy: actor.userId,
          assignedAt: now,
          revision: sql`${productImageJobs.revision} + 1`,
        })
        .where(eq(productImageJobs.id, Number(task.id)));
    }

    await writeStudioAuditTx(tx, {
      userId: actor.userId,
      branchId: Number(campaign.branchId),
      action: "productStudio.campaign.distributeTasks",
      entityType: "productStudioCampaign",
      entityId: String(input.campaignId),
      newValue: {
        distributedCount: unassignedTasks.length,
        assigneesCount: targetAssigneeIds.length,
        assigneeIds: targetAssigneeIds,
      },
    });

    return { distributedCount: unassignedTasks.length, assigneesCount: targetAssigneeIds.length };
  });
}

/**
 * جلبُ المهمة التالية ذات الأولوية القصوى للمصوّر لبدء التصوير فوراً بضغطة زرّ واحدة بلا حاجةٍ لمسح باركود.
 */
export async function getNextPhotographerTask(
  actor: ProductStudioActor,
): Promise<{
  task: {
    id: number;
    productId: number;
    productName: string;
    barcode: string | null;
    priority: string;
    requiredImages: number;
    approvedImages: number;
    campaignName: string | null;
  } | null;
}> {
  assertStudioOperationBinding(actor, "productStudio.nextPhotographerTask");
  const db = requireDb();
  const rows = await db
    .select({
      id: productImageJobs.id,
      productId: productImageJobs.productId,
      productName: products.name,
      priority: productImageJobs.priority,
      campaignName: productStudioCampaigns.name,
      requiredImages: productStudioCampaigns.requiredImages,
    })
    .from(productImageJobs)
    .innerJoin(products, eq(products.id, productImageJobs.productId))
    .leftJoin(productStudioCampaigns, eq(productStudioCampaigns.id, productImageJobs.campaignId))
    .where(and(
      eq(productImageJobs.assignedTo, actor.userId),
      inArray(productImageJobs.status, ["ASSIGNED", "IN_PROGRESS", "REJECTED"]),
      isNotNull(productImageJobs.activeSlot),
    ))
    .orderBy(
      sql`case ${productImageJobs.priority}
        when 'URGENT' then 1
        when 'HIGH' then 2
        when 'NORMAL' then 3
        else 4
      end`,
      asc(productImageJobs.id),
    )
    .limit(1);

  if (rows.length === 0) {
    return { task: null };
  }

  const task = rows[0];
  if (!task || task.productId == null) {
    return { task: null };
  }
  const productId = Number(task.productId);
  const [approvedRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(productImages)
    .where(and(
      eq(productImages.productId, productId),
      isNull(productImages.variantId),
      eq(productImages.reviewStatus, "APPROVED"),
    ));

  const [unitRow] = await db
    .select({ barcode: productUnits.barcode })
    .from(productUnits)
    .innerJoin(productVariants, eq(productVariants.id, productUnits.variantId))
    .where(and(
      eq(productVariants.productId, productId),
      isNotNull(productUnits.barcode),
    ))
    .limit(1);

  return {
    task: {
      id: Number(task.id),
      productId,
      productName: task.productName,
      barcode: unitRow?.barcode ?? null,
      priority: task.priority,
      requiredImages: Number(task.requiredImages ?? 1),
      approvedImages: Number(approvedRow?.count ?? 0),
      campaignName: task.campaignName ?? null,
    },
  };
}

/**
 * لوحة الحملة كما تريدها الإدارة: **طابور الإنجاز وطابور المتبقّي** ومن يعمل على ماذا.
 *
 * «المتبقّي» ليس رقماً واحداً بل ثلاثة أرقامٍ مختلفة المعنى — لم تُصوَّر بعد، وقيد
 * التصوير، وتنتظر اعتمادك. جمعُها في رقمٍ واحد يُخفي أين يقف العمل فعلاً.
 */
/**
 * تعديلُ بيانات الحملة الجارية — الاسم، عدد الصور المطلوب لكل منتج، والمواعيد.
 *
 * قبل هذه الدالة: بعد إنشاء الحملة كان الوحيد إلغاؤها وإعادة إنشائها. الحاجة العمليّة:
 * المدير يكتشف بعد بدء العمل أنّ بعض المنتجات تحتاج أكثر من صورة، أو أنّ التاريخ الموعود
 * تغيّر — لا معنى لخسارة تدقيق الحملة كاملةً لأجل تصحيحٍ صغير.
 *
 * ما يُقبَل:
 *   • `name` — تجميليّ، آمنٌ في كل الحالات.
 *   • `requiredImages` — يُغيّر تعريف «ناقص» في `missingStudioProductConditions`؛
 *     رفعُه يُعيد منتجاتٍ كانت مكتملةً إلى الطابور (السلوك المطلوب حين اكتُشفت الحاجة
 *     لأكثر من صورة)، وتخفيضُه قد يُغلق مهمّاتٍ قائمةً بلا مساس. لا نمنع كليهما.
 *   • `startsAt` — تعديلٌ يسبق البدء أو يُصحّح الوقت المُعلَن؛ لا يُعاد كتابة الماضي.
 *   • `dueAt` — أهمّ حقلٍ عمليّاً؛ إشعارات المتأخّرات تعتمده مباشرةً.
 *
 * ما لا يُقبَل هنا:
 *   • `branchId` — لقطة موضعٍ لا تُنقَل (يُخالف قفل الفرع في المهام المُولَّدة).
 *   • `status` — له مسارٌ خاصّ (`transitionStudioCampaign`) يجرّ الطابور.
 *   • `scopeKind`/`scopeCategoryId`/`scopeProductIds` — تغييرٌ يُطلّق المهام القائمة
 *     على منتجاتٍ خارج النطاق الجديد بلا مسارِ استرداد. إن لزم فتوجّه إلى الإلغاء.
 *
 * الحرّاس: على حملةٍ نشطةٍ أو مسوَّدة فقط (لا COMPLETED/CANCELLED)، وعلى فرعها،
 * وعلى مدير `productStudio`. رفضٌ لطلبٍ فارغ (بلا حقلٍ مُصرَّح).
 */
export async function updateStudioCampaignDetails(
  actor: ProductStudioActor,
  input: {
    campaignId: number;
    name?: string;
    requiredImages?: number;
    startsAt?: Date | null;
    dueAt?: Date | null;
  },
) {
  assertStudioOperationBinding(actor, "productStudio.updateCampaignDetails");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة حملات التصوير وتوزيع مهامها تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية" }) });
  const patch: Record<string, unknown> = {};
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (name.length < 3 || name.length > 180) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر تعديل الحملة", why: "اسم الحملة خارج المدى المسموح — المطلوب من 3 إلى 180 حرفاً", doThis: "اكتب اسماً بين 3 و180 حرفاً ثمّ احفظ التعديل" }) });
    }
    patch.name = name;
  }
  if (input.requiredImages !== undefined) {
    const required = Math.trunc(Number(input.requiredImages));
    if (!Number.isSafeInteger(required) || required < 1 || required > 10) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر تعديل الحملة", why: "عدد الصور المطلوبة لكلّ منتج خارج المدى المسموح — المطلوب من 1 إلى 10 صور", doThis: "اضبط «صور مطلوبة» على عددٍ بين 1 و10 صور ثمّ احفظ التعديل" }) });
    }
    patch.requiredImages = required;
  }
  if (input.startsAt !== undefined) patch.startsAt = input.startsAt;
  if (input.dueAt !== undefined) patch.dueAt = input.dueAt;
  if (Object.keys(patch).length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر تعديل الحملة", why: "الطلب وصل بلا أيّ حقلٍ مُغيَّر، فلا شيء يُحفَظ", doThis: "غيّر الاسم أو عدد الصور أو التواريخ في النموذج ثمّ احفظ" }) });
  }
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.updateCampaignDetails");
    const [campaign] = await tx.select().from(productStudioCampaigns).where(eq(productStudioCampaigns.id, input.campaignId)).limit(1).for("update");
    if (!campaign) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر تعديل الحملة", why: "لا حملة بهذا الرقم — حُذفت بعد فتحك النموذج", doThis: "حدّث لوحة الحملات واختر الحملة من جديد" }) });
    assertCampaignAccess(actor, campaign);
    if (campaign.status === "COMPLETED" || campaign.status === "CANCELLED") {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر تعديل الحملة", why: "الحملة مكتملة أو ملغاة، والمُغلقة سجلٌّ تاريخيٌّ لا يُعدَّل", doThis: "أنشئ حملةً جديدةً بالبيانات المطلوبة بدل تعديل المُغلقة" }) });
    }
    // تحقّقُ ترتيبٍ زمنيّ: يُقاس على القيم الجديدة إن قُدِّمت، وإلّا القائمة.
    const effectiveStartsAt = patch.startsAt === undefined ? campaign.startsAt : (patch.startsAt as Date | null);
    const effectiveDueAt = patch.dueAt === undefined ? campaign.dueAt : (patch.dueAt as Date | null);
    if (effectiveStartsAt && effectiveDueAt && effectiveDueAt <= effectiveStartsAt) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر تعديل الحملة", why: "الموعد النهائيّ الناتج يسبق تاريخ البداية أو يساويه", doThis: "اضبط الموعد النهائيّ على تاريخٍ بعد البداية ثمّ احفظ التعديل" }) });
    }
    await tx.update(productStudioCampaigns).set(patch).where(eq(productStudioCampaigns.id, input.campaignId));

    // تعديلُ `dueAt` يتالى إلى (١) المهامّ الحيّة على الحملة و(٢) المصوّرين المؤقّتين
    // (٢٩/٨، مراجعة Codex P1 على PR #862): زرّ «+٧ أيام» كان يُحدّث `productStudioCampaigns`
    // فقط، والمهامّ المُسنَدة تحمل نسخةَ الموعد القديم (نُقلت لحظة توليد الطابور)، والحسابات
    // المؤقّتة لها `accessExpiresAt = campaign.dueAt` (نُقلت لحظة الإنشاء) — فالواجهة تُبلّغ
    // بتمديدٍ ناجح بينما المهامّ تبقى متأخّرة والمصوّر المؤقّت يُقفَل حسابه في الموعد الأصليّ.
    // النطاق ضيّق: المهام الحيّة فقط (ASSIGNED/IN_PROGRESS/PENDING_REVIEW/REJECTED)، والحسابات
    // المؤقّتة **غير المُبطَلة** (`isActive=true`) كي لا نعيد إحياءَ حسابٍ أُلغي قصداً.
    let cascadeJobs = 0;
    let cascadeTempUsers = 0;
    if (patch.dueAt !== undefined) {
      const newDueAt = patch.dueAt as Date | null;
      const jobsResult = await tx
        .update(productImageJobs)
        .set({ dueAt: newDueAt })
        .where(and(
          eq(productImageJobs.campaignId, input.campaignId),
          inArray(productImageJobs.status, ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"]),
        ));
      // mysql2 driver يُرجع rowsAffected في result[0].affectedRows؛ درizzle يلفّه في header.
      // نعتمد على `changes`/`rowsAffected` بحسب الـdriver — إن غاب نعدّ صفراً بلا فشل.
      cascadeJobs = Number((jobsResult as unknown as { rowsAffected?: number; affectedRows?: number }).rowsAffected
        ?? (jobsResult as unknown as { affectedRows?: number }).affectedRows
        ?? 0);
      // المصوّرون المؤقّتون: مطابقةٌ عبر جدول العضويّة + بادئة `openId=studio-temp:`.
      // `newDueAt=null` = «بلا موعد» ⇒ نُبقي وصولَهم حتى إبطالٍ إداريّ صريح؛ إن وُجد موعدٌ
      // جديد فهو مصدرُ الحقيقة كما كان الأصل. لا نطيلُ أبداً `accessExpiresAt` وراء
      // `newDueAt` — الأمانُ هنا في الاتّجاه الواحد.
      const tempUsersResult = await tx
        .update(users)
        .set({ accessExpiresAt: newDueAt })
        .where(and(
          eq(users.isActive, true),
          like(users.openId, "studio-temp:%"),
          sql`${users.id} in (select ${productStudioCampaignAssignees.userId} from ${productStudioCampaignAssignees} where ${productStudioCampaignAssignees.campaignId} = ${input.campaignId})`,
        ));
      cascadeTempUsers = Number((tempUsersResult as unknown as { rowsAffected?: number; affectedRows?: number }).rowsAffected
        ?? (tempUsersResult as unknown as { affectedRows?: number }).affectedRows
        ?? 0);
    }

    const oldSnapshot: Record<string, unknown> = {};
    const newSnapshot: Record<string, unknown> = {};
    for (const key of Object.keys(patch)) {
      oldSnapshot[key] = (campaign as unknown as Record<string, unknown>)[key];
      const value = patch[key];
      newSnapshot[key] = value instanceof Date ? value.toISOString() : value;
    }
    await writeStudioAuditTx(tx, {
      userId: actor.userId,
      branchId: Number(campaign.branchId),
      action: "productStudio.campaign.updateDetails",
      entityType: "productStudioCampaign",
      entityId: String(input.campaignId),
      oldValue: oldSnapshot,
      newValue: { ...newSnapshot, cascadeJobs, cascadeTempUsers },
    });
    return { campaignId: input.campaignId, updated: Object.keys(patch), cascadeJobs, cascadeTempUsers };
  });
}

/**
 * تعديلُ عضويّة الحملة بعد إنشائها — إضافة/إزالة مصوّرين على حملةٍ قائمة.
 *
 * قبل هذه الدالة كان الوحيد لإضافة موظفٍ حقيقيّ هو إعادة إنشاء الحملة كاملةً
 * (لأنّ `assigneeIds` تُقرأ عند الإنشاء فقط) — أو استعمالُ حساب مصوّرٍ مؤقّتٍ لموظفٍ
 * موجودٍ أصلاً، وهذا خلطٌ لهويّات لا داعي له. الآن الإضافة نمطٌ إداريّ عاديّ: يستقبل
 * قائمة المصوّرين النهائية ويوفّق الجدول عليها (upsert للجدد، حذفٌ لمن أُخرج).
 *
 * القيود: (١) الفرعُ فرعُ الحملة كما في `createStudioCampaign` — لا عبور، (٢) العضو
 * يجب أن يملك `productStudio: FULL` (منح تلقائيّ عبر شاشة الاستوديو)، (٣) لا يُمسّ حسابٌ
 * مؤقّت (`openId` بادئتها `studio-temp:`) — إبطاله يمرّ عبر `revokeTemporaryPhotographers`.
 */
export async function updateCampaignAssignees(actor: ProductStudioActor, input: { campaignId: number; assigneeIds: number[] }) {
  assertStudioOperationBinding(actor, "productStudio.updateCampaignAssignees");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة حملات التصوير وتوزيع مهامها تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية" }) });
  const uniqueIds = Array.from(new Set(input.assigneeIds.map((id) => Number(id))));
  if (uniqueIds.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر حفظ مصوّري الحملة", why: "القائمة المرسَلة تحمل معرّفاً غير صالح — أُرسل رقمٌ لا يخصّ مستخدماً", doThis: "حدّث الشاشة وأعد اختيار المصوّرين من القائمة ثمّ احفظ" }) });
  }
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.updateCampaignAssignees");
    const [campaign] = await tx.select().from(productStudioCampaigns).where(eq(productStudioCampaigns.id, input.campaignId)).limit(1).for("update");
    if (!campaign) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر حفظ مصوّري الحملة", why: "لا حملة بهذا الرقم — حُذفت بعد فتحك الشاشة", doThis: "حدّث لوحة الحملات واختر الحملة من جديد" }) });
    assertCampaignAccess(actor, campaign);
    if (campaign.status === "CANCELLED" || campaign.status === "COMPLETED") {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر حفظ مصوّري الحملة", why: "الحملة مكتملة أو ملغاة، ولا يُضاف مصوّرٌ إلى حملةٍ لا عمل فيها", doThis: "أنشئ حملةً جديدةً وأضِف مصوّريها فيها" }) });
    }
    const existing = await tx
      .select({ id: productStudioCampaignAssignees.id, userId: productStudioCampaignAssignees.userId, openId: users.openId, isActive: users.isActive })
      .from(productStudioCampaignAssignees)
      .innerJoin(users, eq(users.id, productStudioCampaignAssignees.userId))
      .where(eq(productStudioCampaignAssignees.campaignId, input.campaignId));
    // الحسابات المؤقّتة (`studio-temp:*`) خارج التوفيق — لها مسارٌ إبطالٍ مستقل. وحسابٌ
    // مؤقّتٌ منتهي الصلاحية يبقى صفّه في `productStudioCampaignAssignees` بينما يصير المستخدم
    // `isActive=false`، فيظهر على لوحة الحملة (`getStudioCampaignBoard`) لكنه غائبٌ عن قائمة
    // المصوّرين في الشاشة (`listStudioAssignees` يفرض `isActive=true`). المصدر يُرسل هذا الـID
    // ضمن القائمة النهائيّة، فيرفضه `assertCampaignAssignees` (لا يجد المستخدم) بـBAD_REQUEST
    // ويُغلق كلّ تعديلٍ للفريق. الحلّ: **استبعادُ معرّفات الحسابات المؤقّتة من التحقّق ومن التوفيق**
    // كأنّها ليست في القائمة أصلاً (الجذر: مراجعة Codex P2 على PR #776، ٢٥/٨).
    const tempMemberIds = new Set(existing.filter((row) => (row.openId ?? "").startsWith("studio-temp:")).map((row) => Number(row.userId)));
    const idsForValidation = uniqueIds.filter((id) => !tempMemberIds.has(id));
    if (idsForValidation.length > 0) await assertCampaignAssignees(tx, actor, Number(campaign.branchId), idsForValidation);
    const permanentExisting = existing.filter((row) => !tempMemberIds.has(Number(row.userId)));
    const existingIds = new Set(permanentExisting.map((row) => Number(row.userId)));
    const nextIds = new Set(idsForValidation);
    const toAdd = idsForValidation.filter((id) => !existingIds.has(id));
    const toRemove = permanentExisting.filter((row) => !nextIds.has(Number(row.userId))).map((row) => Number(row.userId));
    if (toAdd.length > 0) {
      await tx
        .insert(productStudioCampaignAssignees)
        .values(toAdd.map((userId) => ({ campaignId: input.campaignId, userId, createdBy: actor.userId })))
        // القيد الفريد `uq_psca_campaign_user` يقلب سباقاً على نفس الإضافة إلى تكرارٍ آمن.
        .onDuplicateKeyUpdate({ set: { campaignId: sql`campaignId` } });
    }
    if (toRemove.length > 0) {
      await tx
        .delete(productStudioCampaignAssignees)
        .where(and(eq(productStudioCampaignAssignees.campaignId, input.campaignId), inArray(productStudioCampaignAssignees.userId, toRemove)));
    }
    await writeStudioAuditTx(tx, {
      userId: actor.userId,
      branchId: Number(campaign.branchId),
      action: "productStudio.campaign.updateAssignees",
      entityType: "productStudioCampaign",
      entityId: String(input.campaignId),
      oldValue: { assigneeIds: Array.from(existingIds) },
      newValue: { assigneeIds: idsForValidation, added: toAdd, removed: toRemove, ignoredTempAccounts: Array.from(tempMemberIds).filter((id) => uniqueIds.includes(id)) },
    });
    return { campaignId: input.campaignId, added: toAdd.length, removed: toRemove.length, total: idsForValidation.length };
  });
}
