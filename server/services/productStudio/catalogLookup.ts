import { assertStudioOperationBinding, assertStudioOperationTx, canStudioPhotographTx, STUDIO_PHOTOGRAPHER_OPERATIONS } from "../authorization/studioOperationAuthority";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { categories, productImageJobs, productImages, productPhotographyLocks, productStudioCampaignAssignees, productStudioCampaigns, productUnitBarcodes, productUnits, productVariants, products, users } from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import type { OperationPolicy } from "@shared/operationPermissions";
import { acquireCatalogBarcodeWriteLock, addUnitBarcodeAliasTx } from "../catalog/barcodeAliases";
import { requireDb, withTx } from "../tx";
import { inventoryProductImageUrl } from "../../imageRoute";
import { canCrossBranches } from "../../lib/branchAuthority";
import { canonicalOperationAllowed, loadOperationUserTx } from "../authorization/operationAuthority";
import { MAX_REQUIRED_IMAGES, type ProductStudioActor } from "./types";
import {
  auditValues,
  campaignScopeCondition,
  isManager,
  productContentHash,
  queryStudioProductsInternal,
  resolveStudioBarcodeInternal,
  type StudioProductSearchInput,
  type StudioTx,
  withStudioTx,
  writeStudioAuditTx,
} from "./shared";

export type { StudioProductSearchInput } from "./shared";

export async function listStudioProducts(actor: ProductStudioActor, input: StudioProductSearchInput = {}) {
  assertStudioOperationBinding(actor, "productStudio.products");
  return queryStudioProductsInternal(actor, input);
}

/** تقدّم صور المنتج مقابل توجيه حملته: «الصورة ٢ من ٣» مع صور المنتج المعتمدة السابقة. */
async function studioImageProgress(tx: StudioTx, productId: number, campaignId: number | null, variantId: number | null = null) {
  const [approved] = await tx
    .select({ count: sql<number>`count(*)` })
    .from(productImages)
    .where(and(
      eq(productImages.productId, productId),
      variantId == null ? isNull(productImages.variantId) : eq(productImages.variantId, variantId),
      eq(productImages.reviewStatus, "APPROVED"),
    ));
  let requiredImages = 1;
  if (campaignId != null) {
    const [campaign] = await tx.select({ requiredImages: productStudioCampaigns.requiredImages }).from(productStudioCampaigns).where(eq(productStudioCampaigns.id, campaignId)).limit(1);
    requiredImages = Math.max(1, Number(campaign?.requiredImages ?? 1));
  }

  const previousImages = await tx
    .select({
      id: productImages.id,
      isPrimary: productImages.isPrimary,
      sortOrder: productImages.sortOrder,
      thumbDataUrl: productImages.thumbDataUrl,
      contentHash: productImages.contentHash,
      createdAt: productImages.createdAt,
    })
    .from(productImages)
    .where(and(
      eq(productImages.productId, productId),
      variantId == null ? isNull(productImages.variantId) : eq(productImages.variantId, variantId),
      eq(productImages.reviewStatus, "APPROVED"),
    ))
    .orderBy(desc(productImages.isPrimary), asc(productImages.sortOrder), asc(productImages.id))
    .limit(10);

  return {
    approvedImages: Number(approved?.count ?? 0),
    requiredImages,
    previousImages: previousImages.map((img) => ({
      id: Number(img.id),
      isPrimary: Boolean(img.isPrimary),
      sortOrder: Number(img.sortOrder ?? 0),
      thumbDataUrl: img.thumbDataUrl ?? null,
      contentHash: img.contentHash ?? null,
      createdAt: img.createdAt ? img.createdAt.toISOString() : null,
    })),
  };
}

/** عددُ الصور التي تسبق المهمة الجديدة في ترتيب حملتها/بديلها. */
async function completedCampaignImageCount(
  tx: StudioTx,
  input: {
    campaignId: number;
    imagesPolicy: "ONLY_MISSING" | "ANY_REGARDLESS";
    productId: number;
    variantId: number | null;
  },
): Promise<number> {
  if (input.imagesPolicy === "ANY_REGARDLESS") {
    const [row] = await tx.select({ n: sql<number>`count(*)` }).from(productImageJobs).where(and(
      eq(productImageJobs.campaignId, input.campaignId),
      eq(productImageJobs.productId, input.productId),
      input.variantId == null ? isNull(productImageJobs.variantId) : eq(productImageJobs.variantId, input.variantId),
      eq(productImageJobs.status, "APPROVED"),
    ));
    return Number(row?.n ?? 0);
  }
  const [row] = await tx.select({ n: sql<number>`count(*)` }).from(productImages).where(and(
    eq(productImages.productId, input.productId),
    input.variantId == null ? isNull(productImages.variantId) : eq(productImages.variantId, input.variantId),
    eq(productImages.reviewStatus, "APPROVED"),
  ));
  return Number(row?.n ?? 0);
}

/**
 * إنشاءُ مهمةٍ لحظةَ المسح داخل حملةٍ نشطة يكون الماسحُ أحد مصوّريها.
 * يُعيد استعمال القيد الفريد `(productId, activeSlot)` حارساً ضدّ ماسحَين متزامنين.
 *
 * الرسائل التشخيصية تُميّز بين أسباب الرفض الأربعة (ليس في حملة · حملات في فرعٍ آخر ·
 * المنتج خارج نطاق الحملة · اكتملت صور المنتج) — كانت رسالةً واحدة ملبّسة الأسباب،
 * فيقف المصوّر أمام «المنتج ليس ضمن حملة» بلا معرفة أيّها العلّة ولا كيف يعالجها.
 */
async function claimFreshCampaignTask(
  tx: StudioTx,
  actor: ProductStudioActor,
  resolved: { productId: number; productName: string; variantId: number | null; variantName: string | null },
) {
  const productId = Number(resolved.productId);
  const variantId = resolved.variantId == null ? null : Number(resolved.variantId);
  // اسمُ العرض للمصوّر يجمع المنتج والبديل (إن وُجد) — الرسائل والأثر يستعملانه بلا تغييرِ عقد.
  const displayName = resolved.variantName ? `${resolved.productName} — ${resolved.variantName}` : resolved.productName;
  const managerActor = isManager(actor);
  // مدير النظام/المالك يستطيع بدء تصوير أيّ منتج داخل نطاق حملةٍ نشطة **بلا** اشتراط عضويّة
  // `productStudioCampaignAssignees` — إنشاء الحملة لا يُدرجه فيها تلقائياً، وطلبُ إضافة نفسه
  // قبل أوّل مسحٍ يعارض دوره التشغيليّ. شروطُ الفرع والنطاق تبقى مطبَّقةً تحت (الحلقة أدناه)،
  // فالاستثناء يخصّ العضويّة وحدها لا التخويلَ ككلّ. بلا هذا كان الأدمن الذي أنشأ الحملة
  // يقف عاجزاً أمام أوّل باركود يمسحه ويصله «راجع المدير لإضافتك» — وهو المدير نفسه.
  const baseCampaignSelect = {
    id: productStudioCampaigns.id,
    name: productStudioCampaigns.name,
    branchId: productStudioCampaigns.branchId,
    dueAt: productStudioCampaigns.dueAt,
    scopeKind: productStudioCampaigns.scopeKind,
    scopeCategoryId: productStudioCampaigns.scopeCategoryId,
    requiredImages: productStudioCampaigns.requiredImages,
    imagesPolicy: productStudioCampaigns.imagesPolicy,
  };
  const campaigns = managerActor
    ? await tx
        .select(baseCampaignSelect)
        .from(productStudioCampaigns)
        .where(eq(productStudioCampaigns.status, "ACTIVE"))
        // أولويّةٌ معلَنة عند تداخل حملتين على المنتج نفسه: الأقرب موعداً ثمّ الأقدم إنشاءً.
        // بلا ترتيبٍ كان الاختيار يتبع ما تُرجعه MySQL أوّلاً — فيُنسَب العمل لحملةٍ عشوائية.
        .orderBy(asc(productStudioCampaigns.dueAt), asc(productStudioCampaigns.id))
    : await tx
        .select(baseCampaignSelect)
        .from(productStudioCampaigns)
        .innerJoin(productStudioCampaignAssignees, and(eq(productStudioCampaignAssignees.campaignId, productStudioCampaigns.id), eq(productStudioCampaignAssignees.userId, actor.userId)))
        .where(eq(productStudioCampaigns.status, "ACTIVE"))
        .orderBy(asc(productStudioCampaigns.dueAt), asc(productStudioCampaigns.id));
  if (campaigns.length === 0) {
    // مديرٌ بلا أيّ حملة نشطة: رسالةٌ تدعوه لبدء واحدة بدل «راجع المدير».
    if (managerActor) {
      throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: `«${displayName}» لم يُفتح له عمل تصوير`, why: "لا حملة تصويرٍ نشطةٍ واحدة في النظام، والمسح يفتح العمل داخل حملةٍ نشطة", doThis: "أنشئ حملةً وفعّلها من لوحة الحملات، ثمّ أعد مسح الباركود" }) });
    }
    // تمييزٌ بين «لا حملات أصلاً» و«حملات موجودة لكنك لست عضواً» لغير المدير — قبلَ كان
    // كلاهما يخرج بنفس «راجع المدير»، فيراجعه في حملةٍ غير موجودة أصلاً. العدُّ مُقيَّدٌ
    // بفرع الفاعل حين لا يعبر الفروع (مراجعة Codex P2): وإلّا حملةٌ في فرعٍ آخر تُنتج
    // «حملات موجودة لكنك لست عضواً» ⇒ الموظّف يراجع مديره في حملةٍ خارج فرعه أصلاً،
    // ويكشف تنبيهياً وجودَ نشاطٍ عبر الفروع (تسريبٌ عرضيّ).
    const [activeCount] = await tx
      .select({ n: sql<number>`count(*)` })
      .from(productStudioCampaigns)
      .where(
        canCrossBranches(actor) || actor.branchId == null
          ? eq(productStudioCampaigns.status, "ACTIVE")
          : and(eq(productStudioCampaigns.status, "ACTIVE"), eq(productStudioCampaigns.branchId, Number(actor.branchId))),
      );
    if (Number(activeCount?.n ?? 0) === 0) {
      throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: `«${displayName}» لم يُفتح له عمل تصوير`, why: "لا حملة تصويرٍ نشطةٍ في فرعك، والمسح يفتح العمل داخل حملةٍ نشطة", doThis: "اطلب من المدير إنشاء حملةٍ لفرعك وتفعيلها، ثمّ أعد مسح الباركود" }) });
    }
    // FORBIDDEN لا NOT_FOUND: عدم العضويّة قرارُ صلاحيةٍ (لا يخصّه الطابور) — والاختبار
    // السابق كان يعتمد على هذا الرمز حين كان المسار السابق (backlog-based lookup) يرفض
    // المصوّرَ غير العضو قبل الفحص. الحفاظ على FORBIDDEN يُبقي عقد الرمز متسقاً.
    throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: `«${displayName}» لم يُفتح له عمل تصوير`, why: "هناك حملاتٌ نشطة لكنّك لست ضمن مصوّري أيٍّ منها، والمسح يسحب من حملةٍ أنت أحد مصوّريها", doThis: "اطلب من المدير إضافتك إلى مصوّري الحملة، ثمّ أعد مسح الباركود" }) });
  }
  let branchMismatchCount = 0;
  let outOfScopeCount = 0;
  let completedCount = 0;
  for (const campaign of campaigns) {
    // الفرع يُعاد فحصه من **الحملة** لا من صفّ العضوية: الموظف قد يكون نُقل بعد إضافته،
    // فتبقى عضويّته قائمةً بينما فرعه تغيّر — وإنشاءُ مهمةٍ في فرعٍ آخر يُنتج عملاً
    // لا يستطيع صاحبه فتحه لاحقاً (الحرّاس مُفرَّعة).
    if (!canCrossBranches(actor) && (actor.branchId == null || Number(campaign.branchId) !== Number(actor.branchId))) {
      branchMismatchCount++;
      continue;
    }
    // بعد هجرة 0268 صار المفتاح الفريد يعزل كلّ (productId, variantScope)، فالفحص هنا
    // يقيس شيئين: نطاقُ الحملة، وعددُ الصور المعتمدة للمنتج مقارنةً بـ`requiredImages`.
    // وجودُ مهمّةٍ نشطةٍ **لبديلٍ آخر** لا يمنع إنشاءَ مهمّةٍ للبديل الحاليّ (المفتاحُ مختلف).
    // فحصُ «هذا البديل بلا مهمّة نشطة» يقع في `claimStudioProductByBarcode` أعلاه —
    // إن وصلنا إلى هنا فالمهمّةُ غير موجودة لهذا البديل بعد.
    const requiredImages = Math.max(1, Number(campaign.requiredImages ?? 1));
    const [inScopeRow] = await tx
      .select({ id: products.id, name: products.name, description: products.description })
      .from(products)
      .where(and(eq(products.id, productId), eq(products.isActive, true), eq(products.isService, false), campaignScopeCondition(campaign)))
      .limit(1);
    if (!inScopeRow) {
      outOfScopeCount++;
      continue;
    }
    // عدّ الاعتمادات **لكل بديلٍ مسحوب**، لا للمنتج ككل: بعد هجرة 0268 صار كلّ (منتج،
    // متغيّر) مستقلٌّ بمهمّته ومفتاحه الفريد، فحصرُ العدّ بالمنتج يجعل مسحَ البديل B
    // يرتدّ بـ«اكتملت الصورة» بمجرّد اعتماد البديل A (الجذر: مراجعة Codex P1 على PR #807).
    // صور legacy على مستوى الأمّ (variantId=NULL) لا تحتسب لبديلٍ محدَّد.
    // في وضع ANY_REGARDLESS يُتجاوَز فحصُ الاكتمال — المصوّر يضيف صورةً جديدةً حتى
    // للمنتج المكتمل (طلب المالك ٢٦/٨). في ONLY_MISSING (السلوك القائم) يُفلتَر.
    if ((campaign.imagesPolicy ?? "ONLY_MISSING") === "ONLY_MISSING") {
      const [approvedCount] = await tx
        .select({ n: sql<number>`count(*)` })
        .from(productImages)
        .where(
          and(
            eq(productImages.productId, productId),
            eq(productImages.reviewStatus, "APPROVED"),
            variantId == null ? isNull(productImages.variantId) : eq(productImages.variantId, variantId),
          ),
        );
      if (Number(approvedCount?.n ?? 0) >= requiredImages) {
        completedCount++;
        continue;
      }
    }
    const inScope = inScopeRow;
    const completedImages = await completedCampaignImageCount(tx, {
      campaignId: Number(campaign.id),
      imagesPolicy: campaign.imagesPolicy ?? "ONLY_MISSING",
      productId,
      variantId,
    });
    const [created] = await tx
      .insert(productImageJobs)
      .values({
        productId,
        // البديلُ يُحفَظ على المهمّة فتذهب الصورةُ إليه على approve (`task.variantId` يمرَّر
        // إلى `productImages.variantId`). المفتاح الفريد الجديد (0268) يعزل كل بديلٍ عن
        // زميله بلا تصادم — راجع تعليق `oneActivePerProduct` في schema.
        variantId,
        campaignId: Number(campaign.id),
        branchId: Number(campaign.branchId),
        sourceProductHash: productContentHash(inScope),
        mode: "FLATTEN",
        status: "ASSIGNED",
        priority: "NORMAL",
        dueAt: campaign.dueAt,
        revision: 1,
        assignedTo: actor.userId,
        assignedBy: actor.userId,
        assignedAt: new Date(),
        barcodeVerifiedBy: actor.userId,
        barcodeVerifiedAt: new Date(),
        createdBy: actor.userId,
        // يبقى ordinal الصورة ثابتاً طوال المهمة، ثم يُستخدم لترتيب النشر حتى لو
        // اكتملت صورة سابقة وعاد المنتج إلى الطابور لجولة تالية.
        activeSlot: Math.min(MAX_REQUIRED_IMAGES, completedImages + 1),
        templateVersion: 1,
      })
      .$returningId()
      .catch((error: unknown) => {
        // ماسحان متزامنان على البديل نفسه: القيد الفريد (productId, variantScope, activeSlot)
        // يمنع التكرار، لكنّ الخطأ الخام كان يصل الخاسرَ عطلاً داخلياً بدل «بيد زميل».
        if ((error as { code?: string }).code === "ER_DUP_ENTRY") {
          throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: `«${displayName}» لم يُفتح لك`, why: "زميلٌ مسح الباركود نفسه قبلك بلحظة، ومهمّة المنتج الواحد لا تُفتح لاثنين معاً", doThis: "انتقل إلى المنتج التالي، أو اطلب من المدير نقل المهمّة إليك بإعادة الإسناد" }) });
        }
        throw error;
      });
    const taskId = Number(created.id);
    await writeStudioAuditTx(tx, auditValues(actor, "productStudio.claimByBarcode.created", taskId, { productId, variantId, campaignId: Number(campaign.id) }));
    return { taskId, productId, variantId, productName: displayName, claimed: true as const, revision: 1, ...(await studioImageProgress(tx, productId, Number(campaign.id), variantId)) };
  }
  // ترتيبُ التشخيص من الأخصّ إلى الأعمّ: «اكتملت» يسبق «خارج النطاق» يسبق «فرعٌ آخر»،
  // فالمصوّر يقرأ سبباً واحداً محدَّداً بدل عدّة سببٍ عامّ محتمل.
  if (completedCount > 0) {
    throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: `«${displayName}» لا يحتاج تصويراً في حملتك`, why: "بلغت صوره المعتمَدة العددَ المطلوب في الحملة، وسياستها «الناقصة فقط»", doThis: "انتقل إلى المنتج التالي، واطلب من المدير ضبط سياسة الحملة على «كل المنتجات» إن أردتَ إضافة صورةٍ له رغم اكتماله" }) });
  }
  if (outOfScopeCount > 0) {
    throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: `«${displayName}» خارج نطاق حملاتك النشطة`, why: "فئة المنتج (أو قائمة منتجات الحملة) لا تشمله، والمسح يفتح ما يقع داخل النطاق وحده", doThis: "انتقل إلى منتجٍ داخل نطاق الحملة، واطلب من المدير توسيع نطاقها ليشمل فئة هذا المنتج" }) });
  }
  if (branchMismatchCount > 0) {
    throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: `«${displayName}» لم يُفتح لك`, why: "حملاتك النشطة تتبع فرعاً غير فرعك الحاليّ، ومهمّة التصوير تُنشأ في فرع حملتها", doThis: "اطلب من المدير إنشاء حملةٍ لفرعك، أو نقلك إلى فرع الحملة، ثمّ أعد المسح" }) });
  }
  // احتياط: لا حملات مطابقة لأيّ سبب — يحدث حين تتغيّر الحملات بين استعلامَين.
  throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: `«${displayName}» ليس ضمن حملة تصويرٍ مُسنَدةٍ إليك`, why: "تغيّرت الحملات بين قراءتين أثناء المسح، فلم يبقَ ما يطابق هذا المنتج في حملاتك", doThis: "أعد مسح الباركود، وإن تكرّر فاطلب من المدير التأكّد من حملة هذا المنتج" }) });
}

/**
 * مسحُ باركودٍ يفتح العمل مباشرةً — قلب شاشة المصوّر.
 *
 * كان الباركود يبحث في مهامّ المصوّر **المسنَدة إليه سلفاً** فقط، فلا يفتح عملاً جديداً:
 * يمسح منتجاً من الحملة فلا يجد شيئاً. هنا يسحب المصوّر المنتجَ إلى يده بنفسه:
 * إن كانت له مهمّةٌ فتُفتَح، وإن كانت في طابور حملةٍ هو أحد مصوّريها فتُسنَد إليه ذرّياً
 * تحت قفلٍ — فلا يسحب اثنان المنتج نفسه.
 */
export async function claimStudioProductByBarcode(actor: ProductStudioActor, barcode: string) {
  assertStudioOperationBinding(actor, "productStudio.claimByBarcode");
  const resolved = await resolveStudioBarcode(actor, barcode);
  const productId = Number(resolved.productId);
  const variantId = resolved.variantId == null ? null : Number(resolved.variantId);
  // اسمُ العرض للرسائل يجمع المنتج والبديل (إن وُجد).
  const displayName = resolved.variantName ? `${resolved.productName} — ${resolved.variantName}` : resolved.productName;
  const eligibleQueueCampaign = sql`exists (select 1 from ${productStudioCampaigns} c
    where c.id = ${productImageJobs.campaignId} and c.status = 'ACTIVE'
    ${canCrossBranches(actor) ? sql`` : sql`and c.branchId = ${actor.branchId}`}
    ${isManager(actor) ? sql`` : sql`and exists (select 1 from ${productStudioCampaignAssignees} ca where ca.campaignId = c.id and ca.userId = ${actor.userId})`})`;
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.claimByBarcode");
    // البحثُ عن مهمّةٍ نشطة يُقيَّد بـ **البديل نفسه**، مع سماحٍ باستهداف مهمّة الطابور
    // المستوى-الأمّ (`variantId IS NULL`) إن كان الماسحُ يمسح بديلاً ولا مهمّةَ خاصّةً بذلك
    // البديل بعد. حتى صدور هجرة 0268 كان (productId, activeSlot) وحده يُطابق ⇒ مسحُ بديلٍ
    // آخر من المنتج نفسه يقع على مهمّة الزميل ويصله CONFLICT. الآن كل (منتج، متغيّر)
    // مستقلٌّ بمفتاحه الفريد، ومهمّةُ الطابور تظلّ «قابلةً للترقية» إلى بديلٍ محدَّد.
    //
    // الأولويّة: مهمّةٌ خاصّةٌ بالبديل (variantId=Y) تُقدَّم على مهمّة الأمّ (NULL)،
    // فالمصوّر يعمل على عمله المُسنَد قبل أن يسحب من الطابور.
    const specificMatch = variantId == null
      ? null
      : (
          await tx
            .select({ id: productImageJobs.id, status: productImageJobs.status, assignedTo: productImageJobs.assignedTo, assignedBy: productImageJobs.assignedBy, assignedAt: productImageJobs.assignedAt, submittedAt: productImageJobs.submittedAt, campaignId: productImageJobs.campaignId, branchId: productImageJobs.branchId, revision: productImageJobs.revision, variantId: productImageJobs.variantId, barcodeVerifiedBy: productImageJobs.barcodeVerifiedBy })
            .from(productImageJobs)
            .where(and(eq(productImageJobs.productId, productId), isNotNull(productImageJobs.activeSlot), eq(productImageJobs.variantId, variantId)))
            .orderBy(sql`case when ${productImageJobs.assignedTo} = ${actor.userId} and ${productImageJobs.status} in ('ASSIGNED', 'IN_PROGRESS', 'REJECTED') then 0 when ${productImageJobs.assignedTo} is null and ${productImageJobs.status} in ('ASSIGNED', 'IN_PROGRESS', 'REJECTED') and ${eligibleQueueCampaign} then 1 else 2 end`, asc(productImageJobs.id))
            .limit(1)
            .for("update")
        )[0];
    const parentMatch = specificMatch
      ? undefined
      : (
          await tx
            .select({ id: productImageJobs.id, status: productImageJobs.status, assignedTo: productImageJobs.assignedTo, assignedBy: productImageJobs.assignedBy, assignedAt: productImageJobs.assignedAt, submittedAt: productImageJobs.submittedAt, campaignId: productImageJobs.campaignId, branchId: productImageJobs.branchId, revision: productImageJobs.revision, variantId: productImageJobs.variantId, barcodeVerifiedBy: productImageJobs.barcodeVerifiedBy })
            .from(productImageJobs)
            .where(and(eq(productImageJobs.productId, productId), isNotNull(productImageJobs.activeSlot), isNull(productImageJobs.variantId)))
            .orderBy(sql`case when ${productImageJobs.assignedTo} = ${actor.userId} and ${productImageJobs.status} in ('ASSIGNED', 'IN_PROGRESS', 'REJECTED') then 0 when ${productImageJobs.assignedTo} is null and ${productImageJobs.status} in ('ASSIGNED', 'IN_PROGRESS', 'REJECTED') and ${eligibleQueueCampaign} then 1 else 2 end`, asc(productImageJobs.id))
            .limit(1)
            .for("update")
        )[0];
    const active = specificMatch ?? parentMatch;
    if (!active) {
      // لا مهمّة نشطة لهذا البديل ⇒ نُنشئها فوراً إن كان المنتج داخل نطاق حملةٍ نشطة والماسحُ أحد
      // مصوّريها ولم يبلغ المنتج عدد الصور المطلوب. بدون هذا كان المصوّر يقف عاجزاً حتى
      // يُولّد المدير الطابور يدوياً — وهو ما يكسر انسيابية «امسح ثم صوّر».
      return claimFreshCampaignTask(tx, actor, resolved);
    }
    if (!["ASSIGNED", "IN_PROGRESS", "REJECTED"].includes(active.status)) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: `«${displayName}» لا يُفتح للتصوير الآن`, why: active.status === "PENDING_REVIEW" ? "صوره أُرسلت للاعتماد وتنتظر قرار المراجع" : "المهمة مغلقة ولا يجوز إعادتها إلى التصوير بالمسح", doThis: "انتقل إلى المنتج التالي، أو راجع المدير إذا كانت الحالة تحتاج إجراءً إدارياً" }) });
    }
    // ترقيةُ variantId قبل الرجوع «لصاحبها»: إن كان المدير أسنَد مهمّةً مستوى-أمّ
    // (variantId=NULL) إلى المصوّر ثمّ مسح المصوّرُ باركود بديلٍ محدَّد، الصورةُ يجب أن
    // تذهب لذاك البديل. بلا هذه الترقية كانت المهمّةُ تُغلَق مبكّراً بـ«صاحبها» ثمّ الاعتماد
    // ينشر `productImages.variantId=NULL` فتظهر لكل البدائل (الجذر: مراجعة Codex P1 على PR #807).
    if (variantId != null && active.variantId == null && Number(active.assignedTo) === actor.userId) {
      await tx
        .update(productImageJobs)
        .set({ variantId, barcodeVerifiedBy: actor.userId, barcodeVerifiedAt: new Date(), revision: sql`${productImageJobs.revision} + 1` })
        .where(eq(productImageJobs.id, active.id));
      await writeStudioAuditTx(tx, 
        auditValues(actor, "productStudio.claimByBarcode.upgradeVariant", Number(active.id), { productId, variantId, barcode: barcode.slice(0, 64) }),
      );
      return { taskId: Number(active.id), productId, variantId, productName: displayName, claimed: false as const, revision: Number(active.revision) + 1, ...(await studioImageProgress(tx, productId, active.campaignId == null ? null : Number(active.campaignId), variantId)) };
    }
    if (Number(active.assignedTo) === actor.userId) {
      if (Number(active.barcodeVerifiedBy) !== actor.userId) {
        await tx.update(productImageJobs).set({ barcodeVerifiedBy: actor.userId, barcodeVerifiedAt: new Date(), revision: sql`${productImageJobs.revision} + 1` }).where(eq(productImageJobs.id, active.id));
        return { taskId: Number(active.id), productId, variantId, productName: displayName, claimed: false as const, revision: Number(active.revision) + 1, ...(await studioImageProgress(tx, productId, active.campaignId == null ? null : Number(active.campaignId), variantId)) };
      }
      return { taskId: Number(active.id), productId, variantId, productName: displayName, claimed: false as const, revision: Number(active.revision), ...(await studioImageProgress(tx, productId, active.campaignId == null ? null : Number(active.campaignId), variantId)) };
    }
    if (active.status === "PENDING_REVIEW" || active.submittedAt != null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `«${displayName}» صُوِّر بالفعل وبانتظار الاعتماد`,
          why: "التقط زميلٌ صورةً لهذا المنتج وأرسلها للاعتماد، ولا حاجة لإعادة تصويره",
          doThis: "انتقل إلى المنتج التالي في الطابور",
        }),
      });
    }
    // إن كانت المهمّة مسندة لزميل (assignedTo != null)
    if (active.assignedTo != null) {
      // إن كان مسحاً ذاتياً لم يُصوَّر ومضى عليه أكثر من 15 دقيقة، يُتاح للمصوّر الجديد الذي بيده المنتج حالياً استلامه
      // بشرط استيفاء عضوية الحملة والفرع:
      const isSelfClaimed = active.assignedBy != null && Number(active.assignedBy) === Number(active.assignedTo);
      const CLAIM_STALE_MS = 15 * 60 * 1_000;
      const isStaleClaim = isSelfClaimed && active.status === "ASSIGNED" && active.submittedAt == null && (
        !active.assignedAt || (Date.now() - new Date(active.assignedAt).getTime() > CLAIM_STALE_MS)
      );
      if (isStaleClaim) {
        if (!canCrossBranches(actor) && (actor.branchId == null || Number(active.branchId) !== Number(actor.branchId))) {
          throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: `«${displayName}» لم يُفتح لك`, why: "مهمّة هذا المنتج أُنشئت في فرعٍ غير فرعك، والسحب لا يعبر الفروع", doThis: "اطلب من المدير إنشاء حملةٍ لفرعك، أو نقل هذه المهمّة إلى فرعك" }) });
        }
        if (active.campaignId != null) {
          const member = (
            await tx
              .select({ id: productStudioCampaignAssignees.id })
              .from(productStudioCampaignAssignees)
              .where(and(eq(productStudioCampaignAssignees.campaignId, Number(active.campaignId)), eq(productStudioCampaignAssignees.userId, actor.userId)))
              .limit(1)
          )[0];
          if (!member && !isManager(actor)) {
            throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر سحب هذه المهمّة", why: "لستَ ضمن مصوّري الحملة التي تتبعها، والسحب محصورٌ بمصوّريها", doThis: "اطلب من المدير إضافتك إلى مصوّري الحملة، ثمّ أعد مسح الباركود" }) });
          }
        }
        const upgradeVariant = variantId != null && active.variantId == null;
        await tx
          .update(productImageJobs)
          .set({
            assignedTo: actor.userId,
            assignedBy: actor.userId,
            assignedAt: new Date(),
            barcodeVerifiedBy: actor.userId,
            barcodeVerifiedAt: new Date(),
            ...(upgradeVariant ? { variantId } : {}),
            revision: sql`${productImageJobs.revision} + 1`,
          })
          .where(eq(productImageJobs.id, active.id));
        await writeStudioAuditTx(tx, 
          auditValues(actor, "productStudio.claimByBarcode.reclaimStale", Number(active.id), {
            productId,
            variantId,
            previousAssigneeId: Number(active.assignedTo),
            barcode: barcode.slice(0, 64),
            campaignId: active.campaignId == null ? null : Number(active.campaignId),
          }),
        );
        return {
          taskId: Number(active.id),
          productName: displayName,
          claimed: true as const,
          revision: Number(active.revision) + 1,
          ...(await studioImageProgress(tx, productId, active.campaignId == null ? null : Number(active.campaignId), variantId)),
        };
      }

      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `«${displayName}» قيد العمل لدى زميلٍ آخر الآن`,
          why: "المهمّة مفتوحة لدى مصوّرٍ غيرك حالياً، ولا تُفتح المهمّة الواحدة لاثنين معاً",
          doThis: "انتقل إلى المنتج التالي، أو اطلب من المدير إعادة إسنادها إن كان الزميل قد غادر",
        }),
      });
    }
    // فحصُ الفرع وحده هنا: `assertTaskAccess` تفشل مغلقةً على صفٍّ **بلا منفّذ**
    // (`Number(null) === 0` لا يساوي معرّف أحد) — وهو بالضبط ما يعنيه السحب.
    // التخويل الحقيقيّ تحته: عضويّةُ الحملة.
    if (!canCrossBranches(actor) && (actor.branchId == null || Number(active.branchId) !== Number(actor.branchId))) {
      throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: `«${displayName}» لم يُفتح لك`, why: "مهمّة هذا المنتج أُنشئت في فرعٍ غير فرعك، والسحب لا يعبر الفروع", doThis: "اطلب من المدير إنشاء حملةٍ لفرعك، أو نقل هذه المهمّة إلى فرعك" }) });
    }
    // السحب مشروطٌ بعضوية الحملة: لا يسحب من ليس مصوّراً فيها.
    if (active.campaignId == null) {
      throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: `«${displayName}» لا يُسحَب بمسح الباركود`, why: "مهمّته أُنشئت بإسنادٍ مباشرٍ من المدير خارج أيّ حملة، والسحب بالمسح خاصٌّ بمهامّ الحملات", doThis: "اطلب من المدير إسناد المهمّة إليك، ثمّ افتحها من تبويب «مهامّي»" }) });
    }
    // حالةُ الحملة مطلوبةٌ هنا أيضاً بعد إضافة PAUSED (٢٨/٨، مراجعة Codex P1): «التجميد
    // الذكيّ» على مستوى الحملة يعني أنّ **الطابور المُسنَد مُسبقاً** يبقى قابلاً للإتمام
    // لكن السحبَ الطازج يتوقّف. `claimFreshCampaignTask` مغطّى بفلترِ `status='ACTIVE'`،
    // أمّا هذا المسار (مهمّةٌ **موجودةٌ سلفاً** في الطابور بلا مُسنَد) فكان يُسنِد بلا فحص
    // حالة الحملة ⇒ المصوّر يستمرّ في سحب المنتجات الـ٥٠٠ المولَّدة سلفاً حتى بعد الإيقاف.
    // القفلُ للقراءة (`for("update")` عليه) — العمليةُ ذرّية.
    const [campaignRow] = await tx
      .select({ status: productStudioCampaigns.status })
      .from(productStudioCampaigns)
      .where(eq(productStudioCampaigns.id, Number(active.campaignId)))
      .limit(1);
    if (campaignRow?.status === "PAUSED") {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: `«${displayName}» لا يُسحَب الآن`, why: "حملته موقوفةٌ مؤقّتاً، والإيقاف يمنع سحب عملٍ جديدٍ منها بينما يبقى المُسنَد سلفاً قابلاً للإتمام", doThis: "أكمل مهامّك المُسنَدة من تبويب «مهامّي»، واطلب من المدير «استئناف الحملة» لتعود قابلةً للسحب" }) });
    }
    if (campaignRow?.status === "COMPLETED" || campaignRow?.status === "CANCELLED") {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: `«${displayName}» لا يُسحَب الآن`, why: "حملته مُغلقة (مكتملة أو ملغاة)، والمُغلقة لا تفتح عملاً جديداً", doThis: "امسح منتجاً من حملةٍ نشطة، واطلب من المدير حملةً جديدةً إن كان هذا المنتج ما زال يحتاج صورة" }) });
    }
    const member = (
      await tx
        .select({ id: productStudioCampaignAssignees.id })
        .from(productStudioCampaignAssignees)
        .where(and(eq(productStudioCampaignAssignees.campaignId, Number(active.campaignId)), eq(productStudioCampaignAssignees.userId, actor.userId)))
        .limit(1)
    )[0];
    if (!member && !isManager(actor)) {
      throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر سحب هذه المهمّة", why: "لستَ ضمن مصوّري الحملة التي تتبعها، والسحب من الطابور محصورٌ بمصوّريها", doThis: "اطلب من المدير إضافتك إلى مصوّري الحملة، ثمّ أعد مسح الباركود" }) });
    }
    // ترقيةُ variantId إن كانت المهمّةُ في الطابور الأمّ (NULL) والماسحُ يمسح بديلاً محدَّداً:
    // الصورةُ ستذهب لهذا البديل بالتحديد (approve يمرّرها إلى productImages.variantId).
    // بلا الترقية كانت مهمّةُ الطابور تظلّ بلا variantId فتُنشَر الصورةُ على مستوى الأمّ
    // فتُعرض لكل البدائل — نقيض «صورةٌ لكل بديل».
    const upgradeVariant = variantId != null && active.variantId == null;
    await tx
      .update(productImageJobs)
      .set({
        assignedTo: actor.userId,
        assignedBy: actor.userId,
        assignedAt: new Date(),
        barcodeVerifiedBy: actor.userId,
        barcodeVerifiedAt: new Date(),
        ...(upgradeVariant ? { variantId } : {}),
        revision: sql`${productImageJobs.revision} + 1`,
      })
      .where(eq(productImageJobs.id, active.id));
    await writeStudioAuditTx(tx, 
      auditValues(actor, "productStudio.claimByBarcode", Number(active.id), { productId, variantId, upgradedFromParent: upgradeVariant, barcode: barcode.slice(0, 64), campaignId: Number(active.campaignId) }),
    );
    return { taskId: Number(active.id), productId, variantId, productName: displayName, claimed: true as const, revision: Number(active.revision) + 1, ...(await studioImageProgress(tx, productId, Number(active.campaignId), variantId)) };
  });
}

export async function resolveStudioBarcode(actor: ProductStudioActor, barcode: string) {
  assertStudioOperationBinding(actor, "productStudio.resolveBarcode");
  return resolveStudioBarcodeInternal(actor, barcode);
}

export async function listStudioAssignees(actor: ProductStudioActor) {
  assertStudioOperationBinding(actor, "productStudio.assignees");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة قائمة مصوّري الاستوديو وصلاحياتهم تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء" }) });
  const rows = await requireDb()
    .select({
      id: users.id,
      name: users.name,
      role: users.role,
      branchId: users.branchId,
      permissionsOverride: users.permissionsOverride,
    })
    .from(users)
    .where(eq(users.isActive, true))
    .orderBy(asc(users.name));
  // تُعاد **كل** كوادر الفرع، لا من يملك الصلاحية فقط، مع علَمٍ يفصل بينهم.
  // كان الترشيح يُخفي الكاشير والمندوب وغيرهم فيبدو للمدير أنّ موظفيه «ناقصون» بلا سبب
  // ظاهر — ولا يعرف أنّ العلّة صلاحيةٌ مفقودة ولا أين يمنحها.
  return Promise.all(rows
    .filter((u) => canCrossBranches(actor) || Number(u.branchId) === Number(actor.branchId))
    .map(async ({ id, name, role, branchId, permissionsOverride }) => ({
      id,
      name: name || `مستخدم ${id}`,
      role,
      branchId,
      canStudio: await withTx(tx => canStudioPhotographTx(tx, Number(id)), { gate: "NONE" }).catch(() => false),
    })));
}

/**
 * منحُ صلاحية استوديو المنتجات لموظفٍ في فرع المدير — بفعلٍ صريحٍ مُدقَّق.
 *
 * لماذا من هنا: المدير يرى فريقه في شاشة الحملة، وإرسالُه إلى شاشة المستخدمين ليمنح
 * وحدةً واحدة ثمّ يعود احتكاكٌ بلا فائدة. ولماذا **بزرٍّ لا تلقائياً عند الاختيار**:
 * توسيعُ صلاحيةٍ فعلٌ يستحقّ قصداً صريحاً وأثراً، لا أثراً جانبياً لاختيارٍ في نموذج.
 *
 * النطاق ضيّقٌ عمداً: يفتح `productStudio` وحده ولا يمسّ أيّ وحدةٍ أخرى، ولا يعمل عبر
 * الفروع لغير من يعبرها، ولا يرفع دور المستخدم.
 */
export async function grantStudioAccess(actor: ProductStudioActor, userId: number) {
  assertStudioOperationBinding(actor, "productStudio.grantStudioAccess");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة قائمة مصوّري الاستوديو وصلاحياتهم تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء" }) });
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.grantStudioAccess");
    const currentTarget = await loadOperationUserTx(tx, userId);
    const [target] = await tx
      .select({ id: users.id, name: users.name, role: users.role, branchId: users.branchId, permissionsOverride: users.permissionsOverride })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.isActive, true)))
      .limit(1)
      .for("update");
    if (!target) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر منح صلاحية الاستوديو", why: "الحساب المختار غير موجودٍ أو غير نشط — أُوقف بعد فتحك القائمة", doThis: "حدّث قائمة الموظّفين واختر حساباً نشطاً، ثمّ أعد المنح" }) });
    if (!canCrossBranches(actor) && (actor.branchId == null || Number(target.branchId) !== Number(actor.branchId))) {
      throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر منح صلاحية الاستوديو", why: "الموظّف يتبع فرعاً غير فرعك، ومنح الصلاحيات لا يعبر الفروع", doThis: "امنح الصلاحية لموظّفٍ من فرعك، أو اطلب من مدير النظام منحها لموظّفي الفروع الأخرى" }) });
    }
    const hasCompleteCanonicalWorkspace = STUDIO_PHOTOGRAPHER_OPERATIONS.every(
      (path) => canonicalOperationAllowed(currentTarget, path) === true,
    );
    const alreadyAuthorized = currentTarget.operationPolicyEnabled
      ? hasCompleteCanonicalWorkspace
      : await canStudioPhotographTx(tx, userId);
    if (alreadyAuthorized) {
      return { granted: false as const, name: target.name };
    }
    // Starting a persisted user policy is an explicit legacy conversion. Seed
    // it from the resolved effective policy so a studio-only grant cannot
    // reactivate operations suppressed by legacy user restrictions.
    const priorPolicy: OperationPolicy = currentTarget.operationPolicy ??
      currentTarget.resolvedOperationPolicy ??
      { version: 1, grants: {} };
    const studioPaths = Array.from(
      new Set([
        ...STUDIO_PHOTOGRAPHER_OPERATIONS,
        "productStudio.myCampaigns",
        "productStudio.taskPreviousImages",
        "productStudio.nextPhotographerTask",
        "productStudio.claimByBarcode",
        "productStudio.submitCandidate",
        "productStudio.revert",
      ]),
    );
    const nextPolicy: OperationPolicy = {
      ...priorPolicy,
      grants: {
        ...priorPolicy.grants,
        ...Object.fromEntries(studioPaths.map((path) => [`operation.${path}`, true])),
      },
    };
    await tx.update(users).set({
      operationPolicy: nextPolicy,
      operationPolicyRevision: sql`${users.operationPolicyRevision} + 1`,
    }).where(eq(users.id, userId));
    await writeStudioAuditTx(tx, {
      userId: actor.userId,
      branchId: actor.branchId,
      action: "productStudio.grantAccess",
      entityType: "user",
      entityId: String(userId),
      oldValue: { operations: studioPaths.filter((path) => priorPolicy.grants[`operation.${path}`] === true) },
      newValue: { operations: studioPaths },
    });
    return { granted: true as const, name: target.name };
  });
}

/**
 * جلب متغيّرات ووحدات المنتج المتاحة للاستوديو برخصة قراءة الاستوديو
 * دون كشف الأسعار أو التكاليف أو البيانات الإدارية الحساسة.
 */
export async function getStudioProductUnits(actor: ProductStudioActor, productId: number) {
  assertStudioOperationBinding(actor, "productStudio.productUnits");
  const db = requireDb();

  const product = (
    await db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.id, productId), eq(products.isActive, true), eq(products.isService, false)))
      .limit(1)
  )[0];

  if (!product) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المنتج غير متاح للاستوديو",
        why: "المنتج غير موجود أو معطّل أو من نوع خدمة لا تتطلب تصويراً",
        doThis: "اختر منتجاً نشطاً من قائمة منتجات الاستوديو",
      }),
    });
  }

  const variants = await db
    .select({
      id: productVariants.id,
      variantName: productVariants.variantName,
      color: productVariants.color,
      size: productVariants.size,
      sku: productVariants.sku,
      isActive: productVariants.isActive,
    })
    .from(productVariants)
    .where(and(eq(productVariants.productId, productId), eq(productVariants.isActive, true)));

  const variantIds = variants.map((v) => Number(v.id));
  const units = variantIds.length > 0
    ? await db
        .select({
          id: productUnits.id,
          variantId: productUnits.variantId,
          unitName: productUnits.unitName,
          barcode: productUnits.barcode,
        })
        .from(productUnits)
        .where(and(inArray(productUnits.variantId, variantIds), eq(productUnits.isActive, true)))
    : [];

  return {
    variants: variants.map((v) => ({
      id: Number(v.id),
      variantName: v.variantName,
      color: v.color,
      size: v.size,
      sku: v.sku,
      isActive: v.isActive,
      unitBarcodes: Object.fromEntries(
        units
          .filter((u) => Number(u.variantId) === Number(v.id) && u.barcode)
          .map((u) => [u.unitName, u.barcode!]),
      ),
    })),
    unitTemplate: Array.from(new Set(units.map((u) => u.unitName))).map((unitName) => ({ unitName })),
  };
}

/**
 * ربط باركود غير معروف بوحدة منتج نشطة من واجهة الاستوديو
 * مع التحقق من أن الوحدة والمتغيّر والمنتج نشطون وغير خدميين.
 */
export async function linkStudioBarcode(
  actor: ProductStudioActor,
  input: { productUnitId: number; barcode: string; note?: string | null },
) {
  assertStudioOperationBinding(actor, "productStudio.linkBarcode");
  return withTx(async (tx) => {
    await acquireCatalogBarcodeWriteLock(tx);
    const [unit] = await tx
      .select({
        id: productUnits.id,
      })
      .from(productUnits)
      .innerJoin(productVariants, eq(productVariants.id, productUnits.variantId))
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(
        and(
          eq(productUnits.id, input.productUnitId),
          eq(productUnits.isActive, true),
          eq(productVariants.isActive, true),
          eq(products.isActive, true),
          eq(products.isService, false),
        ),
      )
      .limit(1)
      .for("share");

    if (!unit) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر ربط الباركود",
          why: "وحدة القياس أو المنتج غير موجود أو معطّل أو نوعه خدمة",
          doThis: "اختر وحدة نشطة لمنتج متاح في الاستوديو",
        }),
      });
    }

    return addUnitBarcodeAliasTx(
      tx,
      input.productUnitId,
      input.barcode,
      input.note ?? "رُبط من استوديو المنتجات",
      actor.userId,
      { lockAlreadyHeld: true },
    );
  });
}

/**
 * مصفوفة باركودات وبدائل المنتج — القلب التقني لمنع فخ تصوير باركود واحد وإغفال باقي البدائل.
 * يعيد كافة البدائل النشطة، وحداتها، باركوداتها (الأساسية والبديلة)، حالة الصور المعتمدة، والمهام الجارية.
 */
export async function getStudioProductVariantMatrix(actor: ProductStudioActor, productId: number) {
  assertStudioOperationBinding(actor, "productStudio.variantMatrix");
  const db = requireDb();

  const [product] = await db
    .select({
      id: products.id,
      name: products.name,
      isActive: products.isActive,
      isService: products.isService,
    })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.isActive, true), eq(products.isService, false)))
    .limit(1);

  if (!product) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المنتج غير متاح للاستوديو",
        why: "المنتج غير موجود أو معطّل أو من نوع خدمة لا تتطلب تصويراً",
        doThis: "اختر منتجاً نشطاً من قائمة منتجات الاستوديو",
      }),
    });
  }

  // 1. جلب المتغيرات
  const variants = await db
    .select({
      id: productVariants.id,
      variantName: productVariants.variantName,
      sku: productVariants.sku,
      variantKind: productVariants.variantKind,
      color: productVariants.color,
      colorHex: productVariants.colorHex,
      size: productVariants.size,
      isActive: productVariants.isActive,
    })
    .from(productVariants)
    .where(and(eq(productVariants.productId, productId), eq(productVariants.isActive, true)))
    .orderBy(asc(productVariants.id));

  const variantIds = variants.map((v) => Number(v.id));

  // 2. جلب الوحدات
  const units = variantIds.length > 0
    ? await db
        .select({
          id: productUnits.id,
          variantId: productUnits.variantId,
          unitName: productUnits.unitName,
          barcode: productUnits.barcode,
          isBaseUnit: productUnits.isBaseUnit,
        })
        .from(productUnits)
        .where(and(inArray(productUnits.variantId, variantIds), eq(productUnits.isActive, true)))
        .orderBy(asc(productUnits.id))
    : [];

  const unitIds = units.map((u) => Number(u.id));

  // 3. جلب باركودات الوحدات البديلة
  const aliasRows = unitIds.length > 0
    ? await db
        .select({
          productUnitId: productUnitBarcodes.productUnitId,
          barcode: productUnitBarcodes.barcode,
        })
        .from(productUnitBarcodes)
        .where(inArray(productUnitBarcodes.productUnitId, unitIds))
    : [];

  // 4. جلب الصور المعتمدة للمنتج (المستوى العام وبدائل)
  const approvedImages = await db
    .select({
      id: productImages.id,
      variantId: productImages.variantId,
      isPrimary: productImages.isPrimary,
      thumbDataUrl: sql<string | null>`CASE WHEN ${productImages.objectKey} IS NOT NULL AND ${productImages.contentHash} IS NOT NULL THEN NULL ELSE ${productImages.thumbDataUrl} END`,
      contentHash: productImages.contentHash,
      objectKey: productImages.objectKey,
      url: sql<string>`CASE WHEN ${productImages.objectKey} IS NOT NULL AND ${productImages.contentHash} IS NOT NULL THEN '' ELSE ${productImages.url} END`,
    })
    .from(productImages)
    .where(and(eq(productImages.productId, productId), eq(productImages.reviewStatus, "APPROVED")))
    .orderBy(desc(productImages.isPrimary), asc(productImages.id));

  // 5. جلب المهام النشطة
  const activeJobs = await db
    .select({
      id: productImageJobs.id,
      variantId: productImageJobs.variantId,
      status: productImageJobs.status,
      assignedTo: productImageJobs.assignedTo,
      activeSlot: productImageJobs.activeSlot,
    })
    .from(productImageJobs)
    .where(and(eq(productImageJobs.productId, productId), isNotNull(productImageJobs.activeSlot)));

  // تجميع البيانات
  const aliasesByUnitId = new Map<number, string[]>();
  for (const a of aliasRows) {
    const list = aliasesByUnitId.get(Number(a.productUnitId)) ?? [];
    if (a.barcode && a.barcode.trim()) list.push(a.barcode.trim());
    aliasesByUnitId.set(Number(a.productUnitId), list);
  }

  const unitsByVariantId = new Map<number, typeof units>();
  for (const u of units) {
    const list = unitsByVariantId.get(Number(u.variantId)) ?? [];
    list.push(u);
    unitsByVariantId.set(Number(u.variantId), list);
  }

  const imagesByVariantId = new Map<number | "PARENT", typeof approvedImages>();
  for (const img of approvedImages) {
    const key = img.variantId == null ? "PARENT" : Number(img.variantId);
    const list = imagesByVariantId.get(key) ?? [];
    list.push(img);
    imagesByVariantId.set(key, list);
  }

  const activeJobByVariantId = new Map<number | "PARENT", (typeof activeJobs)[0]>();
  for (const j of activeJobs) {
    const key = j.variantId == null ? "PARENT" : Number(j.variantId);
    if (!activeJobByVariantId.has(key)) {
      activeJobByVariantId.set(key, j);
    }
  }

  const parentImages = imagesByVariantId.get("PARENT") ?? [];

  const matrixItems = variants.map((v) => {
    const vId = Number(v.id);
    const vUnits = unitsByVariantId.get(vId) ?? [];
    const allBarcodesSet = new Set<string>();

    const structuredUnits = vUnits.map((u) => {
      const uAliases = aliasesByUnitId.get(Number(u.id)) ?? [];
      if (u.barcode && u.barcode.trim()) allBarcodesSet.add(u.barcode.trim());
      for (const alias of uAliases) allBarcodesSet.add(alias);
      return {
        unitId: Number(u.id),
        unitName: u.unitName,
        barcode: u.barcode ?? null,
        isBaseUnit: Boolean(u.isBaseUnit),
        aliases: uAliases,
      };
    });

    const allBarcodes = Array.from(allBarcodesSet);
    const baseUnit = structuredUnits.find((u) => u.isBaseUnit);
    const primaryBarcode = baseUnit?.barcode ?? structuredUnits.find((u) => u.barcode)?.barcode ?? allBarcodes[0] ?? null;

    const vImages = imagesByVariantId.get(vId) ?? [];
    const primaryImg = vImages.find((img) => img.isPrimary) ?? vImages[0] ?? null;
    const vActiveJob = activeJobByVariantId.get(vId) ?? null;

    const status: "COVERED" | "IN_PROGRESS" | "MISSING" =
      vImages.length > 0 ? "COVERED" : vActiveJob ? "IN_PROGRESS" : "MISSING";

    return {
      variantId: vId,
      variantName: v.variantName || v.sku,
      sku: v.sku,
      variantKind: v.variantKind,
      color: v.color ?? null,
      colorHex: v.colorHex ?? null,
      size: v.size ?? null,
      primaryBarcode,
      allBarcodes,
      units: structuredUnits,
      approvedImagesCount: vImages.length,
      primaryImageThumb: primaryImg
        ? (inventoryProductImageUrl(Number(primaryImg.id), {
            url: primaryImg.url,
            objectKey: primaryImg.objectKey,
            contentHash: primaryImg.contentHash,
          }) ||
          primaryImg.thumbDataUrl ||
          null)
        : null,
      primaryImageId: primaryImg ? Number(primaryImg.id) : null,
      activeJob: vActiveJob
        ? {
            id: Number(vActiveJob.id),
            status: vActiveJob.status,
            assignedTo: vActiveJob.assignedTo ? Number(vActiveJob.assignedTo) : null,
            isMine: vActiveJob.assignedTo ? Number(vActiveJob.assignedTo) === actor.userId : false,
          }
        : null,
      status,
    };
  });

  const variantsWithImages = matrixItems.filter((item) => item.approvedImagesCount > 0).length;
  const variantsMissingImages = matrixItems.length - variantsWithImages;
  const isFullyCovered = matrixItems.length > 0 ? variantsMissingImages === 0 : parentImages.length > 0;
  const totalBarcodes = Array.from(new Set(matrixItems.flatMap((i) => i.allBarcodes))).length;

  return {
    productId,
    productName: product.name,
    totalVariants: matrixItems.length,
    totalBarcodes,
    variantsWithImages,
    variantsMissingImages,
    isFullyCovered,
    parentImagesCount: parentImages.length,
    parentPrimaryImageThumb: parentImages[0]
      ? (inventoryProductImageUrl(Number(parentImages[0].id), {
          url: parentImages[0].url,
          objectKey: parentImages[0].objectKey,
          contentHash: parentImages[0].contentHash,
        }) ||
        parentImages[0].thumbDataUrl ||
        null)
      : null,
    items: matrixItems,
  };
}

export interface MissingStudioImagesQueueInput {
  categoryId?: number | null;
  search?: string | null;
  limit?: number;
}

export interface MissingStudioImagesVariantChip {
  variantId: number;
  label: string;
  colorHex: string | null;
  barcode: string | null;
}

export interface MissingStudioImagesQueueItem {
  productId: number;
  productName: string;
  categoryId: number | null;
  categoryName: string | null;
  isBundle: boolean;
  primaryBarcode: string | null;
  totalActiveVariants: number;
  coveredVariants: number;
  missingVariants: MissingStudioImagesVariantChip[];
}

/**
 * طابور «منتجات بلا صور» الموجّه للمصوّر الدائم والمؤقت:
 * يعرض المنتجات النشطة غير الخدمية وغير البطاقات الرقمية التي تفتقر لصورة معتمدة (أو تنقصها صورة لأحد ألوانها النشطة)،
 * مع استبعاد ما ينتظر المراجعة حالياً (`PENDING_REVIEW`) أو ما يحجزه مصوّر نشط آخر الآن.
 */
export async function listMissingStudioImagesQueue(
  actor: ProductStudioActor,
  input: MissingStudioImagesQueueInput = {},
): Promise<{ totalMissingProducts: number; items: MissingStudioImagesQueueItem[] }> {
  assertStudioOperationBinding(actor, "productStudio.missingImagesQueue");
  const db = requireDb();
  const now = new Date();
  const limit = Math.max(1, Math.min(120, Math.trunc(input.limit ?? 60)));
  const search = (input.search ?? "").trim();

  const conds = [
    eq(products.isActive, true),
    eq(products.isService, false),
    sql`(${products.productType} IS NULL OR ${products.productType} <> 'DIGITAL_CARD')`,
  ];
  if (input.categoryId != null && input.categoryId > 0) {
    conds.push(eq(products.categoryId, input.categoryId));
  }
  if (search.length > 0) {
    const pattern = `%${search.replace(/[%_]/g, "\\$&")}%`;
    conds.push(
      sql`(${products.name} LIKE ${pattern} OR COALESCE(${products.searchNorm}, '') LIKE ${pattern} OR EXISTS (
        SELECT 1 FROM ${productVariants} pv_s
        LEFT JOIN ${productUnits} pu_s ON pu_s.variantId = pv_s.id
        WHERE pv_s.productId = ${products.id}
          AND (pv_s.sku LIKE ${pattern} OR pu_s.barcode LIKE ${pattern})
      ))`,
    );
  }

  // استبعاد المنتجات المحجوزة حالياً لمصوّر نشط آخر
  conds.push(
    sql`NOT EXISTS (
      SELECT 1 FROM ${productPhotographyLocks} ppl
      INNER JOIN ${users} u_l ON u_l.id = ppl.userId
      WHERE ppl.productId = ${products.id}
        AND ppl.expiresAt > ${now}
        AND ppl.userId <> ${actor.userId}
        AND u_l.isActive = TRUE
        AND (u_l.accessExpiresAt IS NULL OR u_l.accessExpiresAt > ${now})
    )`,
  );

  // مرشّح سريع في SQL: المنتج يملك على الأقل متغيّراً نشطاً بلا صورة معتمدة وبلا مهمة مراجعة معلّقة
  // (مع اشتراط صورة خاصة بالمتغيّر نفسه للمتغيّرات المسمّاة أو الملوّنة حتى تتطابق تغطية الأب مع منطق البدائل).
  conds.push(
    sql`EXISTS (
      SELECT 1 FROM ${productVariants} pv_m
      WHERE pv_m.productId = ${products.id}
        AND pv_m.isActive = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM ${productImages} pi_m
          WHERE pi_m.productId = ${products.id}
            AND pi_m.reviewStatus = 'APPROVED'
            AND (
              pi_m.variantId = pv_m.id
              OR (
                pi_m.variantId IS NULL
                AND COALESCE(TRIM(pv_m.color), '') = ''
                AND COALESCE(TRIM(pv_m.variantName), '') = ''
              )
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${productImageJobs} pj_m
          WHERE pj_m.productId = ${products.id}
            AND pj_m.status = 'PENDING_REVIEW'
            AND (
              pj_m.variantId = pv_m.id
              OR (
                pj_m.variantId IS NULL
                AND COALESCE(TRIM(pv_m.color), '') = ''
                AND COALESCE(TRIM(pv_m.variantName), '') = ''
              )
            )
        )
    )`,
  );

  const [countRow] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(products)
    .where(and(...conds));
  const totalMissingProducts = Number(countRow?.n ?? 0);
  if (totalMissingProducts === 0) {
    return { totalMissingProducts: 0, items: [] };
  }

  const candidateProducts = await db
    .select({
      id: products.id,
      name: products.name,
      categoryId: products.categoryId,
      categoryName: categories.name,
      isBundle: products.isBundle,
    })
    .from(products)
    .leftJoin(categories, eq(categories.id, products.categoryId))
    .where(and(...conds))
    .orderBy(desc(products.id))
    .limit(limit);

  const productIds = candidateProducts.map((p) => Number(p.id));
  if (productIds.length === 0) {
    return { totalMissingProducts: 0, items: [] };
  }

  const [variantRows, unitRows, approvedImgRows, pendingJobRows] = await Promise.all([
    db
      .select({
        id: productVariants.id,
        productId: productVariants.productId,
        color: productVariants.color,
        colorHex: productVariants.colorHex,
        size: productVariants.size,
        variantName: productVariants.variantName,
      })
      .from(productVariants)
      .where(and(inArray(productVariants.productId, productIds), eq(productVariants.isActive, true)))
      .orderBy(asc(productVariants.id)),
    db
      .select({
        variantId: productUnits.variantId,
        barcode: productUnits.barcode,
        isBaseUnit: productUnits.isBaseUnit,
      })
      .from(productUnits)
      .innerJoin(productVariants, eq(productVariants.id, productUnits.variantId))
      .where(and(inArray(productVariants.productId, productIds), eq(productUnits.isActive, true))),
    db
      .select({
        productId: productImages.productId,
        variantId: productImages.variantId,
      })
      .from(productImages)
      .where(and(inArray(productImages.productId, productIds), eq(productImages.reviewStatus, "APPROVED"))),
    db
      .select({
        productId: productImageJobs.productId,
        variantId: productImageJobs.variantId,
      })
      .from(productImageJobs)
      .where(and(inArray(productImageJobs.productId, productIds), eq(productImageJobs.status, "PENDING_REVIEW"))),
  ]);

  const barcodeByVariant = new Map<number, string>();
  for (const u of unitRows) {
    const vid = Number(u.variantId);
    const bc = (u.barcode ?? "").trim();
    if (!bc) continue;
    if (u.isBaseUnit || !barcodeByVariant.has(vid)) {
      barcodeByVariant.set(vid, bc);
    }
  }

  const parentCoveredProducts = new Set<number>();
  const variantCoveredIds = new Set<number>();
  for (const row of [...approvedImgRows, ...pendingJobRows]) {
    const pid = Number(row.productId);
    if (row.variantId == null) parentCoveredProducts.add(pid);
    else variantCoveredIds.add(Number(row.variantId));
  }

  const variantsByProduct = new Map<number, typeof variantRows>();
  for (const v of variantRows) {
    const pid = Number(v.productId);
    const list = variantsByProduct.get(pid) ?? [];
    list.push(v);
    variantsByProduct.set(pid, list);
  }

  const items: MissingStudioImagesQueueItem[] = [];
  for (const p of candidateProducts) {
    const pid = Number(p.id);
    const activeVariants = variantsByProduct.get(pid) ?? [];
    if (activeVariants.length === 0) continue;
    const missingVariants: MissingStudioImagesVariantChip[] = [];
    let coveredVariants = 0;
    for (const v of activeVariants) {
      const vid = Number(v.id);
      const isNamedOrColored = Boolean((v.color ?? "").trim() || (v.variantName ?? "").trim());
      const covered = isNamedOrColored
        ? variantCoveredIds.has(vid)
        : variantCoveredIds.has(vid) || parentCoveredProducts.has(pid);
      if (covered) {
        coveredVariants += 1;
      } else {
        const label = [v.color, v.size, v.variantName].map((s) => (s ?? "").trim()).filter(Boolean).join(" / ") || "النسخة الأساسية";
        missingVariants.push({
          variantId: vid,
          label,
          colorHex: v.colorHex ?? null,
          barcode: barcodeByVariant.get(vid) ?? null,
        });
      }
    }
    if (missingVariants.length === 0) continue;
    const firstBarcode =
      missingVariants.find((mv) => mv.barcode)?.barcode ??
      barcodeByVariant.get(Number(activeVariants[0]?.id)) ??
      null;
    items.push({
      productId: pid,
      productName: p.name,
      categoryId: p.categoryId == null ? null : Number(p.categoryId),
      categoryName: p.categoryName ?? null,
      isBundle: Boolean(p.isBundle),
      primaryBarcode: firstBarcode,
      totalActiveVariants: activeVariants.length,
      coveredVariants,
      missingVariants,
    });
  }

  return { totalMissingProducts, items };
}
