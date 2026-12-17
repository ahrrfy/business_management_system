import { assertStudioOperationBinding, assertStudioOperationTx, canStudioPhotographTx } from "../authorization/studioOperationAuthority";
import { TRPCError } from "@trpc/server";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { auditLogs, productImageObjectStaging, productImageJobs, productImages, productStudioCampaigns, products, users } from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import { requireDb, withTx } from "../tx";
import { canonicalImageMime, parseImageDimensions } from "../../lib/imageValidation";
import * as imageStoreModule from "../../lib/imageStore";
import { contentHash, getImageStore, objectKeyFor, shortHash, studioObjectPrefix } from "../../lib/imageStore";
import { invalidateProductStudioCaches } from "../productStudioCache";
import { logger } from "../../logger";
import { mysqlCodeFrom } from "@shared/errorMap.ar";
import { canCrossBranches } from "../../lib/branchAuthority";
import { createAppNotification } from "../appNotificationService";
import { generateAndSaveContentDraftForProduct } from "../productContentAiService";
import { MAX_PREVIEW_BYTES, MAX_REQUIRED_IMAGES, PROCESSING_AUTHORIZATION_MS, PROCESSING_PROOF_MS, UPLOAD_LEASE_MS, type ProductStudioActor, type StudioPriority, type StudioStatus } from "./types";
import { decodeStudioThumbnail } from "./webpCodec";
import {
  assertCampaignAccess,
  assertStoragePolicy,
  auditValues,
  cancelCampaignQueuedTasksInTx,
  cancelledTaskFields,
  decodeStudioImage,
  isManager,
  isRawOriginalKey,
  isRoutineStudioRecipient,
  productContentHash,
  publishedImageUrl,
  resolveReplaceTargetTx,
  stageStudioObject,
  studioAssignedEventKey,
  studioRejectedEventKey,
  type StudioTx,
  withStudioTx,
  writeStudioAuditTx,
} from "./shared";

/**
 * فرعُ المُسنَد إليه يجب أن يطابق فرع المُسنِد، وكلاهما يجب أن يكون **معروفاً**.
 *
 * كان الفحص `Number(assignee.branchId) !== Number(actor.branchId)` وحده، و`Number(null)`
 * يساوي صفراً ⇒ مديرٌ بلا فرعٍ يُسنِد إلى موظفٍ بلا فرع فيمرّ الشرط (0 !== 0 كاذب)،
 * وتُنشأ مهمةٌ بـ`branchId = NULL` لا يراها أحد بعدها: حرّاس الوصول تفشل مغلقةً على
 * فرعٍ مجهول، فتصير المهمة يتيمةً لا يبلغها إلّا مديرُ النظام.
 */
function assertAssignableBranch(actor: ProductStudioActor, assigneeBranchId: number | null): void {
  // مدير النظام/المالك يعبر الفروع، فمهمةٌ بلا فرعٍ تبقى في متناوله ويعملها بنفسه —
  // مسارٌ قائمٌ ومقصود. الحظر يخصّ من لا يعبر.
  if (canCrossBranches(actor)) return;
  if (actor.branchId == null) {
    throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر إسناد مهامّ الاستوديو", why: "حسابك بلا فرعٍ مُسنَد، وكلّ مهمّة استوديو تُنشأ داخل فرعٍ محدَّد", doThis: "اطلب من مدير النظام ربط حسابك بفرعٍ من صفحة المستخدمين، ثمّ أعد الإسناد" }) });
  }
  if (assigneeBranchId == null) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر إسناد المهمّة إلى هذا الموظّف", why: "الموظّف بلا فرعٍ مُسنَد، ومهمّةٌ بلا فرعٍ لا يفتحها أحدٌ بعد إنشائها", doThis: "اختر مصوّراً آخر من فرعك الآن، واطلب من مدير النظام تعيين فرع هذا الموظّف من صفحة المستخدمين" }) });
  }
  if (Number(assigneeBranchId) !== Number(actor.branchId)) {
    throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر إسناد المهمّة إلى هذا الموظّف", why: "الموظّف يتبع فرعاً غير فرعك، وإسناد مهامّ الاستوديو لا يعبر الفروع", doThis: "اختر مصوّراً من فرعك، أو اطلب من مدير النظام تنفيذ الإسناد عبر الفروع" }) });
  }
}

function isAdminActor(actor: ProductStudioActor): boolean {
  return canCrossBranches(actor);
}

function cleanAdminOverrideReason(reason: string | null | undefined): string | null {
  const clean = reason?.trim() ?? "";
  return clean.length >= 5 ? clean : null;
}

function assertTaskAccess(actor: ProductStudioActor, task: { assignedTo: number | null; branchId: number | null }, managerOnly = false, auditorRead = false): void {
  if (canCrossBranches(actor)) return;
  if (actor.branchId == null || Number(task.branchId) !== Number(actor.branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر فتح مهمّة الاستوديو",
        why: "المهمّة تتبع فرعاً غير فرعك، ومهامّ الاستوديو لا تُقرأ عبر الفروع",
        doThis: "اعمل على مهامّ فرعك من تبويب «الطابور»، أو اطلب من مدير النظام نقل المهمّة إلى فرعك",
      }),
    });
  }
  if (isManager(actor)) return;
  if (auditorRead && actor.role === "auditor") return;
  if (managerOnly || Number(task.assignedTo) !== actor.userId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر فتح مهمّة الاستوديو",
        why: "المهمّة مُسنَدة إلى مصوّرٍ آخر، وكلٌّ يفتح ما أُسنِد إليه",
        doThis: "افتح مهامّك من تبويب «مهامّي»، واطلب من المدير إعادة إسناد هذه المهمّة إليك إن كانت من نصيبك",
      }),
    });
  }
}

function processingAuthorizationHash(authorization: string, mode: "PRO" | "AI"): string {
  return contentHash(Buffer.from(`${mode}:${authorization}`, "utf8"));
}

/**
 * Receipt لمعاينةٍ جديدة غير معتمدة، مخزّن مؤقتاً في خانة lease ببادئة لا تبدأ بها
 * SHA-256 السداسية. بذلك تبقى النتيجة المقبولة السابقة صالحة إن أُلغيَت المعاينة الجديدة.
 */
function pendingProcessingReceiptMarker(receipt: string, mode: "PRO" | "AI"): string {
  const prefix = mode === "AI" ? "I" : "P";
  return prefix + contentHash(Buffer.from(receipt, "utf8")).slice(0, 63);
}

function pendingProcessingReceiptMode(marker: string | null, receipt: string): "PRO" | "AI" | null {
  if (marker === pendingProcessingReceiptMarker(receipt, "AI")) return "AI";
  if (marker === pendingProcessingReceiptMarker(receipt, "PRO")) return "PRO";
  return null;
}

function isPendingProcessingReceipt(marker: string | null): boolean {
  return typeof marker === "string" && /^[IP][0-9a-f]{63}$/.test(marker);
}

function assertTaskWriteAccess(actor: ProductStudioActor, task: { assignedTo: number | null; branchId: number | null; barcodeVerifiedBy?: number | null }, adminOverrideReason?: string | null, requireBarcodeVerification = false): string | null {
  if (!canCrossBranches(actor) && (actor.branchId == null || Number(task.branchId) !== Number(actor.branchId))) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر الحفظ على مهمّة الاستوديو",
        why: "المهمّة تتبع فرعاً غير فرعك، والكتابة على مهامّ الاستوديو لا تعبر الفروع",
        doThis: "اعمل على مهامّ فرعك، أو اطلب من مدير النظام نقل المهمّة إلى فرعك",
      }),
    });
  }
  if (Number(task.assignedTo) === actor.userId) {
    // الباركود هو مفتاح دخول المنتج للمسار التشغيلي، لا مجرد إشارة UI. حتى المدير المكلّف
    // بالتصوير يجب أن يثبت المنتج نفسه قبل إرسال الصورة إلى مزوّد مدفوع أو اعتماد مرشّح.
    if (requireBarcodeVerification && Number(task.barcodeVerifiedBy) !== actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا يمكن بدء تصوير هذه المهمة بعد",
          why: "لم يُؤكّد الخادم مسح باركود المنتج لهذه المهمة",
          doThis: "امسح باركود المنتج من محطة التصوير ثم ابدأ الالتقاط",
        }),
      });
    }
    return null;
  }
  const reason = cleanAdminOverrideReason(adminOverrideReason);
  if (!isAdminActor(actor) || !reason) {
    throw new TRPCError({
      code: "FORBIDDEN",
      // الفرعان يخاطبان قارئَين مختلفَين: مدير النظام يملك المخرج بيده (يكتب السبب)،
      // ومن دونه لا يملكه أصلاً ⇒ مخرجه **إحالة** لا أمرٌ يعجز عنه.
      message: isAdminActor(actor)
        ? appErrorMessage({
            what: "تعذّر العمل على مهمّة مصوّرٍ آخر",
            why: "المهمّة مُسنَدة إلى مصوّرٍ غيرك، والعمل نيابةً عنه تصحيحٌ إداريٌّ يلزمه سببٌ مكتوب لا يقلّ عن 5 أحرف",
            doThis: "اكتب سبب التصحيح الإداريّ في حقل السبب ثمّ أعد الحفظ",
          })
        : appErrorMessage({
            what: "تعذّر الحفظ على هذه المهمّة",
            why: "المهمّة مُسنَدة إلى مصوّرٍ آخر، والعمل عليها محصورٌ بمالكها أو بمدير النظام بسببٍ موثَّق",
            doThis: "اعمل على مهامّك من تبويب «مهامّي»، واطلب من المدير إعادة إسناد هذه المهمّة إليك إن كانت من نصيبك",
          }),
    });
  }
  return reason;
}

function assertIndependentReviewer(actor: ProductStudioActor, task: { assignedTo: number | null; submittedBy: number | null }, adminOverrideReason?: string | null): string | null {
  const lastSubmitter = task.submittedBy ?? task.assignedTo;
  if (Number(task.assignedTo) !== actor.userId && Number(lastSubmitter) !== actor.userId) return null;
  const reason = cleanAdminOverrideReason(adminOverrideReason);
  if (!isAdminActor(actor) || !reason) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر إتمام مراجعة المهمّة",
        why: "أنت من نفّذ العمل أو أرسله للمراجعة، وفصلُ المهامّ يمنع مراجعة الشخص لعمل نفسه",
        doThis: "اطلب من مديرٍ آخر مراجعة المهمّة، أو من مدير النظام اعتمادها بسبب تصحيحٍ إداريٍّ مكتوب",
      }),
    });
  }
  return reason;
}

async function recordAdminOverride(tx: StudioTx, actor: ProductStudioActor, taskId: number, action: string, reason: string | null, assignedTo: number | null): Promise<void> {
  if (!reason) return;
  await writeStudioAuditTx(tx, 
    auditValues(actor, `productStudio.adminOverride.${action}`, taskId, {
      reason,
      assignedTo,
    }),
  );
}

async function lockTask(tx: Parameters<Parameters<typeof withTx>[0]>[0], taskId: number) {
  const task = (await tx.select().from(productImageJobs).where(eq(productImageJobs.id, taskId)).limit(1).for("update"))[0];
  if (!task)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر فتح مهمّة الاستوديو",
        why: "لا مهمّة بهذا الرقم — أُلغيت أو حُذفت بعد فتحك الشاشة",
        doThis: "حدّث قائمة المهامّ وأعد الاختيار منها",
      }),
    });
  return task;
}

function assertExpectedRevision(task: { revision: number }, expectedRevision?: number): void {
  if (expectedRevision !== undefined && task.revision !== expectedRevision) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر حفظ التغيير على المهمّة",
        why: "تغيّرت المهمّة بعد فتحك لها (إعادة إسنادٍ أو تغيير موعدٍ أو حفظٌ من جهازٍ آخر)، وحفظُك مبنيٌّ على نسخةٍ أقدم",
        doThis: "حدّث الشاشة لتقرأ النسخة الأحدث، ثمّ أعد إدخال تغييرك واحفظ",
      }),
    });
  }
}

function nextRevision(task: { revision: number }): number {
  return task.revision + 1;
}

async function prepareSourceSnapshot(productId: number, requested: number | null | undefined) {
  if (requested === null) return null; // إضافة صورة جديدة باختيارٍ صريح.
  const db = requireDb();
  const conditions = [eq(productImages.productId, productId), eq(productImages.reviewStatus, "APPROVED")];
  if (requested != null) conditions.push(eq(productImages.id, requested));
  else conditions.push(eq(productImages.isPrimary, true));
  const source = (
    await db
      .select({
        id: productImages.id,
        url: productImages.url,
        objectKey: productImages.objectKey,
        contentHash: productImages.contentHash,
        mime: productImages.mime,
      })
      .from(productImages)
      .where(and(...conditions))
      .orderBy(desc(productImages.id))
      .limit(1)
  )[0];
  if (!source) {
    if (requested != null)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إسناد المهمّة على صورة المصدر المطلوبة",
          why: "الصورة المطلوبة لا تخصّ هذا المنتج أو ليست معتمَدة، والعمل يبدأ من صورةٍ معتمَدةٍ للمنتج نفسه",
          doThis: "اختر صورةً معتمَدةً من معرض صور المنتج، أو أسنِد المهمّة بلا صورة مصدر",
        }),
      });
    return null;
  }

  if (source.objectKey && !isRawOriginalKey(source.objectKey) && source.contentHash && source.mime) {
    if (!/^[0-9a-f]{64}$/i.test(source.contentHash) || !["image/png", "image/jpeg", "image/webp"].includes(canonicalImageMime(source.mime))) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر إسناد المهمّة على صورة المصدر المطلوبة",
          why: "سجلّ الصورة يحمل بصمةً أو نوع ملفٍّ غير صالح، فلا يمكن التحقّق من سلامة بايتاتها",
          doThis: "اختر صورة مصدرٍ أخرى من معرض المنتج، وأبلغ الدعم الفنّي بالصورة المعطوبة",
        }),
      });
    }
    if (!(await getImageStore().head(source.objectKey)).exists) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر إسناد المهمّة على صورة المصدر المطلوبة",
          why: "ملفّ الصورة غير موجودٍ في مخزن الصور رغم بقاء سجلّها، فلا مصدرَ يُسلَّم للمصوّر",
          doThis: "اختر صورة مصدرٍ أخرى، أو أسنِد المهمّة بلا مصدر ليصوّر المنتج من جديد",
        }),
      });
    }
    await stageStudioObject(source.objectKey);
    return {
      sourceImageId: Number(source.id),
      originalObjectKey: source.objectKey,
      sourceContentHash: source.contentHash,
      originalMime: source.mime,
      expected: source,
    };
  }
  if (
    isRawOriginalKey(source.objectKey) &&
    !source.url?.startsWith("data:image/") &&
    source.contentHash &&
    /^[0-9a-f]{64}$/i.test(source.contentHash) &&
    source.mime &&
    ["image/png", "image/jpeg", "image/webp"].includes(canonicalImageMime(source.mime))
  ) {
    return {
      sourceImageId: Number(source.id),
      originalObjectKey: null,
      sourceContentHash: source.contentHash,
      originalMime: canonicalImageMime(source.mime),
      expected: source,
    };
  }
  const decoded = decodeStudioImage(source.url);
  return {
    sourceImageId: Number(source.id),
    originalObjectKey: null,
    sourceContentHash: decoded.hash,
    originalMime: decoded.mime,
    expected: source,
  };
}

/**
 * مفتاحُ اعتمادِ الاستوديو — دورةٌ مغلقةٌ للمصوّر: أُسنِد، رُفض/اعتُمد.
 * قبل هذا كان المصوّر يعرف الاعتماد بتحديث `HISTORY` يدوياً؛ الآن يصله إشعارٌ كأخوَيه.
 */
function studioApprovedEventKey(taskId: number, revision: number): string {
  return `product-studio:${taskId}:approved:r${revision}`;
}

async function notifyStudioAssignment(taskId: number, assigneeId: number, assigneeRole: string, revision: number): Promise<void> {
  if (!isRoutineStudioRecipient(assigneeRole)) return;
  try {
    await createAppNotification({
      userId: assigneeId,
      kind: "TASK_ASSIGNED",
      title: "مهمة جديدة في استوديو المنتجات",
      body: `أُسندت إليك مهمة الاستوديو رقم ${taskId}.`,
      route: `/catalog/image-studio?task=${taskId}`,
      eventKey: studioAssignedEventKey(taskId, assigneeId, revision),
      entityType: "productImageJob",
      entityId: taskId,
      requiresAction: true,
    });
  } catch (error) {
    logger.warn({ err: error, taskId, assigneeId }, "تعذّر إنشاء إشعار إسناد الاستوديو");
  }
}

async function notifyStudioRejection(taskId: number, assigneeId: number, revision: number, assigneeRole: string | null): Promise<void> {
  if (!isRoutineStudioRecipient(assigneeRole)) return;
  try {
    await createAppNotification({
      userId: assigneeId,
      kind: "TASK_ASSIGNED",
      title: "مهمة استوديو تحتاج تعديلاً",
      body: `أُعيدت مهمة الاستوديو رقم ${taskId} للتعديل.`,
      route: `/catalog/image-studio?task=${taskId}`,
      eventKey: studioRejectedEventKey(taskId, revision),
      entityType: "productImageJob",
      entityId: taskId,
      requiresAction: true,
    });
  } catch (error) {
    logger.warn({ err: error, taskId, assigneeId }, "تعذّر إنشاء إشعار رفض الاستوديو");
  }
}

async function notifyStudioApproval(taskId: number, assigneeId: number, revision: number, assigneeRole: string | null, productName: string | null): Promise<void> {
  if (!isRoutineStudioRecipient(assigneeRole)) return;
  try {
    await createAppNotification({
      userId: assigneeId,
      kind: "TASK_ASSIGNED",
      title: "اعتُمدت مهمّة استوديو المنتجات",
      body: productName ? `اعتُمدت الصورة والمحتوى: «${productName}».` : `اعتُمدت مهمّة الاستوديو رقم ${taskId}.`,
      route: `/catalog/image-studio?task=${taskId}`,
      eventKey: studioApprovedEventKey(taskId, revision),
      entityType: "productImageJob",
      entityId: taskId,
      requiresAction: false,
    });
  } catch (error) {
    logger.warn({ err: error, taskId, assigneeId }, "تعذّر إنشاء إشعار اعتماد الاستوديو");
  }
}

export async function assignStudioTask(
  actor: ProductStudioActor,
  input: {
    productId: number;
    assigneeId: number;
    sourceImageId?: number | null;
    priority?: StudioPriority;
    dueAt?: Date | null;
  },
) {
  assertStudioOperationBinding(actor, "productStudio.assign");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إسناد ومراجعة واعتماد مهام التصوير تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية لحسابك" }) });
  assertStoragePolicy();
  const snapshot = await prepareSourceSnapshot(input.productId, input.sourceImageId);
  const result = await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.assign");
    const product = (
      await tx
        .select({
          id: products.id,
          name: products.name,
          description: products.description,
        })
        .from(products)
        .where(and(eq(products.id, input.productId), eq(products.isActive, true), eq(products.isService, false)))
        .limit(1)
        .for("update")
    )[0];
    if (!product)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إسناد مهمّة تصوير لهذا المنتج",
          why: "المنتج غير موجودٍ أو معطَّل أو خدميّ، ولا يُصوَّر إلّا منتجٌ نشطٌ مخزنيّ",
          doThis: "فعّل المنتج من صفحة المنتجات إن كان معطَّلاً، أو اختر منتجاً نشطاً، ثمّ أعد الإسناد",
        }),
      });
    const assignee = (
      await tx
        .select({
          id: users.id,
          role: users.role,
          branchId: users.branchId,
          permissionsOverride: users.permissionsOverride,
        })
        .from(users)
        .where(and(eq(users.id, input.assigneeId), eq(users.isActive, true)))
        .limit(1)
        // قفل مشارك: القراءة هنا تحقّقُ صلاحيةٍ لا تعديل. قفل X على users يصطدم بأقفال FK
        // المشتركة لكل إدراجٍ بـcreatedBy لنفس المستخدم (إيصال/وردية/فاتورة)، وكان يعكس
        // ترتيب القفل بين assign (products→users) وbulkAssign (users→products) فيولّد deadlock.
        .for("share")
    )[0];
    if (!assignee) throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر إسناد المهمّة", why: "المصوّر المختار غير موجودٍ أو غير نشط — أُوقف حسابه بعد فتحك القائمة", doThis: "حدّث قائمة المصوّرين واختر حساباً نشطاً ثمّ أعد الإسناد" }) });
    assertAssignableBranch(actor, assignee.branchId);
    if (!(await canStudioPhotographTx(tx, Number(assignee.id)))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إسناد المهمّة",
          why: "الموظّف لا يملك صلاحية «استوديو المنتجات»، فلن تظهر له المهمّة بعد إسنادها",
          doThis: "اضغط «امنح الصلاحية» أمام اسمه في قائمة الموظّفين ثمّ أعد الإسناد",
        }),
      });
    }
    // تُستعمل في مسارَي الإسناد معاً: إنشاء مهمة جديدة، وتبنّي مهمة طابورٍ قائمة.
    // كان التحقّق حكراً على مسار الإنشاء، فكان تبنّي مهمة الطابور يمرّ بلا تحقّقٍ ثم يُهمل اللقطة.
    const assertSourceSnapshotCurrent = async (candidate = snapshot) => {
      if (!candidate) return;
      const current = (
        await tx
          .select({
            id: productImages.id,
            url: productImages.url,
            objectKey: productImages.objectKey,
            contentHash: productImages.contentHash,
            mime: productImages.mime,
            reviewStatus: productImages.reviewStatus,
          })
          .from(productImages)
          .where(and(eq(productImages.id, candidate.sourceImageId), eq(productImages.productId, input.productId)))
          .limit(1)
          .for("update")
      )[0];
      if (!current || current.reviewStatus !== "APPROVED" || current.url !== candidate.expected.url || current.objectKey !== candidate.expected.objectKey || current.contentHash !== candidate.expected.contentHash || current.mime !== candidate.expected.mime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إسناد المهمّة",
            why: "تغيّرت صورة المصدر المختارة أثناء الحفظ — نُشرت نسخةٌ أحدث أو سُحب اعتمادها",
            doThis: "حدّث الشاشة، ثمّ أعد اختيار صورة المصدر وأعد الإسناد",
          }),
        });
      }
    };
    const activeTask = (
      await tx
        .select({
          id: productImageJobs.id,
          branchId: productImageJobs.branchId,
          assignedTo: productImageJobs.assignedTo,
          priority: productImageJobs.priority,
          dueAt: productImageJobs.dueAt,
          revision: productImageJobs.revision,
          campaignId: productImageJobs.campaignId,
          sourceImageId: productImageJobs.sourceImageId,
        })
        .from(productImageJobs)
        // إسنادُ المدير الفرديّ **مستوى-الأمّ فقط** (`variantId IS NULL`): مهامّ البدائل
        // من مسح المصوّر لها دورتها ولا يُسنِدها المدير هنا (الجذر: مراجعة Codex P2 على PR #807).
        .where(and(eq(productImageJobs.productId, input.productId), isNotNull(productImageJobs.activeSlot), isNull(productImageJobs.variantId)))
        .limit(1)
        .for("update")
    )[0];
    if (activeTask) {
      // مهمة الحملة التي أُنشئت لإضافة صورة جديدة لا تتحول صامتاً إلى «استبدال
      // الصورة الرئيسية» لمجرد أن المدير لم يمرر sourceImageId في طلب الإسناد.
      const assignedSnapshot = activeTask.campaignId != null && activeTask.sourceImageId == null && input.sourceImageId === undefined
        ? null
        : snapshot;
      if (activeTask.assignedTo != null) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إسناد مهمّة تصوير لهذا المنتج",
            why: "للمنتج مهمّةٌ نشطةٌ بيد مصوّرٍ الآن، ولا تُفتح للمنتج مهمّتان معاً",
            doThis: "افتح المهمّة القائمة من لوحة المهامّ وانقلها بزرّ إعادة الإسناد، أو انتظر إغلاقها",
          }),
        });
      }
      if (Number(activeTask.branchId) !== Number(assignee.branchId)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إسناد المهمّة إلى هذا المصوّر",
            why: "مهمّة المنتج القائمة في الطابور تتبع فرعاً غير فرع المصوّر، والمهمّة لا تعبر الفروع",
            doThis: "اختر مصوّراً من فرع المهمّة، أو اطلب من مدير النظام نقلها بين الفروع",
          }),
        });
      }
      await assertSourceSnapshotCurrent(assignedSnapshot);
      await tx
        .update(productImageJobs)
        .set({
          assignedTo: input.assigneeId,
          assignedBy: actor.userId,
          assignedAt: new Date(),
          barcodeVerifiedBy: null,
          barcodeVerifiedAt: null,
          priority: input.priority ?? activeTask.priority,
          dueAt: input.dueAt === undefined ? activeTask.dueAt : input.dueAt,
          // لقطة المصدر التي اختارها المدير تُحفَظ هنا أيضاً؛ إغفالها كان يُفقدها صامتاً
          // فيصطدم المنفّذ لاحقاً بـ«الصورة الأصلية مطلوبة لأول إرسال».
          ...(assignedSnapshot
            ? {
                sourceImageId: assignedSnapshot.sourceImageId,
                originalObjectKey: assignedSnapshot.originalObjectKey,
                sourceContentHash: assignedSnapshot.sourceContentHash,
                originalMime: assignedSnapshot.originalMime,
              }
            : {}),
          sourceProductHash: productContentHash(product),
          revision: sql`${productImageJobs.revision} + 1`,
        })
        .where(eq(productImageJobs.id, activeTask.id));
      if (assignedSnapshot?.originalObjectKey) {
        await tx.update(productImageObjectStaging).set({ state: "REFERENCED", referencedAt: new Date() }).where(eq(productImageObjectStaging.objectKey, assignedSnapshot.originalObjectKey));
      }
      await writeStudioAuditTx(tx, 
        auditValues(actor, "productStudio.assignBacklog", Number(activeTask.id), {
          productId: input.productId,
          assigneeId: input.assigneeId,
          sourceImageId: assignedSnapshot?.sourceImageId ?? null,
          priority: input.priority ?? activeTask.priority,
          dueAt: input.dueAt === undefined ? (activeTask.dueAt?.toISOString() ?? null) : (input.dueAt?.toISOString() ?? null),
        }),
      );
      return {
        taskId: Number(activeTask.id),
        revision: Number(activeTask.revision) + 1,
        assigneeRole: assignee.role,
      };
    }
    await assertSourceSnapshotCurrent();
    try {
      const [created] = await tx
        .insert(productImageJobs)
        .values({
          productId: input.productId,
          branchId: assignee.branchId,
          sourceImageId: snapshot?.sourceImageId ?? null,
          originalObjectKey: snapshot?.originalObjectKey ?? null,
          sourceContentHash: snapshot?.sourceContentHash ?? null,
          originalMime: snapshot?.originalMime ?? null,
          sourceProductHash: productContentHash(product),
          mode: "FLATTEN",
          status: "ASSIGNED",
          priority: input.priority ?? "NORMAL",
          dueAt: input.dueAt ?? null,
          revision: 1,
          assignedTo: input.assigneeId,
          assignedBy: actor.userId,
          assignedAt: new Date(),
          createdBy: actor.userId,
          activeSlot: 1,
          templateVersion: 1,
        })
        .$returningId();
      const taskId = Number(created.id);
      await writeStudioAuditTx(tx, 
        auditValues(actor, "productStudio.assign", taskId, {
          productId: input.productId,
          assigneeId: input.assigneeId,
          sourceImageId: snapshot?.sourceImageId ?? null,
          priority: input.priority ?? "NORMAL",
          dueAt: input.dueAt?.toISOString() ?? null,
        }),
      );
      if (snapshot?.originalObjectKey) {
        await tx.update(productImageObjectStaging).set({ state: "REFERENCED", referencedAt: new Date() }).where(eq(productImageObjectStaging.objectKey, snapshot.originalObjectKey));
      }
      return { taskId, revision: 1, assigneeRole: assignee.role };
    } catch (error) {
      if ((error as { code?: string }).code === "ER_DUP_ENTRY") {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إنشاء مهمّة التصوير",
            why: "أُنشئت للمنتج مهمّةٌ نشطةٌ في اللحظة نفسها من شاشةٍ أخرى، والمنتج لا يحمل مهمّتين معاً",
            doThis: "حدّث لوحة المهامّ لترى المهمّة القائمة، وأعد إسنادها من هناك إن لزم",
          }),
        });
      }
      throw error;
    }
  });
  await notifyStudioAssignment(result.taskId, input.assigneeId, result.assigneeRole, result.revision);
  return { taskId: result.taskId, revision: result.revision };
}

export async function bulkAssignStudioTasks(
  actor: ProductStudioActor,
  input: {
    productIds: number[];
    assigneeId: number;
    priority?: StudioPriority;
    dueAt?: Date | null;
  },
) {
  assertStudioOperationBinding(actor, "productStudio.bulkAssign");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إسناد ومراجعة واعتماد مهام التصوير تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية لحسابك" }) });
  const productIds = Array.from(new Set(input.productIds.map(Number)));
  if (productIds.length === 0 || productIds.length > 100 || productIds.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر الإسناد الجماعيّ",
        why: "عدد المنتجات المختارة خارج المسموح — الدفعة الواحدة من 1 إلى 100 منتج",
        doThis: "أنقص التحديد إلى 100 منتجٍ أو أقلّ ونفّذ الإسناد على دفعات",
      }),
    });
  }
  if (productIds.length !== input.productIds.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر الإسناد الجماعيّ",
        why: "قائمة المنتجات المرسَلة تحمل منتجاً مكرّراً، والإسناد يُحسب مرّةً واحدةً لكلّ منتج",
        doThis: "حدّث الشاشة وأعد التحديد ثمّ أعد الإسناد الجماعيّ",
      }),
    });
  }
  assertStoragePolicy();
  const result = await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.bulkAssign");
    const assignee = (
      await tx
        .select({
          id: users.id,
          role: users.role,
          branchId: users.branchId,
          permissionsOverride: users.permissionsOverride,
        })
        .from(users)
        .where(and(eq(users.id, input.assigneeId), eq(users.isActive, true)))
        .limit(1)
        // قفل مشارك: القراءة هنا تحقّقُ صلاحيةٍ لا تعديل. قفل X على users يصطدم بأقفال FK
        // المشتركة لكل إدراجٍ بـcreatedBy لنفس المستخدم (إيصال/وردية/فاتورة)، وكان يعكس
        // ترتيب القفل بين assign (products→users) وbulkAssign (users→products) فيولّد deadlock.
        .for("share")
    )[0];
    if (!assignee) throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر الإسناد الجماعيّ", why: "المصوّر المختار غير موجودٍ أو غير نشط — أُوقف حسابه بعد فتحك القائمة", doThis: "حدّث قائمة المصوّرين واختر حساباً نشطاً ثمّ أعد الإسناد الجماعيّ" }) });
    assertAssignableBranch(actor, assignee.branchId);
    if (!(await canStudioPhotographTx(tx, Number(assignee.id)))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر الإسناد الجماعيّ",
          why: "الموظّف لا يملك صلاحية «استوديو المنتجات»، فلن تظهر له المهامّ بعد إسنادها",
          doThis: "اضغط «امنح الصلاحية» أمام اسمه في قائمة الموظّفين ثمّ أعد الإسناد الجماعيّ",
        }),
      });
    }
    const selectedProducts = await tx
      .select({
        id: products.id,
        name: products.name,
        description: products.description,
      })
      .from(products)
      .where(and(inArray(products.id, productIds), eq(products.isActive, true), eq(products.isService, false)))
      .for("update");
    if (selectedProducts.length !== productIds.length) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر الإسناد الجماعيّ",
          why: "أحد المنتجات المحدَّدة غير موجودٍ أو معطَّل أو خدميّ، ولا يُصوَّر إلّا المنتج النشط المخزنيّ",
          doThis: "أزِل المنتجات المعطَّلة والخدميّة من التحديد ثمّ أعد الإسناد الجماعيّ",
        }),
      });
    }
    // الإسنادُ الجماعيّ **مستوى-الأمّ فقط**: يعمل على المهام بـ`variantId=NULL` — لا
    // يلمس المهام الخاصّة ببديل (تلك تأتي من مسح المصوّر ولها دورتها). بعد هجرة 0268
    // صار كل (منتج، متغيّر) مستقلاً بمهمّته، فقراءةُ كل النشطات ودمجُها في
    // Map<productId, jobId> تُخفي المهام الخاصّة بالبدائل صامتاً — لذا نُصفّي هنا
    // على variantId=NULL (الجذر: مراجعة Codex P2 على PR #807).
    const active = await tx
      .select({
        id: productImageJobs.id,
        productId: productImageJobs.productId,
        branchId: productImageJobs.branchId,
        assignedTo: productImageJobs.assignedTo,
        variantId: productImageJobs.variantId,
      })
      .from(productImageJobs)
      .where(
        and(
          inArray(productImageJobs.productId, productIds),
          isNotNull(productImageJobs.activeSlot),
          isNull(productImageJobs.variantId),
        ),
      )
      .for("update");
    if (
      active.some(
        (task) =>
          task.assignedTo != null ||
          Number(task.branchId) !== Number(assignee.branchId),
      )
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر الإسناد الجماعيّ",
          why: "أحد المنتجات المحدَّدة له مهمّةٌ نشطةٌ بيد مصوّر، أو مهمّةٌ في طابور فرعٍ آخر",
          doThis: "أزِل المنتجات التي لها مهمّةٌ قائمة من التحديد — أو انقلها بإعادة الإسناد — ثمّ أعد الإسناد الجماعيّ",
        }),
      });
    }
    const productById = new Map(selectedProducts.map((product) => [Number(product.id), product]));
    const unassignedProducts = new Set(active.map((task) => Number(task.productId)));
    const newProductIds = productIds.filter(
      (productId) => !unassignedProducts.has(productId),
    );
    try {
      if (newProductIds.length > 0) {
        await tx.insert(productImageJobs).values(
          newProductIds.map((productId) => ({
            productId,
            branchId: assignee.branchId,
            sourceProductHash: productContentHash(productById.get(productId)!),
            mode: "FLATTEN" as const,
            status: "ASSIGNED" as const,
            priority: input.priority ?? "NORMAL",
            dueAt: input.dueAt ?? null,
            revision: 1,
            assignedTo: input.assigneeId,
            assignedBy: actor.userId,
            assignedAt: new Date(),
            createdBy: actor.userId,
            activeSlot: 1,
            templateVersion: 1,
          })),
        );
      }
      const unassignedIds = active.map((task) => Number(task.id));
      if (unassignedIds.length > 0) {
        // إعادةُ الإسناد لطابورٍ قائم: `sourceProductHash` يُحدَّث ليطابق محتوى المنتج
        // اللحظة، وإلّا رُفض الاعتماد لاحقاً بـ«عُدّل محتوى المنتج بعد بدء المهمة» بينما
        // المصوّر عمل على المحتوى الراهن منذ لحظة الإسناد. مُسنَدٌ بمعنيَين: بيدٍ جديدة
        // ومقابل محتوى راهن. الجذر أمسكه تدقيق ٢٤/٨ (بنك الوكلاء الخامس).
        for (const queuedTask of active) {
          const jobId = Number(queuedTask.id);
          const product = productById.get(Number(queuedTask.productId));
          if (!product) continue;
          await tx
            .update(productImageJobs)
            .set({
              assignedTo: input.assigneeId,
              assignedBy: actor.userId,
              assignedAt: new Date(),
              barcodeVerifiedBy: null,
              barcodeVerifiedAt: null,
              sourceProductHash: productContentHash(product),
              // أولوية المهمة القائمة تُصان ما لم يُصرّح المدير بغيرها؛ الحشو بـNORMAL
              // كان يخفض حزمة مهامٍ URGENT صامتاً لمجرّد أنّ الإسناد الجماعي لم يمرّر أولوية.
              ...(input.priority === undefined ? {} : { priority: input.priority }),
              ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
              revision: sql`${productImageJobs.revision} + 1`,
            })
            .where(eq(productImageJobs.id, jobId));
        }
      }
    } catch (error) {
      if ((error as { code?: string }).code === "ER_DUP_ENTRY") {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إتمام الإسناد الجماعيّ",
            why: "أُنشئت مهامٌّ لبعض هذه المنتجات من شاشةٍ أخرى أثناء تنفيذ الدفعة",
            doThis: "حدّث لوحة المهامّ وأعد التحديد، ثمّ أعد الإسناد الجماعيّ",
          }),
        });
      }
      throw error;
    }
    await writeStudioAuditTx(tx, {
      ...auditValues(actor, "productStudio.bulkAssign", 0, {
        productIds,
        assigneeId: input.assigneeId,
        priority: input.priority ?? "NORMAL",
        dueAt: input.dueAt?.toISOString() ?? null,
      }),
      entityId: "bulk",
    });
    const assignedRows = await tx
      .select({ id: productImageJobs.id, revision: productImageJobs.revision })
      .from(productImageJobs)
      .where(and(inArray(productImageJobs.productId, productIds), eq(productImageJobs.assignedTo, input.assigneeId), isNotNull(productImageJobs.activeSlot), isNull(productImageJobs.variantId)));
    return {
      createdCount: assignedRows.length,
      taskIds: assignedRows.map((row) => ({ id: Number(row.id), revision: Number(row.revision) })),
      assigneeRole: assignee.role,
    };
  });
  await Promise.all(result.taskIds.map((task) => notifyStudioAssignment(task.id, input.assigneeId, result.assigneeRole, task.revision)));
  return { createdCount: result.createdCount };
}

/**
 * إعادةُ إسناد مهمّة استوديو قائمة إلى مصوّرٍ آخر (أو إلى الطابور المفتوح).
 *
 * قبل هذه الدالة: مهمّةٌ عالقةٌ بيد مصوّرٍ غادر/انشغل تظلّ بيده أبداً — لا مسارَ للمدير
 * لتحريرها إلّا إلغاؤها ثم إعادة توليدها، وهو مسارٌ يفقد سبب الرفض والمرشّح المرفوض
 * والتدقيق. `newAssigneeId=null` يُعيد المهمة إلى **الطابور المفتوح** (blind pool)
 * فيسحبها أوّلُ مصوّرٍ يمسح باركود منتجها. القيد الفريد `(productId, activeSlot)` يمنع
 * تكرار المهمة، فإعادة الإسناد آمنةٌ ذرّياً.
 *
 * ما يُحدَّث: `assignedTo/By/At`، ويُحدَّث `sourceProductHash` (نفس منطق إصلاح
 * `bulkAssignStudioTasks`) لأنّ المصوّر الجديد سيعمل على المحتوى الراهن، ورُفع المراجعة
 * (`revision`) لكسر أيّ محرّرٍ مفتوحٍ على النسخة القديمة.
 */
export async function reassignStudioTask(
  actor: ProductStudioActor,
  input: {
    taskId: number;
    newAssigneeId: number | null;
    expectedRevision: number;
    reason?: string;
  },
) {
  assertStudioOperationBinding(actor, "productStudio.reassign");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إسناد ومراجعة واعتماد مهام التصوير تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية لحسابك" }) });
  const cleanReason = input.reason?.trim() ?? null;
  const result = await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.reassign");
    const task = await lockTask(tx, input.taskId);
    assertExpectedRevision(task, input.expectedRevision);
    assertTaskAccess(actor, task, true);
    if (!["ASSIGNED", "IN_PROGRESS", "REJECTED"].includes(task.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر إعادة إسناد المهمّة",
          why: "المهمّة بانتظار المراجعة أو مغلقة، وإعادة الإسناد تخصّ المهامّ الجارية (مُسنَدة أو قيد العمل أو مرفوضة)",
          doThis: "اعتمد المهمّة أو ارفضها أوّلاً من شاشة المراجعة، ثمّ أعد إسنادها بعد الرفض",
        }),
      });
    }
    // الطابور المفتوح متاحٌ فقط لمهامّ الحملات: `claimStudioProductByBarcode` يرفض سحب
    // مهمّةٍ بلا `campaignId` («تُسنَد من المدير ولا تُسحَب بالمسح»). إرسالُها للطابور
    // إذن يُعلّقها بلا يدٍ ولا مسارِ استرداد — يلزم اختيارُ مصوّرٍ صراحةً.
    if (input.newAssigneeId == null && task.campaignId == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إعادة المهمّة إلى الطابور المفتوح",
          why: "المهمّة غير مرتبطةٍ بحملة، ومهامّ الطابور المفتوح تُسحَب بمسح الباركود داخل حملةٍ فقط — فتبقى بلا يدٍ تلتقطها",
          doThis: "اختر مصوّراً بعينه في حقل المصوّر الجديد ثمّ أعد الإسناد",
        }),
      });
    }
    let newAssigneeRole: string | null = null;
    if (input.newAssigneeId != null) {
      const [assignee] = await tx
        .select({ id: users.id, role: users.role, branchId: users.branchId, permissionsOverride: users.permissionsOverride })
        .from(users)
        .where(and(eq(users.id, input.newAssigneeId), eq(users.isActive, true)))
        .limit(1)
        .for("share");
      if (!assignee) throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر إعادة إسناد المهمّة", why: "المصوّر المختار غير موجودٍ أو غير نشط — أُوقف حسابه بعد فتحك القائمة", doThis: "حدّث قائمة المصوّرين واختر حساباً نشطاً ثمّ أعد الإسناد" }) });
      assertAssignableBranch(actor, assignee.branchId);
      if (Number(assignee.branchId) !== Number(task.branchId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر إعادة إسناد المهمّة", why: "المصوّر المختار يتبع فرعاً غير فرع المهمّة، والمهمّة لا تعبر الفروع", doThis: "اختر مصوّراً من فرع المهمّة نفسه ثمّ أعد الإسناد" }) });
      }
      if (!(await canStudioPhotographTx(tx, Number(assignee.id)))) {
        throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر إعادة إسناد المهمّة", why: "المصوّر المختار لا يملك صلاحية «استوديو المنتجات»، فلن تظهر له المهمّة بعد نقلها", doThis: "اضغط «امنح الصلاحية» أمام اسمه في قائمة الموظّفين ثمّ أعد الإسناد" }) });
      }
      newAssigneeRole = assignee.role;
    }
    // بصمةُ المحتوى تُحدَّث كي لا يُرفَض اعتماد المرشّح لاحقاً بـ«عُدّل محتوى المنتج».
    const product = task.productId
      ? (await tx.select({ id: products.id, name: products.name, description: products.description }).from(products).where(eq(products.id, task.productId)).limit(1))[0]
      : null;
    await tx
      .update(productImageJobs)
      .set({
        assignedTo: input.newAssigneeId,
        assignedBy: actor.userId,
        assignedAt: new Date(),
        barcodeVerifiedBy: null,
        barcodeVerifiedAt: null,
        sourceProductHash: product ? productContentHash(product) : null,
        revision: sql`${productImageJobs.revision} + 1`,
      })
      .where(eq(productImageJobs.id, input.taskId));
    await writeStudioAuditTx(tx, 
      auditValues(actor, "productStudio.reassign", input.taskId, {
        oldAssigneeId: task.assignedTo,
        newAssigneeId: input.newAssigneeId,
        reason: cleanReason,
      }),
    );
    return {
      response: { taskId: input.taskId, newAssigneeId: input.newAssigneeId, revision: nextRevision(task) },
      newAssigneeRole,
      revision: nextRevision(task),
    };
  });
  // إشعارُ المسنَد إليه إن كان لدينا واحدٌ (لا إشعارَ لمن يعود إلى الطابور المفتوح).
  if (input.newAssigneeId != null && result.newAssigneeRole) {
    await notifyStudioAssignment(input.taskId, input.newAssigneeId, result.newAssigneeRole, result.revision);
  }
  return result.response;
}

/**
 * إسنادٌ جماعيّ لمهامٍ **قائمة** — بلا إنشاء صفوف. يستقبل معرّفات المهمات لا المنتجات،
 * فيوفّق المصوّر الجديد على كلٍّ منها في نداءٍ واحد. مصمَّم لإعادة توزيع أعباء طابور
 * حملةٍ بعد غياب أحد المصوّرين. سقفٌ ١٠٠ مهمّة لكل نداء كسقف `bulkAssign`.
 */
export async function bulkReassignStudioTasks(
  actor: ProductStudioActor,
  input: { taskIds: number[]; newAssigneeId: number | null; reason?: string },
) {
  assertStudioOperationBinding(actor, "productStudio.bulkReassign");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إسناد ومراجعة واعتماد مهام التصوير تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية لحسابك" }) });
  const taskIds = Array.from(new Set(input.taskIds.map(Number)));
  if (taskIds.length === 0 || taskIds.length > 100) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر إعادة الإسناد الجماعيّة", why: "عدد المهامّ المحدَّدة خارج المسموح — الدفعة الواحدة من 1 إلى 100 مهمّة", doThis: "أنقص التحديد إلى 100 مهمّةٍ أو أقلّ ونفّذ إعادة الإسناد على دفعات" }) });
  }
  const cleanReason = input.reason?.trim() ?? null;
  const result = await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.bulkReassign");
    let newAssignee: { id: number; role: string; branchId: number | null } | null = null;
    if (input.newAssigneeId != null) {
      const [assignee] = await tx
        .select({ id: users.id, role: users.role, branchId: users.branchId, permissionsOverride: users.permissionsOverride })
        .from(users)
        .where(and(eq(users.id, input.newAssigneeId), eq(users.isActive, true)))
        .limit(1)
        .for("share");
      if (!assignee) throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر إعادة الإسناد الجماعيّة", why: "المصوّر المختار غير موجودٍ أو غير نشط — أُوقف حسابه بعد فتحك القائمة", doThis: "حدّث قائمة المصوّرين واختر حساباً نشطاً ثمّ أعد التنفيذ" }) });
      assertAssignableBranch(actor, assignee.branchId);
      if (!(await canStudioPhotographTx(tx, Number(assignee.id)))) {
        throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر إعادة الإسناد الجماعيّة", why: "المصوّر المختار لا يملك صلاحية «استوديو المنتجات»، فلن تظهر له المهامّ بعد نقلها", doThis: "اضغط «امنح الصلاحية» أمام اسمه في قائمة الموظّفين ثمّ أعد التنفيذ" }) });
      }
      newAssignee = { id: Number(assignee.id), role: assignee.role, branchId: assignee.branchId == null ? null : Number(assignee.branchId) };
    }
    const tasks = await tx
      .select({ id: productImageJobs.id, productId: productImageJobs.productId, branchId: productImageJobs.branchId, status: productImageJobs.status, assignedTo: productImageJobs.assignedTo, revision: productImageJobs.revision })
      .from(productImageJobs)
      .where(inArray(productImageJobs.id, taskIds))
      .for("update");
    if (tasks.length !== taskIds.length) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر إعادة الإسناد الجماعيّة", why: "بعض المهامّ المحدَّدة لم تعد موجودة — حُذفت أو تغيّرت بعد فتحك الشاشة", doThis: "حدّث لوحة المهامّ وأعد التحديد ثمّ نفّذ إعادة الإسناد" }) });
    for (const t of tasks) {
      if (!canCrossBranches(actor) && Number(t.branchId) !== Number(actor.branchId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر إعادة الإسناد الجماعيّة", why: "بعض المهامّ المحدَّدة تتبع فرعاً غير فرعك، ومهامّ الاستوديو لا تعبر الفروع", doThis: "اقصر التحديد على مهامّ فرعك ثمّ أعد التنفيذ" }) });
      }
      if (!["ASSIGNED", "IN_PROGRESS", "REJECTED"].includes(t.status)) {
        throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر إعادة الإسناد الجماعيّة", why: "بعض المهامّ المحدَّدة بانتظار المراجعة أو مغلقة، وإعادة الإسناد للمهامّ الجارية وحدها", doThis: "أزِل المهامّ المنتظِرة للمراجعة والمغلقة من التحديد ثمّ أعد التنفيذ" }) });
      }
      if (newAssignee && Number(t.branchId) !== newAssignee.branchId) {
        throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر إعادة الإسناد الجماعيّة", why: "المصوّر المختار يتبع فرعاً غير فرع بعض المهامّ المحدَّدة", doThis: "اختر مصوّراً من فرع المهامّ نفسه، أو اقصر التحديد على مهامّ فرعه" }) });
      }
    }
    const productIds = tasks.map((t) => Number(t.productId)).filter((id) => Number.isSafeInteger(id));
    const productRows = productIds.length === 0
      ? []
      : await tx.select({ id: products.id, name: products.name, description: products.description }).from(products).where(inArray(products.id, productIds));
    const productById = new Map(productRows.map((p) => [Number(p.id), p]));
    const updated: Array<{ id: number; revision: number }> = [];
    for (const t of tasks) {
      const product = t.productId ? productById.get(Number(t.productId)) : null;
      await tx
        .update(productImageJobs)
        .set({
          assignedTo: input.newAssigneeId,
          assignedBy: actor.userId,
          assignedAt: new Date(),
          barcodeVerifiedBy: null,
          barcodeVerifiedAt: null,
          sourceProductHash: product ? productContentHash(product) : null,
          revision: sql`${productImageJobs.revision} + 1`,
        })
        .where(eq(productImageJobs.id, Number(t.id)));
      updated.push({ id: Number(t.id), revision: Number(t.revision) + 1 });
    }
    await writeStudioAuditTx(tx, {
      ...auditValues(actor, "productStudio.bulkReassign", 0, {
        taskIds,
        newAssigneeId: input.newAssigneeId,
        reason: cleanReason,
      }),
      entityId: "bulk",
    });
    return { updated, newAssigneeRole: newAssignee?.role ?? null };
  });
  if (input.newAssigneeId != null && result.newAssigneeRole) {
    await Promise.all(result.updated.map((row) => notifyStudioAssignment(row.id, input.newAssigneeId!, result.newAssigneeRole!, row.revision)));
  }
  return { reassignedCount: result.updated.length };
}

/**
 * ضبطُ الأولويّة على دفعةٍ من المهام — بدون هذا المسار كان المدير يفتح كلاً منها منفرداً.
 * لا يمسّ الحالة ولا المسنَد إليه، فقط الأولوية (والموعد اختيارياً).
 */
export async function bulkSetStudioPriority(
  actor: ProductStudioActor,
  input: { taskIds: number[]; priority: StudioPriority; dueAt?: Date | null },
) {
  assertStudioOperationBinding(actor, "productStudio.bulkSetPriority");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إسناد ومراجعة واعتماد مهام التصوير تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية لحسابك" }) });
  const taskIds = Array.from(new Set(input.taskIds.map(Number)));
  if (taskIds.length === 0 || taskIds.length > 100) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر ضبط الأولويّة على الدفعة", why: "عدد المهامّ المحدَّدة خارج المسموح — الدفعة الواحدة من 1 إلى 100 مهمّة", doThis: "أنقص التحديد إلى 100 مهمّةٍ أو أقلّ واضبط الأولويّة على دفعات" }) });
  }
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.bulkSetPriority");
    const tasks = await tx
      .select({ id: productImageJobs.id, branchId: productImageJobs.branchId, status: productImageJobs.status })
      .from(productImageJobs)
      .where(inArray(productImageJobs.id, taskIds))
      .for("update");
    if (tasks.length !== taskIds.length) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر ضبط الأولويّة على الدفعة", why: "بعض المهامّ المحدَّدة لم تعد موجودة — حُذفت بعد فتحك الشاشة", doThis: "حدّث لوحة المهامّ وأعد التحديد ثمّ اضبط الأولويّة" }) });
    for (const t of tasks) {
      if (!canCrossBranches(actor) && Number(t.branchId) !== Number(actor.branchId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر ضبط الأولويّة على الدفعة", why: "بعض المهامّ المحدَّدة تتبع فرعاً غير فرعك، ومهامّ الاستوديو لا تعبر الفروع", doThis: "اقصر التحديد على مهامّ فرعك ثمّ أعد الضبط" }) });
      }
      if (!["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"].includes(t.status)) {
        throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر ضبط الأولويّة على الدفعة", why: "بعض المهامّ المحدَّدة مغلقة (معتمَدة أو ملغاة أو فاشلة)، والأولويّة تخصّ العمل الجاري", doThis: "أزِل المهامّ المغلقة من التحديد ثمّ أعد الضبط" }) });
      }
    }
    await tx
      .update(productImageJobs)
      .set({
        priority: input.priority,
        ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
        revision: sql`${productImageJobs.revision} + 1`,
      })
      .where(inArray(productImageJobs.id, taskIds));
    await writeStudioAuditTx(tx, {
      ...auditValues(actor, "productStudio.bulkSetPriority", 0, {
        taskIds,
        priority: input.priority,
        dueAt: input.dueAt?.toISOString() ?? null,
      }),
      entityId: "bulk",
    });
    return { updatedCount: tasks.length };
  });
}

export async function updateStudioTaskSchedule(
  actor: ProductStudioActor,
  input: {
    taskId: number;
    expectedRevision: number;
    priority: StudioPriority;
    dueAt?: Date | null;
  },
) {
  assertStudioOperationBinding(actor, "productStudio.updateSchedule");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إسناد ومراجعة واعتماد مهام التصوير تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية لحسابك" }) });
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.updateSchedule");
    const task = await lockTask(tx, input.taskId);
    assertTaskAccess(actor, task, true);
    assertExpectedRevision(task, input.expectedRevision);
    if (!["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"].includes(task.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تعديل موعد المهمّة وأولويّتها",
          why: "المهمّة مغلقة (معتمَدة أو ملغاة أو فاشلة)، والموعد يخصّ العمل الجاري",
          doThis: "عدّل موعد مهمّةٍ جارية، أو أنشئ مهمّةً جديدةً لهذا المنتج",
        }),
      });
    }
    await tx
      .update(productImageJobs)
      .set({
        priority: input.priority,
        dueAt: input.dueAt ?? null,
        revision: sql`${productImageJobs.revision} + 1`,
      })
      .where(eq(productImageJobs.id, input.taskId));
    await writeStudioAuditTx(tx, 
      auditValues(actor, "productStudio.updateSchedule", input.taskId, {
        priority: input.priority,
        dueAt: input.dueAt?.toISOString() ?? null,
      }),
    );
    return { ok: true as const, revision: nextRevision(task) };
  });
}

export async function saveStudioDraft(
  actor: ProductStudioActor,
  input: {
    taskId: number;
    proposedName?: string | null;
    proposedDescription?: string | null;
    proposedMarketingCopy?: string | null;
    adminOverrideReason?: string | null;
    expectedRevision?: number;
    requireBarcodeVerification?: boolean;
  },
) {
  assertStudioOperationBinding(actor, "productStudio.saveDraft");
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.saveDraft");
    const task = await lockTask(tx, input.taskId);
    assertExpectedRevision(task, input.expectedRevision);
    const overrideReason = assertTaskWriteAccess(actor, task, input.adminOverrideReason, input.requireBarcodeVerification);
    const photographerCaptureOnly = input.requireBarcodeVerification === true && !isManager(actor);
    const photographerContentAttempt = photographerCaptureOnly && (input.proposedName !== undefined || input.proposedDescription !== undefined || input.proposedMarketingCopy !== undefined);
    if (photographerContentAttempt) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "لا يحرّر المصوّر محتوى المنتج", why: "مسؤولية مهمة التصوير هي الصورة الأصلية ومعالجتها فقط، لحماية اسم المنتج ووصفه من التعديل غير المقصود", doThis: "أرسل الصورة للمراجعة؛ يتولى مدير الكتالوج الاسم والوصف والنص التسويقي" }) });
    const managerPreparedContent = isManager(actor) && (input.proposedName !== undefined || input.proposedDescription !== undefined || input.proposedMarketingCopy !== undefined);
    if (!["ASSIGNED", "IN_PROGRESS", "REJECTED"].includes(task.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر حفظ مسودّة المهمّة",
          why: "المهمّة بانتظار مراجعة المدير أو مغلقة، ولا تُحرَّر بعد إرسالها",
          doThis: "انتظر قرار المدير — فإن رُفضت عادت إليك قابلةً للتحرير — واطلب منه إعادتها إليك إن أردتَ تعديلها الآن",
        }),
      });
    }
    if (task.uploadLeaseToken && task.uploadLeaseExpiresAt && task.uploadLeaseExpiresAt > new Date()) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر حفظ مسودّة المهمّة",
          why: "رفعُ صورةٍ لهذه المهمّة جارٍ الآن، وحفظُ مسودّةٍ أثناءه يُبطل الرفع الجاري",
          doThis: "انتظر انتهاء الرفع (دقيقتان على الأكثر) ثمّ أعد الحفظ",
        }),
      });
    }
    if (task.processingLeaseTokenHash && !isPendingProcessingReceipt(task.processingLeaseTokenHash) && task.processingLeaseExpiresAt && task.processingLeaseExpiresAt > new Date()) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر حفظ مسودّة المهمّة",
          why: "معالجة الصورة عبر المزوّد جارية الآن، وحفظُ مسودّةٍ أثناءها يُبطل نتيجتها",
          doThis: "انتظر انتهاء المعالجة (دقيقتان على الأكثر) ثمّ أعد الحفظ",
        }),
      });
    }
    await tx
      .update(productImageJobs)
      .set({
        proposedName: photographerCaptureOnly ? task.proposedName : input.proposedName?.trim() || null,
        proposedDescription: photographerCaptureOnly ? task.proposedDescription : input.proposedDescription?.trim() || null,
        proposedMarketingCopy: photographerCaptureOnly ? task.proposedMarketingCopy : input.proposedMarketingCopy?.trim() || null,
        contentPreparedBy: managerPreparedContent ? actor.userId : task.contentPreparedBy,
        contentPreparedByManager: managerPreparedContent ? true : task.contentPreparedByManager,
        status: "IN_PROGRESS",
        activeSlot: task.activeSlot,
        // وصلنا هنا فقط إن لم توجد lease حيّة؛ تصفير المنتهية يدوّر الملكية ويمنع رفعاً بطيئاً
        // من الالتزام بعد حفظ هذه المسودة الأحدث.
        uploadLeaseToken: null,
        uploadLeaseExpiresAt: null,
        revision: sql`${productImageJobs.revision} + 1`,
      })
      .where(eq(productImageJobs.id, input.taskId));
    await writeStudioAuditTx(tx, 
      auditValues(actor, "productStudio.saveDraft", input.taskId, {
        hasName: Boolean(input.proposedName?.trim()),
        hasDescription: Boolean(input.proposedDescription?.trim()),
        hasMarketingCopy: Boolean(input.proposedMarketingCopy?.trim()),
      }),
    );
    await recordAdminOverride(tx, actor, input.taskId, "saveDraft", overrideReason, task.assignedTo);
    return input.expectedRevision === undefined ? { ok: true as const } : { ok: true as const, revision: nextRevision(task) };
  });
}

/**
 * يحرس استدعاء المزود قبل حجز الحصة/الاتصال الخارجي. الموظف لا يستهلك خدمة مدفوعة إلا لمهمة
 * نشطة مسندة إليه في فرعه؛ لا مسار مباشر للمدير خارج المهمة، وتُعاد مراجعة المهمة تحت قفل عند
 * إصدار receipt بعد نجاح المزود لسد سباق تغيّر الإسناد/الحالة.
 */
export async function authorizeStudioProcessing(actor: ProductStudioActor, taskId: number, mode: "PRO" | "AI", adminOverrideReason?: string | null, requireBarcodeVerification = false): Promise<string> {
  const authorization = randomUUID();
  await withStudioTx(async (tx) => {
    const task = await lockTask(tx, taskId);
    const overrideReason = assertTaskWriteAccess(actor, task, adminOverrideReason, requireBarcodeVerification);
    if (!["ASSIGNED", "IN_PROGRESS", "REJECTED"].includes(task.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر بدء معالجة الصورة عبر المزوّد",
          why: "حالة المهمّة لا تقبل معالجةً جديدة — المعالجة تجري على المُسنَدة أو قيد العمل أو المرفوضة",
          doThis: "حدّث الشاشة لتقرأ حالة المهمّة، واطلب من المدير إعادتها إليك إن كانت بانتظار المراجعة",
        }),
      });
    }
    if (task.uploadLeaseToken && task.uploadLeaseExpiresAt && task.uploadLeaseExpiresAt > new Date()) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر بدء معالجة الصورة عبر المزوّد",
          why: "رفعُ مرشّحٍ لهذه المهمّة جارٍ الآن، ولا تُستهلك حصّة المزوّد على مهمّةٍ تُكتب في اللحظة نفسها",
          doThis: "انتظر انتهاء الرفع (دقيقتان على الأكثر) ثمّ أعد المعالجة",
        }),
      });
    }
    // يجب أن تسبق جاهزية R2 حجز الحصة والاتصال بالمزوّد؛ لا استهلاك مدفوع لمرشح لا يمكن حفظه.
    assertStoragePolicy();
    if (task.processingLeaseTokenHash && !isPendingProcessingReceipt(task.processingLeaseTokenHash) && task.processingLeaseExpiresAt && task.processingLeaseExpiresAt > new Date()) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر بدء معالجة الصورة عبر المزوّد",
          why: "معالجةٌ أخرى لهذه المهمّة ما زالت جارية، ولا تُحجَز حصّتان للمهمّة الواحدة",
          doThis: "انتظر انتهاء المعالجة الجارية (دقيقتان على الأكثر) ثمّ أعد المحاولة",
        }),
      });
    }
    await tx
      .update(productImageJobs)
      .set({
        processingLeaseTokenHash: processingAuthorizationHash(authorization, mode),
        processingLeaseExpiresAt: new Date(Date.now() + PROCESSING_AUTHORIZATION_MS),
      })
      .where(eq(productImageJobs.id, taskId));
    await recordAdminOverride(tx, actor, taskId, "processing", overrideReason, task.assignedTo);
  });
  return authorization;
}

/** يسجّل نجاح المزود خادمياً ويرجع receipt أحادي المهمة قصير العمر، بلا أسرار المزود. */
export async function attestStudioProcessing(actor: ProductStudioActor, taskId: number, mode: "PRO" | "AI", processingAuthorization: string, adminOverrideReason?: string | null): Promise<string> {
  const receipt = randomUUID();
  const authorizationHash = processingAuthorizationHash(processingAuthorization, mode);
  const proofExpiresAt = new Date(Date.now() + PROCESSING_PROOF_MS);
  await withStudioTx(async (tx) => {
    const task = await lockTask(tx, taskId);
    const overrideReason = assertTaskWriteAccess(actor, task, adminOverrideReason);
    if (!["ASSIGNED", "IN_PROGRESS", "REJECTED"].includes(task.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تسجيل نتيجة المعالجة",
          why: "تغيّرت حالة المهمّة أثناء المعالجة فلم تعد تقبل نتيجةً جديدة — تُقبَل على المُسنَدة أو قيد العمل أو المرفوضة",
          doThis: "حدّث الشاشة لتقرأ حالة المهمّة، ثمّ أعد المعالجة من جديد إن كانت ما زالت بيدك",
        }),
      });
    }
    if (task.processingLeaseTokenHash !== authorizationHash || !task.processingLeaseExpiresAt || task.processingLeaseExpiresAt <= new Date()) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تسجيل نتيجة المعالجة",
          why: "حجز المعالجة انتهت مهلته (دقيقتان) أو استبدلته معالجةٌ أحدث على المهمّة نفسها",
          doThis: "أعد تشغيل المعالجة من زرّها في محرّر الاستوديو، ولا تترك النتيجة معلّقةً أكثر من دقيقتين",
        }),
      });
    }
    const preserveAcceptedProof = Boolean(
      task.processingProofTokenHash &&
      task.processingProofCandidateHash &&
      task.processingProofExpiresAt &&
      task.processingProofExpiresAt > new Date(),
    );
    await tx
      .update(productImageJobs)
      .set(preserveAcceptedProof
        ? {
            // لا تستبدل إثباتاً قبله المصوّر بمجرد وصول معاينةٍ أحدث؛ خزّن الأخيرة
            // معلّقةً حتى يربطها زر «اعتماد» ببايتاتها النهائية.
            processingLeaseTokenHash: pendingProcessingReceiptMarker(receipt, mode),
            processingLeaseExpiresAt: proofExpiresAt,
          }
        : {
            processingProofTokenHash: contentHash(Buffer.from(receipt, "utf8")),
            processingProofMode: mode,
            processingProofCandidateHash: null,
            processingProofExpiresAt: proofExpiresAt,
            processingLeaseTokenHash: null,
            processingLeaseExpiresAt: null,
          })
      .where(eq(productImageJobs.id, taskId));
    await recordAdminOverride(tx, actor, taskId, "processingAttestation", overrideReason, task.assignedTo);
  });
  return receipt;
}

/** يحرّر حجز المزود عند الفشل فقط؛ الشرط يمنع طلباً قديماً من مسح receipt أحدث. */
export async function releaseStudioProcessingAuthorization(taskId: number, mode: "PRO" | "AI", processingAuthorization: string): Promise<void> {
  const authorizationHash = processingAuthorizationHash(processingAuthorization, mode);
  await requireDb()
    .update(productImageJobs)
    .set({
      processingLeaseTokenHash: null,
      processingLeaseExpiresAt: null,
    })
    .where(and(eq(productImageJobs.id, taskId), eq(productImageJobs.processingLeaseTokenHash, authorizationHash)));
}

/** يربط receipt بالناتج النهائي بعد تركيب/ضغط العميل؛ submit يرفض أي تبديل بايتات لاحق. */
export async function bindStudioProcessingCandidate(
  actor: ProductStudioActor,
  input: {
    taskId: number;
    processingReceipt: string;
    candidateDataUrl: string;
    adminOverrideReason?: string | null;
    requireBarcodeVerification?: boolean;
    /**
     * تحقّقٌ متفائل: كلّ كاتبٍ آخر (`saveDraft`/`updateSchedule`/`submitCandidate`/…)
     * يُلزم `expectedRevision`؛ غيابُه هنا كان يجعل هذا المسار **الوحيد** الذي يقبل
     * كتابةً على مهمّةٍ تغيّرت تحت يد المصوّر (إعادة إسناد إداريّ · تحديث موعد). لا
     * يفسد بيانات (submit لاحقاً يتحقّق من hash المرشّح)، لكنه يكسر عقد الاتّساق المُعلَن.
     */
    expectedRevision?: number;
  },
): Promise<{ ok: true; revision?: number }> {
  assertStudioOperationBinding(actor, "productStudio.bindProcessingProof");
  const candidate = decodeStudioImage(input.candidateDataUrl);
  const receiptHash = contentHash(Buffer.from(input.processingReceipt, "utf8"));
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.bindProcessingProof");
    const task = await lockTask(tx, input.taskId);
    if (input.expectedRevision !== undefined) assertExpectedRevision(task, input.expectedRevision);
    const overrideReason = assertTaskWriteAccess(actor, task, input.adminOverrideReason, input.requireBarcodeVerification);
    if (!["ASSIGNED", "IN_PROGRESS", "REJECTED"].includes(task.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر ربط نتيجة المعالجة بالصورة",
          why: "تغيّرت حالة المهمّة فلم تعد تقبل ربطاً جديداً — يُقبَل على المُسنَدة أو قيد العمل أو المرفوضة",
          doThis: "حدّث الشاشة، ثمّ أعد المعالجة من جديد إن كانت المهمّة ما زالت بيدك",
        }),
      });
    }
    const pendingMode = task.processingLeaseExpiresAt && task.processingLeaseExpiresAt > new Date()
      ? pendingProcessingReceiptMode(task.processingLeaseTokenHash, input.processingReceipt)
      : null;
    const acceptedProofValid = Boolean(
      task.processingProofTokenHash === receiptHash &&
      task.processingProofMode &&
      task.processingProofExpiresAt &&
      task.processingProofExpiresAt > new Date() &&
      (!task.processingProofCandidateHash || task.processingProofCandidateHash === candidate.hash),
    );
    if (!pendingMode && !acceptedProofValid) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر ربط نتيجة المعالجة بالصورة",
          why: "إيصال المعالجة لا يطابق سجلّ المهمّة أو انتهت صلاحيته (15 دقيقة من تسجيل النتيجة)",
          doThis: "أعد تشغيل المعالجة من زرّها في محرّر الاستوديو ثمّ أرسل نتيجتها مباشرةً",
        }),
      });
    }
    await tx.update(productImageJobs).set(pendingMode
      ? {
          processingProofTokenHash: receiptHash,
          processingProofMode: pendingMode,
          processingProofCandidateHash: candidate.hash,
          processingProofExpiresAt: task.processingLeaseExpiresAt,
          processingLeaseTokenHash: null,
          processingLeaseExpiresAt: null,
        }
      : { processingProofCandidateHash: candidate.hash }).where(eq(productImageJobs.id, input.taskId));
    await recordAdminOverride(tx, actor, input.taskId, "bindProcessingProof", overrideReason, task.assignedTo);
    return input.expectedRevision === undefined ? { ok: true as const } : { ok: true as const, revision: task.revision };
  });
}

/**
 * تحويلُ خطأ إرسال المرشّح **الخام** إلى `TRPCError` مصنَّف برسالةٍ عربيةٍ موجَّهة.
 *
 * قبل هذا: أيّ فشلٍ لم يُلفّ في `TRPCError` مسمّى (خطأ مخزن R2/S3 مؤقّت، انقطاع شبكة،
 * قفل مؤجَّل …) يصعد كـ`INTERNAL_SERVER_ERROR` عامّ، فيصل المصوّرَ «حدث خطأ غير متوقّع
 * — رمز المتابعة …» بلا دلالة يفعل بها شيئاً (لا يعلم أنّه شبكة أو تعارض قفل أو مخزن).
 * الحرصُ هنا **لا يبتلع** خطأً — يعيد رميه بعقدٍ يعرفه الوسيط ورسالةٍ ينفَع بها المستخدم.
 */
function classifyStudioSubmitError(err: unknown, taskId: number, userId: number): unknown {
  // `TRPCError` سبق أن صنَّفتها الخدمة (BAD_REQUEST/CONFLICT/PRECONDITION_FAILED) — مرورٌ كما هي.
  if (err instanceof TRPCError) return err;

  // ⚠️ ترتيبُ الفحص مقصود: **الشبكة قبل قاعدة البيانات** — `mysqlCodeFrom` يقبل عمداً
  // رموز Node العامّة (`E[A-Z]+`) كي يلتقط أخطاء الاتّصال الأدنى بـMySQL، فأخطاء R2/S3
  // الشبكية (`ETIMEDOUT`/`ECONNRESET`/`ECONNREFUSED`/`ENOTFOUND`/`EPIPE`) تدخل الفرع
  // الأوّل خطأً وتظهر للمصوّر «تعذّر حفظ المرشّح في قاعدة البيانات» — نصيحةٌ مضلِّلة.
  // فحصُ الشبكة أوّلاً يُخرِج فشلَ المخزن قبل أن يبتلعه غيره (مراجعة Codex P2).
  const meta = err as {
    name?: string;
    code?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const name = typeof meta?.name === "string" ? meta.name : "";
  const nodeCode = typeof meta?.code === "string" ? meta.code : "";
  const httpStatus = meta?.$metadata?.httpStatusCode;
  const isNetwork =
    ["NetworkingError", "TimeoutError", "AbortError", "RequestTimeout"].includes(name) ||
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE"].includes(nodeCode);
  if (isNetwork) {
    logger.warn({ err, taskId, userId, name, nodeCode }, "productStudio.submit.network");
    return new TRPCError({
      code: "TIMEOUT",
      message: appErrorMessage({
        what: "تعذّر إرسال الصورة للمراجعة",
        why: "انقطع الاتّصال بمخزن الصور أثناء الرفع — انتهت المهلة أو سقطت الشبكة",
        doThis: "تحقّق من اتّصال الجهاز بالشبكة ثمّ أعد الإرسال؛ عملك محفوظٌ ولم يُفقد",
      }),
      cause: err,
    });
  }

  const dbCode = mysqlCodeFrom(err);
  if (dbCode === "ER_LOCK_WAIT_TIMEOUT" || dbCode === "ER_LOCK_DEADLOCK") {
    logger.warn({ err, taskId, userId, dbCode }, "productStudio.submit.lock_conflict");
    return new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر إرسال الصورة للمراجعة",
        why: "تعارضُ قفلٍ مؤقّتٌ في قاعدة البيانات أثناء الحفظ — كتابةٌ أخرى كانت تمسّ المهمّة نفسها",
        doThis: "انتظر بضع ثوانٍ ثمّ أعد الإرسال",
      }),
      cause: err,
    });
  }
  if (dbCode === "ER_DUP_ENTRY") {
    logger.warn({ err, taskId, userId }, "productStudio.submit.duplicate");
    return new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر إرسال الصورة للمراجعة",
        why: "هذه الصورة أُرسلت للمراجعة سلفاً، فلا تُسجَّل مرّتين",
        doThis: "حدّث الشاشة لترى المهمّة بانتظار المراجعة، وأرسل صورةً جديدةً إن أردتَ استبدالها",
      }),
      cause: err,
    });
  }
  // الرموز الحقيقيّة لـMySQL تبدأ بـ`ER_` — أيّ رمزٍ عامّ (`E*`) وصل هنا لم يُصنَّف
  // شبكةً أعلاه فهو يخصّ اتّصالَ الـDriver ذاته (ECONNRESET إلى MySQL مثلاً)، لكنّه
  // ليس عطلَ استعلام. النصيحة أدق: «تعذّر الاتّصال بقاعدة البيانات».
  if (dbCode?.startsWith("ER_")) {
    logger.error({ err, taskId, userId, dbCode }, "productStudio.submit.db_error");
    return new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: appErrorMessage({
        what: "تعذّر إرسال الصورة للمراجعة",
        why: `رفضت قاعدة البيانات حفظ الصورة برمز الخطأ ${dbCode}، والعلّة ليست في صورتك`,
        doThis: "أعد الإرسال مرّةً، وإن تكرّر فأبلغ الدعم الفنّي برمز الخطأ الظاهر هنا",
      }),
      cause: err,
    });
  }
  if (dbCode) {
    logger.warn({ err, taskId, userId, dbCode }, "productStudio.submit.db_connection");
    return new TRPCError({
      code: "TIMEOUT",
      message: appErrorMessage({
        what: "تعذّر إرسال الصورة للمراجعة",
        why: `انقطع اتّصال الخادم بقاعدة البيانات برمز ${dbCode} أثناء الحفظ`,
        doThis: "انتظر لحظاتٍ وأعد الإرسال، وإن تكرّر فأبلغ الدعم الفنّي برمز الخطأ الظاهر هنا",
      }),
      cause: err,
    });
  }
  const isAccessDenied =
    ["AccessDenied", "InvalidAccessKeyId", "SignatureDoesNotMatch"].includes(name) ||
    httpStatus === 401 ||
    httpStatus === 403;
  if (isAccessDenied) {
    logger.error({ err, taskId, userId, name, httpStatus }, "productStudio.submit.storage_auth");
    return new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر إرسال الصورة للمراجعة",
        why: "رفض مخزن الصور مفاتيح الوصول المضبوطة على الخادم، فلا تُكتب صورةٌ فيه",
        doThis: "أبلغ الإدارة بأنّ مفاتيح مخزن صور الاستوديو غير صحيحة؛ الإرسال متوقّف حتى تُصحَّح",
      }),
      cause: err,
    });
  }
  const isStorageMissing = ["NoSuchBucket", "PermanentRedirect"].includes(name) || httpStatus === 404;
  if (isStorageMissing) {
    logger.error({ err, taskId, userId, name, httpStatus }, "productStudio.submit.storage_missing");
    return new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر إرسال الصورة للمراجعة",
        why: "الحاوية المضبوطة في إعدادات مخزن الصور غير موجودةٍ على الخادم",
        doThis: "أبلغ الإدارة بأنّ حاوية مخزن صور الاستوديو غير موجودة؛ الإرسال متوقّف حتى تُنشأ",
      }),
      cause: err,
    });
  }
  if (typeof httpStatus === "number" && httpStatus >= 500) {
    logger.warn({ err, taskId, userId, httpStatus }, "productStudio.submit.storage_5xx");
    return new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: appErrorMessage({
        what: "تعذّر إرسال الصورة للمراجعة",
        why: `مخزن الصور ردّ بخطأ خادمٍ (رمز ${httpStatus})، وهو عطلٌ مؤقّتٌ عنده لا في صورتك`,
        doThis: "انتظر دقيقةً ثمّ أعد الإرسال، وإن تكرّر فأبلغ الإدارة",
      }),
      cause: err,
    });
  }
  // غير مصنَّف: يصعد كـINTERNAL_SERVER_ERROR والرسالةُ عامّة، فيلحق به «رمز المتابعة»
  // من `errorFormatter`. سجلٌّ بنيويٌّ هنا يمنح فريق الدعم مسمًّى ينتظره في السجلّ حين يصل
  // الرقم من الحقل، فلا يكون العثور عليه بحثاً أعمى في ملفّ تشغيل.
  logger.error({ err, taskId, userId }, "productStudio.submit.unclassified");
  return err;
}

/**
 * A campaign may reserve up to ten independent review jobs for one product.
 * activeSlot is the unique image slot (1..10), NULL only after closure.
 * Lock the product before counting capacity so different tabs/variants cannot
 * reserve the same remaining allowance. Repeating a reservation reuses jobs.
 */
export async function reserveStudioImageTasks(actor: ProductStudioActor, input: {
  taskId: number;
  count: number;
  adminOverrideReason?: string | null;
  requireBarcodeVerification?: boolean;
}) {
  assertStudioOperationBinding(actor, "productStudio.reserveImages");
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.reserveImages");
    const task = await lockTask(tx, input.taskId);
    const overrideReason = assertTaskWriteAccess(actor, task, input.adminOverrideReason, input.requireBarcodeVerification);
    if (!task.productId || !["ASSIGNED", "IN_PROGRESS", "REJECTED"].includes(task.status) ||
        !Number.isInteger(input.count) || input.count < 1 || input.count > MAX_REQUIRED_IMAGES) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: "تعذّر فتح صور إضافية", why: "المهمة أو عدد الصور لا يقبل الإضافة",
        doThis: "حدّث المهمة واختر من 1 إلى 10 صور ضمن سماح الحملة",
      }) });
    }
    await tx.select({ id: products.id }).from(products).where(eq(products.id, task.productId)).for("update");
    const campaign = task.campaignId == null ? null : (await tx.select().from(productStudioCampaigns)
      .where(eq(productStudioCampaigns.id, task.campaignId)).limit(1).for("update"))[0];
    const live = await tx.select().from(productImageJobs)
      .where(and(eq(productImageJobs.productId, task.productId), isNotNull(productImageJobs.activeSlot)));
    const editable = live.filter((row) => Number(row.id) !== Number(task.id) &&
      row.campaignId === task.campaignId && row.variantId === task.variantId &&
      row.assignedTo === task.assignedTo && ["ASSIGNED", "IN_PROGRESS", "REJECTED"].includes(row.status));
    const slots = [task, ...editable.sort((a, b) => Number(a.id) - Number(b.id))];
    const sameVariantJob = task.variantId == null
      ? isNull(productImageJobs.variantId)
      : eq(productImageJobs.variantId, task.variantId);
    const sameVariantImage = task.variantId == null
      ? isNull(productImages.variantId)
      : eq(productImages.variantId, task.variantId);
    const [completed] = campaign?.imagesPolicy === "ANY_REGARDLESS"
      ? await tx.select({ n: sql<number>`count(*)` }).from(productImageJobs).where(and(
          eq(productImageJobs.productId, task.productId), eq(productImageJobs.campaignId, campaign.id),
          sameVariantJob, eq(productImageJobs.status, "APPROVED")))
      : await tx.select({ n: sql<number>`count(*)` }).from(productImages).where(and(
          eq(productImages.productId, task.productId), sameVariantImage, eq(productImages.reviewStatus, "APPROVED")));
    const capacityJobs = campaign?.imagesPolicy === "ANY_REGARDLESS"
      ? live.filter((row) => row.campaignId === task.campaignId && row.variantId === task.variantId)
      : live.filter((row) => row.sourceImageId == null && row.variantId === task.variantId);
    const completedCount = Number(completed?.n ?? 0);
    const remaining = campaign?.status === "ACTIVE"
      ? Math.max(0, Number(campaign.requiredImages) - completedCount - capacityJobs.length) : 0;
    const maxImages = Math.min(MAX_REQUIRED_IMAGES, slots.length + remaining);
    if (input.count > maxImages) {
      throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({
        what: "تعذّر إضافة الصور", why: "عدد الصور يتجاوز سماح الحملة أو الحملة غير نشطة",
        doThis: "استخدم الصور المتاحة أو اطلب من المدير زيادة العدد المسموح وتفعيل الحملة",
      }) });
    }
    const used = new Set(live.filter((row) => row.variantId === task.variantId).map((row) => row.activeSlot));
    const firstAvailableOrdinal = Math.min(MAX_REQUIRED_IMAGES, completedCount + 1);
    if (slots.length < input.count) assertStoragePolicy();
    while (slots.length < input.count) {
      const activeSlot = Array.from(
        { length: MAX_REQUIRED_IMAGES - firstAvailableOrdinal + 1 },
        (_, i) => firstAvailableOrdinal + i,
      ).find((slot) => !used.has(slot));
      if (!activeSlot) throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر فتح مهمة تصوير جديدة", why: "لا توجد خانة مهمة نشطة متاحة حالياً لهذا الصنف", doThis: "راجع المهمة المفتوحة الحالية على الصنف قبل إنشاء مهمة جديدة" }) });
      const [created] = await tx.insert(productImageJobs).values({
        productId: task.productId, variantId: task.variantId, campaignId: task.campaignId,
        branchId: task.branchId, assignedTo: task.assignedTo, assignedBy: actor.userId,
        assignedAt: new Date(), createdBy: actor.userId, mode: "FLATTEN", status: "ASSIGNED",
        priority: task.priority, dueAt: task.dueAt, sourceProductHash: task.sourceProductHash,
        templateVersion: task.templateVersion, revision: 1, activeSlot,
      }).$returningId();
      used.add(activeSlot);
      const added = await lockTask(tx, Number(created.id));
      slots.push(added);
      await writeStudioAuditTx(tx, auditValues(actor, "productStudio.reserveImage", Number(created.id), {
        sourceTaskId: task.id, campaignId: task.campaignId, activeSlot,
      }));
      await recordAdminOverride(tx, actor, Number(created.id), "reserveImage", overrideReason, task.assignedTo);
    }
    return { maxImages, tasks: slots.map((row) => ({
      taskId: Number(row.id), revision: Number(row.revision), status: row.status,
      activeSlot: Number(row.activeSlot),
      hasOriginal: Boolean(row.originalObjectKey), hasCandidate: Boolean(row.processedObjectKey),
      updatedAt: row.updatedAt,
    })) };
  });
}

export async function submitStudioCandidate(
  actor: ProductStudioActor,
  input: {
    taskId: number;
    originalDataUrl?: string | null;
    processedDataUrl: string;
    thumbnailDataUrl: string;
    mode: "FLATTEN" | "CUT" | "AI";
    processingReceipt?: string | null;
    proposedName?: string | null;
    proposedDescription?: string | null;
    proposedMarketingCopy?: string | null;
    adminOverrideReason?: string | null;
    expectedRevision?: number;
    requireBarcodeVerification?: boolean;
  },
) {
  assertStudioOperationBinding(actor, "productStudio.submitCandidate");
  const token = randomUUID();
  const lease = await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.submitCandidate");
    const task = await lockTask(tx, input.taskId);
    assertExpectedRevision(task, input.expectedRevision);
    const overrideReason = assertTaskWriteAccess(actor, task, input.adminOverrideReason, input.requireBarcodeVerification);
    const photographerContentAttempt = input.requireBarcodeVerification === true && !isManager(actor) && (input.proposedName !== undefined || input.proposedDescription !== undefined || input.proposedMarketingCopy !== undefined);
    if (photographerContentAttempt) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "لا يحرّر المصوّر محتوى المنتج", why: "مسؤولية مهمة التصوير هي الصورة الأصلية ومعالجتها فقط، لحماية اسم المنتج ووصفه من التعديل غير المقصود", doThis: "أرسل الصورة للمراجعة؛ يتولى مدير الكتالوج الاسم والوصف والنص التسويقي" }) });
    assertStoragePolicy();
    if (!["ASSIGNED", "IN_PROGRESS", "REJECTED"].includes(task.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر إرسال الصورة للمراجعة",
          why: "حالة المهمّة لا تقبل صورةً جديدة — الإرسال يجري على المُسنَدة أو قيد العمل أو المرفوضة",
          doThis: "حدّث الشاشة لتقرأ حالة المهمّة، واطلب من المدير إعادتها إليك إن كانت بانتظار المراجعة",
        }),
      });
    }
    if (task.uploadLeaseToken && task.uploadLeaseExpiresAt && task.uploadLeaseExpiresAt > new Date()) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر إرسال الصورة للمراجعة",
          why: "رفعٌ آخر لهذه المهمّة جارٍ الآن (من هذا الجهاز أو من جهازٍ آخر)، ولا يُقبَل رفعان معاً",
          doThis: "انتظر انتهاء الرفع الجاري (دقيقتان على الأكثر) ثمّ أعد الإرسال",
        }),
      });
    }
    if (task.processingLeaseTokenHash && !isPendingProcessingReceipt(task.processingLeaseTokenHash) && task.processingLeaseExpiresAt && task.processingLeaseExpiresAt > new Date()) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر إرسال الصورة للمراجعة",
          why: "معالجة الصورة عبر المزوّد جارية الآن، وإرسال نسخةٍ أقدم أثناءها يطمس نتيجتها",
          doThis: "انتظر انتهاء المعالجة (دقيقتان على الأكثر) ثمّ أرسل ناتجها بدل النسخة الأقدم",
        }),
      });
    }
    // الحجز قبل الرفع وداخل معاملة الحجز نفسها: لا يُكتب بايتٌ في المخزن قبل إثبات رصيده.
    // كان هذا المسار المجّاني بلا سقفٍ إطلاقاً بينما يكتب كائنَين لا يُستبدَلان ولا يُستردّان.
      await tx
        .update(productImageJobs)
        .set({
          uploadLeaseToken: token,
          uploadLeaseExpiresAt: new Date(Date.now() + UPLOAD_LEASE_MS),
        })
        .where(eq(productImageJobs.id, input.taskId));
      return {
        assignedTo: task.assignedTo,
        overrideReason,
      };
    });

  try {
    const processed = decodeStudioImage(input.processedDataUrl);
    const thumbnail = decodeStudioThumbnail(input.thumbnailDataUrl, processed);
    const store = getImageStore();
    const processedKey = objectKeyFor(processed.hash, processed.mime, studioObjectPrefix("candidate"));
    await stageStudioObject(processedKey);
    await store.put(processedKey, processed.bytes, processed.mime);

    const result = await withStudioTx(async (tx) => {
      await assertStudioOperationTx(tx, actor, "productStudio.submitCandidate");
      const task = await lockTask(tx, input.taskId);
      assertExpectedRevision(task, input.expectedRevision);
      assertTaskWriteAccess(actor, task, input.adminOverrideReason, input.requireBarcodeVerification);
      if (task.uploadLeaseToken !== token || !task.uploadLeaseExpiresAt || task.uploadLeaseExpiresAt <= new Date() || !["ASSIGNED", "IN_PROGRESS", "REJECTED"].includes(task.status)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إتمام إرسال الصورة",
            why: "انتهت مهلة الرفع (دقيقتان) أو تغيّرت حالة المهمّة أثناءه — بدأ رفعٌ أحدث أو نُقلت المهمّة",
            doThis: "حدّث الشاشة، ثمّ أعد الإرسال إن كانت المهمّة ما زالت بيدك",
          }),
        });
      }
      const preservedSourceKey =
        task.originalObjectKey && !isRawOriginalKey(task.originalObjectKey)
          ? task.originalObjectKey
          : null;
      const immutableOriginalHash = task.sourceContentHash ?? processed.hash;
      const immutableOriginalMime = task.originalMime ?? processed.mime;
      const receiptHash = input.processingReceipt ? contentHash(Buffer.from(input.processingReceipt, "utf8")) : null;
      const managerPreparedContent = isManager(actor) && (input.proposedName !== undefined || input.proposedDescription !== undefined || input.proposedMarketingCopy !== undefined);
      let effectiveMode: "FLATTEN" | "CUT" | "PRO" | "AI" = input.mode;
      if (input.processingReceipt) {
        const proofValid = Boolean(receiptHash && task.processingProofTokenHash === receiptHash && task.processingProofExpiresAt && task.processingProofExpiresAt > new Date() && task.processingProofCandidateHash === processed.hash && (task.processingProofMode === "PRO" || task.processingProofMode === "AI"));
        if (!proofValid) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر إتمام إرسال الصورة",
              why: "إيصال المعالجة لا يطابق بايتات الصورة المرسَلة أو انتهت صلاحيته (15 دقيقة)",
              doThis: "أعد تشغيل المعالجة من زرّها في المحرّر ثمّ أرسل ناتجها كما هو بلا تعديل",
            }),
          });
        }
        effectiveMode = task.processingProofMode!;
      }
      await tx
        .update(productImageJobs)
        .set({
          // لا نرفع الصور الأصلية الخام إلى R2؛ نُبقي فقط مفتاح صورة مصدر منشورة سابقة (candidate) إن وُجدت.
          originalObjectKey: preservedSourceKey,
          sourceContentHash: immutableOriginalHash,
          originalMime: immutableOriginalMime,
          processedObjectKey: processedKey,
          processedContentHash: processed.hash,
          processedMime: processed.mime,
          processedBytes: processed.bytes.length,
          processedWidth: processed.width,
          processedHeight: processed.height,
          // مصغّرة WebP فقط، مرتبطة بنفس المرشح المقفول؛ تُنقل للصف المنشور ثم تُمسح من المهمة.
          processedUrl: thumbnail.dataUrl,
          mode: effectiveMode,
          proposedName: input.proposedName === undefined ? task.proposedName : input.proposedName?.trim() || null,
          proposedDescription: input.proposedDescription === undefined ? task.proposedDescription : input.proposedDescription?.trim() || null,
          proposedMarketingCopy: input.proposedMarketingCopy === undefined ? task.proposedMarketingCopy : input.proposedMarketingCopy?.trim() || null,
          contentPreparedBy: managerPreparedContent ? actor.userId : task.contentPreparedBy,
          contentPreparedByManager: managerPreparedContent ? true : task.contentPreparedByManager,
          status: "PENDING_REVIEW",
          submittedAt: new Date(),
          // هوية المرسل حقيقة خادمية من Actor، ولا نقبلها من الحمولة.
          submittedBy: actor.userId,
          reviewedBy: null,
          reviewedAt: null,
          rejectionReason: null,
          activeSlot: task.activeSlot,
          uploadLeaseToken: null,
          uploadLeaseExpiresAt: null,
          processingProofTokenHash: null,
          processingProofMode: null,
          processingProofCandidateHash: null,
          processingProofExpiresAt: null,
          processingLeaseTokenHash: null,
          processingLeaseExpiresAt: null,
          revision: sql`${productImageJobs.revision} + 1`,
        })
        .where(eq(productImageJobs.id, input.taskId));
      await writeStudioAuditTx(tx, 
        auditValues(actor, "productStudio.submit", input.taskId, {
          mode: effectiveMode,
          originalHash: immutableOriginalHash,
          processedHash: processed.hash,
          processedBytes: processed.bytes.length,
          thumbnailHash: thumbnail.hash,
          contentIncluded: true,
        }),
      );
      await recordAdminOverride(tx, actor, input.taskId, "submit", lease.overrideReason, lease.assignedTo);
      await tx
        .update(productImageObjectStaging)
        .set({ state: "REFERENCED", referencedAt: new Date() })
        .where(inArray(productImageObjectStaging.objectKey, [processedKey]));
      return input.expectedRevision === undefined ? { ok: true as const } : { ok: true as const, revision: nextRevision(task) };
    });
    // الكنس ليس من عمل هذا الطلب. كان يُستدعى هنا بعد كل إرسال ناجح، وفي وضع الحذف
    // يقرأ إثبات النسخ الاحتياطي ويجزّئه (بيانٌ حتى ٥٠ م.ب + حتى ١٠٠ كائنٍ مستعاد بحدّ
    // ٢٥ م.ب لكلٍّ) ⇒ إضافةُ غيغابايتات من القراءة المتزامنة إلى مسار طلب الموظف.
    // مكانه العامل الدوريّ المحروس بمُشغّلٍ واحد في العنقود.
    return result;
  } catch (error) {
    // إفلاتُ الحصر أوّلاً كي لا تبقى المهمّة «قيد رفع» حتى انتهاء الإيجار (٢ دقيقة)
    // بينما الفشلُ لحظيّ. ثمّ يُصنَّف الخطأُ الخام إلى `TRPCError` برسالةٍ عربيةٍ موجَّهة —
    // بدل «حدث خطأ غير متوقّع + رمز متابعة» على كلّ فشلٍ لا صلة له بحالة المهمة.
    await requireDb()
      .update(productImageJobs)
      .set({ uploadLeaseToken: null, uploadLeaseExpiresAt: null })
      .where(and(eq(productImageJobs.id, input.taskId), eq(productImageJobs.uploadLeaseToken, token)));
    throw classifyStudioSubmitError(error, input.taskId, actor.userId);
  }
}

async function streamToBase64(key: string): Promise<string> {
  const stream = await getImageStore().getStream(key);
  if (!stream)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر عرض الصورة",
        why: "ملفّ الصورة غير موجودٍ في مخزن الصور رغم بقاء سجلّه على المهمّة",
        doThis: "حدّث الشاشة، ثمّ أعد رفع الصورة من محرّر الاستوديو أو اطلب من مصوّرها إعادة إرسالها",
      }),
    });
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > MAX_PREVIEW_BYTES) {
      stream.destroy(new imageStoreModule.ImageStoreClientAbortError());
      throw new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: appErrorMessage({ what: "حجم الصورة المرفوعة كبير جداً", why: "تجاوز ملف الصورة الحد الأقصى المسموح به للرفع", doThis: "اختر ملف صورة أصغر حجماً ثم أعد المحاولة" }) });
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("base64");
}

export async function getStudioCandidatePreview(actor: ProductStudioActor, taskId: number) {
  assertStudioOperationBinding(actor, "productStudio.candidatePreview");
  assertStoragePolicy();
  const task = (
    await requireDb()
      .select({
        assignedTo: productImageJobs.assignedTo,
        branchId: productImageJobs.branchId,
        originalObjectKey: productImageJobs.originalObjectKey,
        processedObjectKey: productImageJobs.processedObjectKey,
        originalMime: productImageJobs.originalMime,
        processedMime: productImageJobs.processedMime,
      })
      .from(productImageJobs)
      .where(eq(productImageJobs.id, taskId))
      .limit(1)
  )[0];
  if (!task) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "مهمة التصوير غير موجودة", why: "لم يُعثر على المهمة المطلوبة أو جرى حذفها", doThis: "حدّث قائمة مهام الاستوديو ثم افتح المهمة مجدداً" }) });
  assertTaskAccess(actor, task, false, true);
  if (!task.processedObjectKey || !task.processedMime) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر عرض المرشّح للمقارنة",
        why: "المهمّة بلا صورةٍ نهائيةٍ مكتملة — لم يُرسَل مرشّحٌ بعد أو أُفرِغ بعد رفضه",
        doThis: "أرسل صورة المهمّة من المحرّر إن كانت بيدك، أو اطلب من مصوّرها إرسالها ثمّ أعد فتح المقارنة",
      }),
    });
  }
  const processedBase64 = await streamToBase64(task.processedObjectKey);
  let originalBase64: string | null = null;
  let originalMime: string | null = null;
  if (task.originalObjectKey && !isRawOriginalKey(task.originalObjectKey) && task.originalMime) {
    try {
      originalBase64 = await streamToBase64(task.originalObjectKey);
      originalMime = task.originalMime;
    } catch (err) {
      if (!(err instanceof TRPCError && err.code === "NOT_FOUND")) {
        throw err;
      }
    }
  }
  return {
    originalBase64,
    processedBase64,
    originalMime,
    processedMime: task.processedMime,
  };
}

/** يعيد لقطة المصدر للمحرر المصرّح فقط؛ لا يكشف objectKey ولا ينشئ رابطاً عاماً. */
export async function getStudioSourcePreview(actor: ProductStudioActor, taskId: number) {
  assertStoragePolicy();
  const task = (
    await requireDb()
      .select({
        assignedTo: productImageJobs.assignedTo,
        branchId: productImageJobs.branchId,
        sourceImageId: productImageJobs.sourceImageId,
        originalObjectKey: productImageJobs.originalObjectKey,
        originalMime: productImageJobs.originalMime,
      })
      .from(productImageJobs)
      .where(eq(productImageJobs.id, taskId))
      .limit(1)
  )[0];
  if (!task) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "مهمة التصوير غير موجودة", why: "لم يُعثر على المهمة المطلوبة أو جرى حذفها", doThis: "حدّث قائمة مهام الاستوديو ثم افتح المهمة مجدداً" }) });
  assertTaskAccess(actor, task);
  if (task.originalObjectKey && !isRawOriginalKey(task.originalObjectKey) && task.originalMime) {
    if (!task.sourceImageId || (await getImageStore().head(task.originalObjectKey)).exists) {
      return {
        base64: await streamToBase64(task.originalObjectKey),
        mime: task.originalMime,
      };
    }
  }
  if (task.sourceImageId != null) {
    const [sourceRow] = await requireDb()
      .select({
        objectKey: productImages.objectKey,
        mime: productImages.mime,
        url: productImages.url,
      })
      .from(productImages)
      .where(eq(productImages.id, task.sourceImageId))
      .limit(1);
    if (sourceRow) {
      if (sourceRow.objectKey && !isRawOriginalKey(sourceRow.objectKey)) {
        return {
          base64: await streamToBase64(sourceRow.objectKey),
          mime: sourceRow.mime ?? task.originalMime ?? "image/webp",
        };
      }
      if (sourceRow.url?.startsWith("data:image/")) {
        const decoded = decodeStudioImage(sourceRow.url);
        return {
          base64: decoded.bytes.toString("base64"),
          mime: decoded.mime,
        };
      }
    }
  }
  throw new TRPCError({
    code: "NOT_FOUND",
    message: appErrorMessage({
      what: "تعذّر عرض صورة المصدر",
      why: "المهمّة أُسنِدت بلا صورة مصدرٍ سابقة — تُصوَّر من جديد لا تُعالَج من صورةٍ قائمة",
      doThis: "التقط الصورة من محرّر الاستوديو مباشرةً بدل انتظار مصدر",
    }),
  });
}

/** يعيد الصور المعتمدة السابقة للمنتج للمصور المصرّح له؛ تظهر في محطة التصوير لمنع تكرار الزوايا. */
export async function getStudioTaskPreviousImages(actor: ProductStudioActor, taskId: number) {
  assertStudioOperationBinding(actor, "productStudio.taskPreviousImages");
  const task = (
    await requireDb()
      .select({
        productId: productImageJobs.productId,
        variantId: productImageJobs.variantId,
        assignedTo: productImageJobs.assignedTo,
        branchId: productImageJobs.branchId,
      })
      .from(productImageJobs)
      .where(eq(productImageJobs.id, taskId))
      .limit(1)
  )[0];
  if (!task) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "مهمة التصوير غير موجودة", why: "لم يُعثر على المهمة المطلوبة أو جرى حذفها", doThis: "حدّث قائمة مهام الاستوديو ثم افتح المهمة مجدداً" }) });
  assertTaskAccess(actor, task);
  if (task.productId == null) return [];

  const images = await requireDb()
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
      eq(productImages.productId, task.productId),
      task.variantId == null ? isNull(productImages.variantId) : eq(productImages.variantId, task.variantId),
      eq(productImages.reviewStatus, "APPROVED"),
    ))
    .orderBy(desc(productImages.isPrimary), asc(productImages.sortOrder), asc(productImages.id))
    .limit(10);

  return images.map((img) => ({
    id: Number(img.id),
    isPrimary: Boolean(img.isPrimary),
    sortOrder: Number(img.sortOrder ?? 0),
    thumbDataUrl: img.thumbDataUrl ?? null,
    contentHash: img.contentHash ?? null,
    createdAt: img.createdAt ? img.createdAt.toISOString() : null,
  }));
}

export async function approveStudioTask(
  actor: ProductStudioActor,
  taskId: number,
  adminOverrideReason?: string | null,
  expectedRevision?: number,
  replaceImageId?: number,
) {
  assertStudioOperationBinding(actor, "productStudio.approve");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إسناد ومراجعة واعتماد مهام التصوير تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية لحسابك" }) });
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.approve");
    const task = await lockTask(tx, taskId);
    assertExpectedRevision(task, expectedRevision);
    assertTaskAccess(actor, task, true);
    if (task.status !== "PENDING_REVIEW") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر اعتماد المهمّة",
          why: "المهمّة لم تعد بانتظار المراجعة — بتّ فيها مديرٌ آخر أو أُلغيت بعد فتحك الشاشة",
          doThis: "حدّث لوحة المراجعة لتقرأ حالتها الراهنة، وانتقل إلى المهمّة التالية",
        }),
      });
    }
    const overrideReason = assertIndependentReviewer(actor, task, adminOverrideReason);
    assertStoragePolicy();
    if (!task.productId || !task.processedObjectKey || !task.processedContentHash || !task.processedMime || !task.processedUrl) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر اعتماد المهمّة",
          why: "بيانات الصورة النهائية على المهمّة ناقصة (ملفٌّ أو بصمةٌ أو رابطٌ مفقود)، ولا تُنشَر صورةٌ ناقصة البيانات",
          doThis: "ارفض المهمّة بسببٍ مكتوب ليعيد المصوّر إرسال الصورة كاملة",
        }),
      });
    }
    const thumbnail = decodeStudioThumbnail(task.processedUrl, {
      width: task.processedWidth,
      height: task.processedHeight,
    });
    const product = (
      await tx
        .select({
          id: products.id,
          name: products.name,
          description: products.description,
        })
        .from(products)
        .where(eq(products.id, task.productId))
        .limit(1)
        .for("update")
    )[0];
    if (!product) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر اعتماد المهمّة", why: "منتج المهمّة لم يعد موجوداً في الكتالوج — حُذف بعد إنشائها", doThis: "ألغِ المهمّة بسببٍ مكتوب، وأنشئ مهمّةً جديدةً على المنتج الصحيح" }) });

    // لا تثبت ملكية النص بالباركود ولا بدور المستخدم الحالي: كلاهما متغير بعد الكتابة. لا
    // يدخل المحتوى في تعارض المصدر أو في تحديث المنتج إلا إذا أثبت الخادم صلاحية مدير عند
    // لحظة كتابته في contentPreparedByManager.
    const hasProposedContent = Boolean(task.proposedName?.trim() || task.proposedDescription?.trim() || task.proposedMarketingCopy?.trim());
    const discardUntrustedContent = hasProposedContent && !task.contentPreparedByManager;
    const actuallyChangesName = !discardUntrustedContent && task.proposedName != null && task.proposedName.trim() !== "" && task.proposedName.trim() !== product.name.trim();
    const actuallyChangesDesc = !discardUntrustedContent && task.proposedDescription != null && task.proposedDescription.trim() !== "" && task.proposedDescription.trim() !== (product.description || "").trim();
    const actuallyChangesCopy = !discardUntrustedContent && Boolean(task.proposedMarketingCopy?.trim());
    const changesProductContent = actuallyChangesName || actuallyChangesDesc || actuallyChangesCopy;
    if (changesProductContent && task.sourceProductHash && productContentHash(product) !== task.sourceProductHash) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر اعتماد المهمّة",
          why: "المهمّة تقترح اسماً أو وصفاً للمنتج، وقد عُدّل محتوى المنتج بعد بدئها — فالاعتماد يطمس التعديل الأحدث",
          doThis: "قارن اقتراح المصوّر بمحتوى المنتج الحاليّ، ثمّ ارفض المهمّة بسببٍ مكتوب ليبني اقتراحه على النسخة الأحدث",
        }),
      });
    }

    const [submittedAudit] = await tx
      .select({ newValue: auditLogs.newValue })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.action, "productStudio.quickCapture.submittedForReview"),
          eq(auditLogs.entityId, String(taskId)),
        ),
      )
      .orderBy(desc(auditLogs.id))
      .limit(1);
    const requestedSetAsPrimary = Boolean(
      (submittedAudit?.newValue as { setAsPrimary?: boolean } | null)?.setAsPrimary,
    );

    let imageId: number;
    let replacedImageId: number | null = null;
    if (task.sourceImageId) {
      if (replaceImageId != null && Number(replaceImageId) !== Number(task.sourceImageId)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر اعتماد الاستبدال",
            why: "المهمّة مرتبطةٌ مسبقاً بصورة مصدر أخرى غير الصورة المحدّدة للاستبدال",
            doThis: "اعتمد المهمّة على صورتها المرتبطة أو أنشئ مهمّةً جديدةً لاستبدال الصورة المطلوبة",
          }),
        });
      }
      const image = (
        await tx
          .select({
            id: productImages.id,
            productId: productImages.productId,
            variantId: productImages.variantId,
            originalKey: productImages.originalKey,
            url: productImages.url,
            contentHash: productImages.contentHash,
            reviewStatus: productImages.reviewStatus,
          })
          .from(productImages)
          .where(eq(productImages.id, task.sourceImageId))
          .limit(1)
          .for("update")
      )[0];
      let currentSourceHash = image?.contentHash ?? null;
      if (image && !currentSourceHash) {
        try {
          currentSourceHash = decodeStudioImage(image.url).hash;
        } catch {
          currentSourceHash = null;
        }
      }
      const sameVariantScope =
        image != null &&
        (image.variantId == null ? null : Number(image.variantId)) ===
          (task.variantId == null ? null : Number(task.variantId));
      if (!image || Number(image.productId) !== Number(task.productId) || !sameVariantScope || image.reviewStatus !== "APPROVED" || !task.sourceContentHash || currentSourceHash !== task.sourceContentHash) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر اعتماد المهمّة",
            why: "صورة المصدر التي بُنيت عليها المهمّة تغيّرت أو سُحب اعتمادها، فلا يصحّ استبدالها بناتج مهمّةٍ قديمة",
            doThis: "ارفض المهمّة بسببٍ مكتوب، وأسنِد مهمّةً جديدةً على صورة المصدر الحالية",
          }),
        });
      }
      imageId = Number(image.id);
      if (requestedSetAsPrimary) {
        const scope = and(
          eq(productImages.productId, task.productId),
          task.variantId == null ? isNull(productImages.variantId) : eq(productImages.variantId, task.variantId),
        );
        await tx.update(productImages).set({ isPrimary: false }).where(scope);
        await tx.update(productImages).set({ isPrimary: true }).where(eq(productImages.id, imageId));
      }
    } else {
      const replaceTarget =
        replaceImageId != null
          ? await resolveReplaceTargetTx(tx, {
              replaceImageId,
              productId: Number(task.productId),
              variantId: task.variantId == null ? null : Number(task.variantId),
            })
          : null;
      const scope = and(
        eq(productImages.productId, task.productId),
        task.variantId == null ? isNull(productImages.variantId) : eq(productImages.variantId, task.variantId),
      );
      const existingImages = await tx
        .select({
          id: productImages.id,
          isPrimary: productImages.isPrimary,
          sortOrder: productImages.sortOrder,
          publishedStudioJobId: productImages.publishedStudioJobId,
        })
        .from(productImages)
        .where(scope)
        .for("update");
      const remainingImages = replaceTarget
        ? existingImages.filter((img) => Number(img.id) !== Number(replaceTarget.id))
        : existingImages;
      const publishedJobIds = remainingImages
        .map((image) => image.publishedStudioJobId)
        .filter((id): id is number => id != null);
      const publishedJobs = publishedJobIds.length
        ? await tx
            .select({
              id: productImageJobs.id,
              campaignId: productImageJobs.campaignId,
              templateVersion: productImageJobs.templateVersion,
            })
            .from(productImageJobs)
            .where(inArray(productImageJobs.id, publishedJobIds))
        : [];
      const jobMetaById = new Map(
        publishedJobs.map((job) => [
          Number(job.id),
          { campaignId: job.campaignId, templateVersion: job.templateVersion },
        ]),
      );
      const quickCohortId =
        task.campaignId == null && task.templateVersion != null && Number(task.templateVersion) < 0
          ? Number(task.templateVersion)
          : null;
      const sameCampaign = task.campaignId != null
        ? remainingImages.filter(
            (image) =>
              image.publishedStudioJobId != null &&
              jobMetaById.get(Number(image.publishedStudioJobId))?.campaignId === task.campaignId,
          )
        : quickCohortId != null
          ? remainingImages.filter(
              (image) =>
                image.publishedStudioJobId != null &&
                jobMetaById.get(Number(image.publishedStudioJobId))?.campaignId == null &&
                Number(jobMetaById.get(Number(image.publishedStudioJobId))?.templateVersion) === quickCohortId,
            )
          : [];
      const outsideCampaign = remainingImages.filter((image) => !sameCampaign.some((own) => Number(own.id) === Number(image.id)));
      const outsidePrimary = outsideCampaign.some((image) => image.isPrimary);
      const sameCampaignPrimaryIds = sameCampaign.filter((image) => image.isPrimary).map((image) => Number(image.id));
      let activeSlot = Math.max(1, Number(task.activeSlot ?? 1));
      if (quickCohortId != null) {
        const cohortJobs = await tx
          .select({ id: productImageJobs.id })
          .from(productImageJobs)
          .where(
            and(
              eq(productImageJobs.productId, task.productId),
              task.variantId == null ? isNull(productImageJobs.variantId) : eq(productImageJobs.variantId, task.variantId),
              isNull(productImageJobs.campaignId),
              eq(productImageJobs.templateVersion, quickCohortId),
            ),
          )
          .orderBy(asc(productImageJobs.id));
        const cohortIdx = cohortJobs.findIndex((j) => Number(j.id) === Number(task.id));
        if (cohortIdx >= 0) {
          activeSlot = cohortIdx + 1;
        }
      }
      const baseSortOrder = outsideCampaign.reduce(
        (max, image) => Math.max(max, Number(image.sortOrder ?? 0)),
        -1,
      ) + 1;
      const nextSortOrder = replaceTarget ? Number(replaceTarget.sortOrder ?? 0) : baseSortOrder + activeSlot - 1;
      if (replaceTarget) {
        await tx.delete(productImages).where(eq(productImages.id, replaceTarget.id));
        replacedImageId = Number(replaceTarget.id);
      }
      const replacePreservesPrimary = Boolean(replaceTarget?.isPrimary) || requestedSetAsPrimary;
      if (replacePreservesPrimary) {
        const otherPrimaries = remainingImages.filter((image) => image.isPrimary).map((image) => Number(image.id));
        if (otherPrimaries.length > 0) {
          await tx.update(productImages).set({ isPrimary: false }).where(inArray(productImages.id, otherPrimaries));
        }
      } else if (sameCampaignPrimaryIds.length && (outsidePrimary || activeSlot === 1)) {
        await tx
          .update(productImages)
          .set({ isPrimary: false })
          .where(inArray(productImages.id, sameCampaignPrimaryIds));
      }
      const shouldBePrimary =
        replacePreservesPrimary || (!outsidePrimary && (activeSlot === 1 || sameCampaignPrimaryIds.length === 0));
      const [created] = await tx
        .insert(productImages)
        .values({
          productId: task.productId,
          variantId: task.variantId,
          url: "stored-object",
          isPrimary: shouldBePrimary,
          sortOrder: nextSortOrder,
          reviewStatus: "APPROVED",
          origin: task.mode === "AI" ? "STUDIO_AI" : task.mode === "PRO" ? "STUDIO_PRO" : "STUDIO_FREE",
        })
        .$returningId();
      imageId = Number(created.id);
    }
    const imageUrl = await publishedImageUrl(imageId, task.processedContentHash);
    await tx
      .update(productImages)
      .set({
        url: imageUrl,
        objectKey: task.processedObjectKey,
        originalKey: null,
        contentHash: task.processedContentHash,
        mime: task.processedMime,
        width: task.processedWidth,
        height: task.processedHeight,
        bytes: task.processedBytes,
        thumbDataUrl: thumbnail.dataUrl,
        reviewStatus: "APPROVED",
        origin: task.mode === "AI" ? "STUDIO_AI" : task.mode === "PRO" ? "STUDIO_PRO" : "STUDIO_FREE",
        publishedStudioJobId: taskId,
        migratedAt: new Date(),
      })
      .where(eq(productImages.id, imageId));

    const combinedDescription = [task.proposedDescription?.trim(), task.proposedMarketingCopy?.trim()].filter(Boolean).join("\n\n");
    const productPatch: { name?: string; description?: string | null } = {};
    if (actuallyChangesName) productPatch.name = task.proposedName!.trim();
    if (actuallyChangesDesc || actuallyChangesCopy) productPatch.description = combinedDescription || null;
    if (Object.keys(productPatch).length) await tx.update(products).set(productPatch).where(eq(products.id, task.productId));

    await tx
      .update(productImageJobs)
      .set({
        sourceImageId: imageId,
        ...(isRawOriginalKey(task.originalObjectKey) ? { originalObjectKey: null } : {}),
        status: "APPROVED",
        reviewedBy: actor.userId,
        reviewedAt: new Date(),
        rejectionReason: null,
        activeSlot: null,
        processedUrl: null,
        proposedName: discardUntrustedContent ? null : task.proposedName,
        proposedDescription: discardUntrustedContent ? null : task.proposedDescription,
        proposedMarketingCopy: discardUntrustedContent ? null : task.proposedMarketingCopy,
        revision: sql`${productImageJobs.revision} + 1`,
      })
      .where(eq(productImageJobs.id, taskId));
    await writeStudioAuditTx(tx, 
      auditValues(actor, "productStudio.approve", taskId, {
        productId: task.productId,
        imageId,
        replacedImageId,
        processedHash: task.processedContentHash,
        thumbnailHash: thumbnail.hash,
        contentUpdated: Object.keys(productPatch).length > 0,
        untrustedContentDiscarded: discardUntrustedContent,
      }),
    );
    await recordAdminOverride(tx, actor, taskId, "approve", overrideReason, task.assignedTo);
    invalidateProductStudioCaches(Number((actor as { companyId?: number | null }).companyId ?? 1) || 1, [Number(task.productId)]);
    // إشعار الاعتماد للمصوّر — دورةٌ مغلقةٌ لسلسلة الإشعارات (أُسنِد/رُفض/اعتُمد).
    // قبله كان المصوّر يعرف الاعتماد بتحديث «السجلّ» يدوياً — احتكاكٌ مجانيّ لصمت الخادم.
    const assigneeRole = task.assignedTo == null
      ? null
      : (await tx.select({ role: users.role }).from(users).where(eq(users.id, task.assignedTo)).limit(1))[0]?.role ?? null;
    return {
      response: expectedRevision === undefined ? { imageId } : { imageId, revision: nextRevision(task) },
      assignedTo: task.assignedTo,
      revision: nextRevision(task),
      assigneeRole,
      productName: product.name ?? null,
      productId: Number(task.productId),
    };
  }).then(async (out) => {
    if (out.assignedTo != null) {
      await notifyStudioApproval(taskId, Number(out.assignedTo), out.revision, out.assigneeRole, out.productName);
    }
    // هوك «الهجين»: بعد اعتماد صورة استوديو، ولّد مسودّة محتوى بصريّاً تلقائياً في الخلفية.
    // fire-and-forget بحقّ: لا await ⇒ لا يُبطئ ردّ الاستوديو، ولا خطأٌ فيه يُفشِل الاعتماد
    // (اعتماد الصورة نفسه قد التزم في DB). الفشل يُسجَّل بمستوى info/warn — الزرّ اليدويّ يبقى
    // البديل النهائيّ للحالات التي يتجاوز فيها الحدّ اليوميّ أو يفشل التحقّق.
    setImmediate(() => {
      void generateAndSaveContentDraftForProduct(out.productId, {
        userId: actor.userId,
        branchId: actor.branchId ?? null,
      })
        .then((outcome) => {
          if (outcome.draftId) {
            logger.info(
              { productId: out.productId, draftId: outcome.draftId, taskId },
              "auto content draft created after studio approval",
            );
          } else {
            logger.info(
              { productId: out.productId, taskId, reason: outcome.reason, detail: "detail" in outcome ? outcome.detail : undefined },
              "auto content draft skipped",
            );
          }
        })
        .catch((err) => {
          logger.warn({ err, productId: out.productId, taskId }, "auto content draft crashed unexpectedly");
        });
    });
    return out.response;
  });
}

export async function rejectStudioTask(actor: ProductStudioActor, taskId: number, reason: string, adminOverrideReason?: string | null, expectedRevision?: number) {
  assertStudioOperationBinding(actor, "productStudio.reject");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إسناد ومراجعة واعتماد مهام التصوير تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية لحسابك" }) });
  const cleanReason = reason.trim();
  if (cleanReason.length < 5)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر رفض المهمّة",
        why: "سبب الرفض أقصر من 5 أحرف، والمصوّر يبني إعادة العمل على هذا السبب وحده",
        doThis: "اكتب في حقل السبب ما ينقص الصورة تحديداً (الإضاءة أو الخلفية أو الزاوية) ثمّ أعد الرفض",
      }),
    });
  const result = await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.reject");
    const task = await lockTask(tx, taskId);
    assertExpectedRevision(task, expectedRevision);
    assertTaskAccess(actor, task, true);
    if (task.status !== "PENDING_REVIEW")
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر رفض المهمّة",
          why: "المهمّة لم تعد بانتظار المراجعة — بتّ فيها مديرٌ آخر أو أُلغيت بعد فتحك الشاشة",
          doThis: "حدّث لوحة المراجعة لتقرأ حالتها الراهنة، وانتقل إلى المهمّة التالية",
        }),
      });
    const overrideReason = assertIndependentReviewer(actor, task, adminOverrideReason);
    await tx
      .update(productImageJobs)
      .set({
        status: "REJECTED",
        processedUrl: null,
        // مفاتيحُ المخزن للمرشّح المرفوض تُفرَّغ كما تُفرَّغ في الإلغاء — دفعُ إعادة الإرسال
        // ستضع كائناً جديداً (المفاتيح موجَّهةٌ بالمحتوى)، فحفظُ القديم لا فائدةَ تشغيليّة له.
        // الأثر الجنائيّ باقٍ في `auditLogs.productStudio.reject` بمفاتيحه، وسبب الرفض
        // يبقى في الصفّ ذاته. غياب هذا الحقل كان يمنع سعاة R2 من استرداد المرشّحات المرفوضة أبداً.
        processedObjectKey: null,
        processedContentHash: null,
        processedMime: null,
        processedBytes: null,
        processedWidth: null,
        processedHeight: null,
        reviewedBy: actor.userId,
        reviewedAt: new Date(),
        rejectionReason: cleanReason,
        activeSlot: task.activeSlot,
        revision: sql`${productImageJobs.revision} + 1`,
      })
      .where(eq(productImageJobs.id, taskId));
    await writeStudioAuditTx(tx, 
      auditValues(actor, "productStudio.reject", taskId, {
        reason: cleanReason,
      }),
    );
    await recordAdminOverride(tx, actor, taskId, "reject", overrideReason, task.assignedTo);
    const assigneeRole = task.assignedTo == null
      ? null
      : (await tx.select({ role: users.role }).from(users)
          .where(eq(users.id, task.assignedTo)).limit(1))[0]?.role ?? null;
    return {
      response: expectedRevision === undefined ? { ok: true as const } : { ok: true as const, revision: nextRevision(task) },
      assignedTo: task.assignedTo,
      revision: nextRevision(task),
      assigneeRole,
    };
  });
  if (result.assignedTo != null) {
    await notifyStudioRejection(taskId, Number(result.assignedTo), result.revision, result.assigneeRole);
  }
  return result.response;
}

/** الحالات التي يجوز إلغاؤها: عملٌ لم يُنشَر بعد. المعتمدة لها مسارها الخاصّ (استرجاع الأصل). */
const CANCELLABLE_STUDIO_STATUSES: StudioStatus[] = ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"];

/**
 * إلغاء مهمة استوديو واحدة بقرار مدير موثَّق.
 *
 * كان توليدُ الحملة قادراً على إنشاء آلاف المهام بلا أيّ مسار تراجع: لا إجراء إلغاء في الراوتر،
 * ولا إلغاءُ الحملة يمسّ مهامها. فتبقى في الطابور وفي المؤشّرات وفي إشعارات التأخّر أبداً،
 * ويبقى المنتج محجوزاً خلفها.
 */
export async function cancelStudioTask(actor: ProductStudioActor, input: { taskId: number; reason: string; expectedRevision?: number }) {
  assertStudioOperationBinding(actor, "productStudio.cancel");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إسناد ومراجعة واعتماد مهام التصوير تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية لحسابك" }) });
  const cleanReason = input.reason.trim();
  if (cleanReason.length < 5)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إلغاء المهمّة",
        why: "سبب الإلغاء أقصر من 5 أحرف، والإلغاء قرارٌ يبقى في سجلّ التدقيق بسببه",
        doThis: "اكتب سبب الإلغاء في حقل السبب بخمسة أحرفٍ فأكثر ثمّ أعد الإلغاء",
      }),
    });
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.cancel");
    const task = await lockTask(tx, input.taskId);
    assertExpectedRevision(task, input.expectedRevision);
    assertTaskAccess(actor, task, true);
    if (task.status === "APPROVED")
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر إلغاء المهمّة",
          why: "المهمّة معتمَدةٌ وصورتها منشورةٌ على المنتج، والإلغاء لا يسحب صورةً نُشرت",
          doThis: "اضغط «استرجاع الأصل» على المهمّة لتعود صورة المنتج إلى أصلها قبل المعالجة",
        }),
      });
    if (!CANCELLABLE_STUDIO_STATUSES.includes(task.status))
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر إلغاء المهمّة",
          why: "المهمّة في حالةٍ نهائية (ملغاةٌ سلفاً أو فاشلة)، ولا يُلغى ما أُغلق",
          doThis: "حدّث لوحة المهامّ لتقرأ حالتها، وأنشئ مهمّةً جديدةً لهذا المنتج إن كان يحتاج صورة",
        }),
      });
    await tx
      .update(productImageJobs)
      .set(cancelledTaskFields(actor, cleanReason, new Date()))
      .where(eq(productImageJobs.id, input.taskId));
    await writeStudioAuditTx(tx, 
      auditValues(actor, "productStudio.cancel", input.taskId, {
        reason: cleanReason,
        previousStatus: task.status,
        previousAssignee: task.assignedTo,
        campaignId: task.campaignId == null ? null : Number(task.campaignId),
      }),
    );
    return input.expectedRevision === undefined ? { ok: true as const } : { ok: true as const, revision: nextRevision(task) };
  });
}

export async function bulkCancelStudioBacklog(actor: ProductStudioActor, input: { campaignId: number; reason: string; cascadeAssigned?: boolean }) {
  assertStudioOperationBinding(actor, "productStudio.cancelCampaignBacklog");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إسناد ومراجعة واعتماد مهام التصوير تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية لحسابك" }) });
  const cleanReason = input.reason.trim();
  if (cleanReason.length < 5)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إلغاء طابور الحملة",
        why: "سبب الإلغاء أقصر من 5 أحرف، وإلغاء دفعةٍ كاملة يبقى في سجلّ التدقيق بسببه",
        doThis: "اكتب سبب إلغاء الطابور في حقل السبب بخمسة أحرفٍ فأكثر ثمّ أعد التنفيذ",
      }),
    });
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.cancelCampaignBacklog");
    const campaign = (await tx.select().from(productStudioCampaigns).where(eq(productStudioCampaigns.id, input.campaignId)).limit(1))[0];
    if (!campaign)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء طابور الحملة",
          why: "لا حملة بهذا الرقم — حُذفت بعد فتحك الشاشة",
          doThis: "حدّث لوحة الحملات واختر الحملة من جديد",
        }),
      });
    assertCampaignAccess(actor, campaign);
    return cancelCampaignQueuedTasksInTx(tx, actor, campaign, cleanReason, input.cascadeAssigned === true ? "productStudio.campaign.cancelBacklog.cascade" : "productStudio.campaign.cancelBacklog", { cascadeAssigned: input.cascadeAssigned === true });
  });
}

export async function revertStudioTask(actor: ProductStudioActor, taskId: number, expectedRevision?: number) {
  assertStudioOperationBinding(actor, "productStudio.revert");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إسناد ومراجعة واعتماد مهام التصوير تتطلب صلاحية مدير", doThis: "اطلب من مدير الفرع تنفيذ الإجراء أو تفويض الصلاحية لحسابك" }) });
  assertStoragePolicy();
  const snapshot = (
    await requireDb()
      .select({
        assignedTo: productImageJobs.assignedTo,
        branchId: productImageJobs.branchId,
        status: productImageJobs.status,
        originalObjectKey: productImageJobs.originalObjectKey,
        sourceContentHash: productImageJobs.sourceContentHash,
        originalMime: productImageJobs.originalMime,
        revision: productImageJobs.revision,
      })
      .from(productImageJobs)
      .where(eq(productImageJobs.id, taskId))
      .limit(1)
  )[0];
  if (!snapshot) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "نسخة الصورة السابقة غير موجودة", why: "تعذّر العثور على اللقطة المطلوب استرجاعها", doThis: "حدّث سجل نسخ صور المادة واختر نسخة متاحة" }) });
  assertExpectedRevision(snapshot, expectedRevision);
  assertTaskAccess(actor, snapshot, true);
  if (snapshot.status !== "APPROVED" || !snapshot.originalObjectKey || isRawOriginalKey(snapshot.originalObjectKey) || !snapshot.sourceContentHash || !snapshot.originalMime) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر استرجاع الصورة الأصلية",
        why: "المهمّة ليست معتمَدةً أو لا تحمل لقطةً كاملةً للأصل، ولا يُسترجَع أصلٌ غير محفوظ",
        doThis: "أسنِد مهمّةً جديدةً على المنتج ليُلتقط له أصلٌ جديد بدل الاسترجاع",
      }),
    });
  }
  const originalStream = await getImageStore().getStream(snapshot.originalObjectKey);
  if (!originalStream)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر استرجاع الصورة الأصلية",
        why: "ملفّ الأصل غير موجودٍ في مخزن الصور رغم بقاء سجلّه على المهمّة",
        doThis: "أسنِد مهمّةً جديدةً على المنتج ليُلتقط أصلٌ جديد، وأبلغ الإدارة إن تكرّر على أكثر من مهمّة",
      }),
    });
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of originalStream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > MAX_PREVIEW_BYTES) {
      originalStream.destroy(new imageStoreModule.ImageStoreClientAbortError());
      throw new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: appErrorMessage({ what: "حجم الصورة المرفوعة كبير جداً", why: "تجاوز ملف الصورة الحد الأقصى المسموح به للرفع", doThis: "اختر ملف صورة أصغر حجماً ثم أعد المحاولة" }) });
    }
    chunks.push(bytes);
  }
  const originalBytes = Buffer.concat(chunks);
  if (contentHash(originalBytes) !== snapshot.sourceContentHash) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر استرجاع الصورة الأصلية",
        why: "بصمة الملفّ المقروء من المخزن لا تطابق البصمة المسجَّلة على المهمّة — تغيّر محتواه",
        doThis: "أبلغ الإدارة بأنّ أصل هذه المهمّة تغيّر في المخزن، وأسنِد مهمّةً جديدةً للمنتج بدل الاسترجاع",
      }),
    });
  }
  const publishedOriginalKey = objectKeyFor(snapshot.sourceContentHash, snapshot.originalMime, studioObjectPrefix("candidate"));
  await stageStudioObject(publishedOriginalKey);
  await getImageStore().put(publishedOriginalKey, originalBytes, snapshot.originalMime);
  const originalDimensions = parseImageDimensions(originalBytes, snapshot.originalMime);
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.revert");
    const task = await lockTask(tx, taskId);
    assertExpectedRevision(task, expectedRevision);
    assertTaskAccess(actor, task, true);
    if (task.status !== "APPROVED" || !task.sourceImageId || !task.originalObjectKey || isRawOriginalKey(task.originalObjectKey) || !task.sourceContentHash || !task.originalMime) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر استرجاع الصورة الأصلية",
          why: "تغيّرت المهمّة أثناء الاسترجاع فلم تعد معتمَدةً أو فُقدت لقطة أصلها",
          doThis: "حدّث الشاشة لتقرأ حالة المهمّة، وأسنِد مهمّةً جديدةً على المنتج إن لزم",
        }),
      });
    }
    const image = (
      await tx
        .select({
          id: productImages.id,
          productId: productImages.productId,
          contentHash: productImages.contentHash,
          reviewStatus: productImages.reviewStatus,
          publishedStudioJobId: productImages.publishedStudioJobId,
        })
        .from(productImages)
        .where(eq(productImages.id, task.sourceImageId))
        .limit(1)
        .for("update")
    )[0];
    if (!image || Number(image.productId) !== Number(task.productId) || image.reviewStatus !== "APPROVED" || Number(image.publishedStudioJobId) !== taskId || image.contentHash !== task.processedContentHash) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر استرجاع الصورة الأصلية",
          why: "صورة المنتج نُشرت من مهمّةٍ أحدث بعد هذه، واسترجاع القديمة يطمس الأحدث",
          doThis: "افتح المهمّة الأحدث على المنتج واسترجع أصلها منها إن أردتَ إعادة الصورة السابقة",
        }),
      });
    }
    await tx
      .update(productImages)
      .set({
        url: await publishedImageUrl(Number(image.id), task.sourceContentHash),
        objectKey: publishedOriginalKey,
        originalKey: null,
        contentHash: task.sourceContentHash,
        thumbDataUrl: null,
        mime: task.originalMime,
        width: originalDimensions?.width ?? null,
        height: originalDimensions?.height ?? null,
        bytes: originalBytes.length,
        reviewStatus: "APPROVED",
        origin: "ORIGINAL",
        publishedStudioJobId: null,
      })
      .where(eq(productImages.id, image.id));
    await tx
      .update(productImageJobs)
      .set({
        status: "REVERTED",
        reviewedBy: actor.userId,
        reviewedAt: new Date(),
        activeSlot: null,
        revision: sql`${productImageJobs.revision} + 1`,
      })
      .where(eq(productImageJobs.id, taskId));
    await tx.update(productImageObjectStaging).set({ state: "REFERENCED", referencedAt: new Date() }).where(eq(productImageObjectStaging.objectKey, publishedOriginalKey));
    await writeStudioAuditTx(tx, 
      auditValues(actor, "productStudio.revert", taskId, {
        productId: task.productId,
        imageId: image.id,
        originalHash: task.sourceContentHash,
      }),
    );
    return expectedRevision === undefined ? { imageId: Number(image.id) } : { imageId: Number(image.id), revision: nextRevision(task) };
  });
}

/**
 * اعتماد جماعي لمهام استوديو الصور وتثبيتها ونشرها وتحديث الكاش عبر الأنظمة
 */
export async function bulkApproveStudioTasks(
  actor: ProductStudioActor,
  input: {
    taskIds: number[];
    primaryTaskIds?: number[];
    adminOverrideReason?: string | null;
  },
): Promise<{ approvedCount: number; taskIds: number[] }> {
  assertStudioOperationBinding(actor, "productStudio.bulkApproveStudioTasks");
  if (!isManager(actor)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تنفيذ الاعتماد الجماعي",
        why: "صلاحية اعتماد مهام الاستوديو مخصصة للمدير أو الإدارة فقط",
        doThis: "اطلب من مدير النظام منحك صلاحية الاعتماد",
      }),
    });
  }

  const cleanTaskIds = Array.from(new Set(input.taskIds.map(Number))).filter(
    (id) => Number.isFinite(id) && id > 0,
  );
  if (cleanTaskIds.length === 0) {
    return { approvedCount: 0, taskIds: [] };
  }

  const companyId = 1;

  return await withStudioTx(async (tx) => {
    const tasks = await tx
      .select({
        id: productImageJobs.id,
        productId: productImageJobs.productId,
        variantId: productImageJobs.variantId,
        campaignId: productImageJobs.campaignId,
        branchId: productImageJobs.branchId,
        sourceImageId: productImageJobs.sourceImageId,
        processedObjectKey: productImageJobs.processedObjectKey,
        originalObjectKey: productImageJobs.originalObjectKey,
        processedContentHash: productImageJobs.processedContentHash,
        processedMime: productImageJobs.processedMime,
        processedBytes: productImageJobs.processedBytes,
        processedWidth: productImageJobs.processedWidth,
        processedHeight: productImageJobs.processedHeight,
        processedUrl: productImageJobs.processedUrl,
        mode: productImageJobs.mode,
        status: productImageJobs.status,
        assignedTo: productImageJobs.assignedTo,
        submittedBy: productImageJobs.submittedBy,
        activeSlot: productImageJobs.activeSlot,
        revision: productImageJobs.revision,
      })
      .from(productImageJobs)
      .where(inArray(productImageJobs.id, cleanTaskIds))
      .for("update");

    const primaryTaskIdSet = new Set(
      (input.primaryTaskIds ?? []).map(Number).filter((id) => Number.isFinite(id) && id > 0),
    );
    const approvedTaskIds: number[] = [];
    const affectedProductIds = new Set<number>();

    for (const task of tasks) {
      assertTaskAccess(actor, task, true);
    }

    for (const task of tasks) {
      if (task.status !== "PENDING_REVIEW") {
        continue;
      }
      const overrideReason = assertIndependentReviewer(
        actor,
        { assignedTo: task.assignedTo ?? null, submittedBy: task.submittedBy ?? null },
        input.adminOverrideReason,
      );
      if (
        !task.productId ||
        !task.processedObjectKey ||
        !task.processedContentHash ||
        !task.processedMime ||
        !task.processedUrl
      ) {
        continue;
      }
      const thumbnail = decodeStudioThumbnail(task.processedUrl, {
        width: task.processedWidth,
        height: task.processedHeight,
      });

      const taskId = Number(task.id);
      const productId = Number(task.productId);
      const variantId = task.variantId == null ? null : Number(task.variantId);
      affectedProductIds.add(productId);

      const existingApprovedImages = await tx
        .select({
          id: productImages.id,
          isPrimary: productImages.isPrimary,
          sortOrder: productImages.sortOrder,
        })
        .from(productImages)
        .where(
          and(
            eq(productImages.productId, productId),
            variantId == null ? isNull(productImages.variantId) : eq(productImages.variantId, variantId),
            eq(productImages.reviewStatus, "APPROVED"),
          ),
        )
        .for("update");

      const hasApprovedPrimary = existingApprovedImages.some((img) => img.isPrimary);
      const shouldBePrimary = primaryTaskIdSet.has(taskId) || !hasApprovedPrimary;

      if (shouldBePrimary && hasApprovedPrimary) {
        const prevPrimaryIds = existingApprovedImages
          .filter((img) => img.isPrimary && Number(img.id) !== Number(task.sourceImageId ?? 0))
          .map((img) => Number(img.id));
        if (prevPrimaryIds.length > 0) {
          await tx
            .update(productImages)
            .set({ isPrimary: false })
            .where(inArray(productImages.id, prevPrimaryIds));
        }
      }

      const maxSortOrder = existingApprovedImages.reduce(
        (max, img) => Math.max(max, Number(img.sortOrder ?? 0)),
        0,
      );
      const nextSortOrder = maxSortOrder + 1;

      const origin =
        task.mode === "AI"
          ? "STUDIO_AI"
          : task.mode === "PRO" || task.mode === "CUT"
            ? "STUDIO_PRO"
            : "STUDIO_FREE";

      let imageId: number;
      const contentHashVal = task.processedContentHash ?? shortHash(`approved-${taskId}`);

      if (task.sourceImageId) {
        imageId = Number(task.sourceImageId);
        const publishedUrl = await publishedImageUrl(imageId, contentHashVal);

        await tx
          .update(productImages)
          .set({
            url: publishedUrl,
            objectKey: task.processedObjectKey ?? undefined,
            originalKey: null,
            contentHash: contentHashVal,
            thumbDataUrl: thumbnail.dataUrl,
            mime: task.processedMime ?? undefined,
            width: task.processedWidth ?? undefined,
            height: task.processedHeight ?? undefined,
            bytes: task.processedBytes ?? undefined,
            reviewStatus: "APPROVED",
            isPrimary: shouldBePrimary ? true : undefined,
            origin,
            publishedStudioJobId: taskId,
            migratedAt: new Date(),
          })
          .where(eq(productImages.id, imageId));
      } else {
        const [createdImg] = await tx
          .insert(productImages)
          .values({
            productId,
            variantId,
            url: "stored-object",
            isPrimary: shouldBePrimary,
            sortOrder: nextSortOrder,
            objectKey: task.processedObjectKey ?? null,
            originalKey: null,
            contentHash: contentHashVal,
            thumbDataUrl: thumbnail.dataUrl,
            mime: task.processedMime ?? "image/jpeg",
            width: task.processedWidth ?? null,
            height: task.processedHeight ?? null,
            bytes: task.processedBytes ?? null,
            reviewStatus: "APPROVED",
            origin,
            publishedStudioJobId: taskId,
            migratedAt: new Date(),
          })
          .$returningId();

        imageId = Number(createdImg.id);
        const publishedUrl = await publishedImageUrl(imageId, contentHashVal);
        await tx
          .update(productImages)
          .set({ url: publishedUrl })
          .where(eq(productImages.id, imageId));
      }

      await tx
        .update(productImageJobs)
        .set({
          sourceImageId: imageId,
          ...(isRawOriginalKey(task.originalObjectKey) ? { originalObjectKey: null } : {}),
          status: "APPROVED",
          reviewedBy: actor.userId,
          reviewedAt: new Date(),
          rejectionReason: null,
          activeSlot: null,
          processedUrl: null,
          revision: sql`${productImageJobs.revision} + 1`,
        })
        .where(eq(productImageJobs.id, taskId));

      if (task.processedObjectKey) {
        await tx
          .update(productImageObjectStaging)
          .set({ state: "REFERENCED", referencedAt: new Date() })
          .where(eq(productImageObjectStaging.objectKey, task.processedObjectKey));
      }

      await writeStudioAuditTx(tx, {
        userId: actor.userId,
        branchId: actor.branchId,
        action: "productStudio.bulkApprove",
        entityType: "productImageJob",
        entityId: String(taskId),
        newValue: {
          taskId,
          productId,
          imageId,
          isPrimary: shouldBePrimary,
          photographerId: task.assignedTo ?? null,
          approverId: actor.userId,
          adminOverrideReason: overrideReason ?? null,
        },
      });
      await recordAdminOverride(tx, actor, taskId, "bulkApprove", overrideReason, task.assignedTo ?? null);

      approvedTaskIds.push(taskId);
    }

    if (affectedProductIds.size > 0) {
      invalidateProductStudioCaches(Number((actor as { companyId?: number | null }).companyId ?? companyId) || 1, Array.from(affectedProductIds));
    }

    return {
      approvedCount: approvedTaskIds.length,
      taskIds: approvedTaskIds,
    };
  });
}

/**
 * رفض جماعي لمهام استوديو الصور مع الحفاظ الصارم على الصور المعتمدة
 */
export async function bulkRejectStudioTasks(
  actor: ProductStudioActor,
  input: {
    taskIds: number[];
    reason: string;
    adminOverrideReason?: string | null;
  },
): Promise<{ rejectedCount: number; taskIds: number[] }> {
  assertStudioOperationBinding(actor, "productStudio.bulkRejectStudioTasks");
  if (!isManager(actor)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تنفيذ الرفض الجماعي",
        why: "صلاحية رفض مهام الاستوديو مخصصة للمدير أو الإدارة فقط",
        doThis: "اطلب من مدير النظام منحك صلاحية المراجعة",
      }),
    });
  }

  const cleanReason = input.reason?.trim() ?? "";
  if (cleanReason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر رفض المهام",
        why: "سبب الرفض أقصر من 5 أحرف، ويجب توضيح سبب الرفض للمصور",
        doThis: "اكتب سبباً واضحاً لا يقل عن 5 أحرف وأعد المحاولة",
      }),
    });
  }

  const cleanTaskIds = Array.from(new Set(input.taskIds.map(Number))).filter(
    (id) => Number.isFinite(id) && id > 0,
  );
  if (cleanTaskIds.length === 0) {
    return { rejectedCount: 0, taskIds: [] };
  }

  const txResult = await withStudioTx(async (tx) => {
    const tasks = await tx
      .select({
        id: productImageJobs.id,
        productId: productImageJobs.productId,
        branchId: productImageJobs.branchId,
        sourceImageId: productImageJobs.sourceImageId,
        status: productImageJobs.status,
        assignedTo: productImageJobs.assignedTo,
        submittedBy: productImageJobs.submittedBy,
        activeSlot: productImageJobs.activeSlot,
        revision: productImageJobs.revision,
      })
      .from(productImageJobs)
      .where(inArray(productImageJobs.id, cleanTaskIds))
      .for("update");

    for (const task of tasks) {
      assertTaskAccess(actor, task, true);
    }

    const rejectedTaskIds: number[] = [];
    const notifications: Array<{ taskId: number; assigneeId: number; revision: number; assigneeRole: string | null }> = [];

    for (const task of tasks) {
      if (
        task.status !== "PENDING_REVIEW" &&
        task.status !== "IN_PROGRESS" &&
        task.status !== "ASSIGNED"
      ) {
        continue;
      }
      const overrideReason = assertIndependentReviewer(
        actor,
        { assignedTo: task.assignedTo ?? null, submittedBy: task.submittedBy ?? null },
        input.adminOverrideReason,
      );

      const taskId = Number(task.id);

      if (task.sourceImageId) {
        const [linkedImg] = await tx
          .select({
            id: productImages.id,
            reviewStatus: productImages.reviewStatus,
          })
          .from(productImages)
          .where(eq(productImages.id, task.sourceImageId))
          .limit(1)
          .for("update");

        // حماية صارمة: لا مساس بالصور المعتمدة في الكتالوج إطلاقاً
        if (linkedImg && linkedImg.reviewStatus !== "APPROVED") {
          await tx
            .update(productImages)
            .set({ reviewStatus: "REJECTED" })
            .where(eq(productImages.id, linkedImg.id));
        }
      }

      await tx
        .update(productImageJobs)
        .set({
          status: "REJECTED",
          rejectionReason: cleanReason,
          reviewedBy: actor.userId,
          reviewedAt: new Date(),
          activeSlot: null,
          processedUrl: null,
          processedObjectKey: null,
          processedContentHash: null,
          revision: sql`${productImageJobs.revision} + 1`,
        })
        .where(eq(productImageJobs.id, taskId));

      await writeStudioAuditTx(tx, {
        userId: actor.userId,
        branchId: actor.branchId,
        action: "productStudio.bulkReject",
        entityType: "productImageJob",
        entityId: String(taskId),
        newValue: {
          taskId,
          productId: task.productId ? Number(task.productId) : null,
          reason: cleanReason,
          photographerId: task.assignedTo ?? null,
          reviewerId: actor.userId,
          adminOverrideReason: overrideReason ?? null,
        },
      });
      await recordAdminOverride(tx, actor, taskId, "bulkReject", overrideReason, task.assignedTo ?? null);

      if (task.assignedTo != null) {
        const assigneeId = Number(task.assignedTo);
        const assigneeRole =
          (await tx.select({ role: users.role }).from(users).where(eq(users.id, assigneeId)).limit(1))[0]?.role ?? null;
        notifications.push({
          taskId,
          assigneeId,
          revision: Number(task.revision ?? 0) + 1,
          assigneeRole,
        });
      }

      rejectedTaskIds.push(taskId);
    }

    return {
      rejectedCount: rejectedTaskIds.length,
      taskIds: rejectedTaskIds,
      notifications,
    };
  });
  for (const n of txResult.notifications) {
    await notifyStudioRejection(n.taskId, n.assigneeId, n.revision, n.assigneeRole);
  }
  return {
    rejectedCount: txResult.rejectedCount,
    taskIds: txResult.taskIds,
  };
}
