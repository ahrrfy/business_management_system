/**
 * نقطة خدمة الصور (خارج tRPC) — `GET /api/img/...`
 *
 * **لماذا وُجدت (قياسٌ حيّ ١٦/٧):** الصور تُخزَّن data-URL بـbase64 داخل أعمدة MEDIUMTEXT
 * وتُشحَن **داخل ردّ JSON**. فكان ردّ `storefront.banners` العلنيّ **١٫٣٢ م.ب مضغوطاً** في
 * **كل** تحميلٍ للمتجر (٨× حجم حزمة جافاسكربت كلّها = ١٦٩ ك.ب)، وبلا أيّ ترويسة كاش،
 * والـservice worker يضع `/api/*` على NetworkOnly عمداً ⇒ صفر إعادة استعمال.
 *
 * الصورة داخل JSON تُبطل **كل** آليات المتصفّح دفعةً واحدة: لا كاش HTTP (ليست مورداً مستقلاً)،
 * ولا تحميل كسول (الكاروسيل يجلب الخمسة ليعرض واحدة)، ولا تحميل متوازٍ، و+٣٣٪ من base64.
 *
 * **الحل هنا:** المورد يصير رابطاً حقيقياً. الصور **تبقى في القاعدة** (صفر هجرة بيانات، وصفر
 * أثر على النسخ الليلية المشفّرة) لكنها تُخدَم كبايتات مع `immutable` + `ETag`.
 *
 * **مفتاح الإبطال:** الرابط يحمل `v=<hash>` من محتوى الصورة نفسها ⇒ `immutable` آمنة تماماً:
 * تعديل الصورة يُغيّر الرابط فيُجلَب الجديد فوراً، ولا تعديل ⇒ صفر بايت للأبد.
 *
 * **علنيّ بلا مصادقة عمداً:** هذه صور المتجر التي تُعرض لكل زائر (البنرات علنية أصلاً عبر
 * `storefront.banners` بلا كوكي). لا csrfGuard (قراءة GET محضة لا تُغيّر حالة).
 */
import { Router } from "express";
import { publicResourceHandler, withStorefrontContextWork } from "./middleware/storefrontAdmission";
import { createHash } from "node:crypto";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import {
  digitalOfferings,
  digitalProviders,
  productImages,
  products,
  productVariants,
  stocktakeItems,
  storeBanners,
} from "../drizzle/schema";
import { resolvePermissions, type PermissionMap, type RoleKey } from "@shared/permissions";
import { hasOperationPolicy, operationDecision } from "@shared/operationPermissions";
import { authenticateExpressRequest } from "./auth/expressAuth";
import { getSessionContext } from "./auth/session";
import {
  normalizeOwnerAuthority,
  resolveCustomRole,
  type AuthUser,
} from "./context";
import { getDb } from "./db";
import { canCrossBranches } from "./lib/branchAuthority";
import {
  getImageStore,
  ImageStoreClientAbortError,
  isCurrentTenantCandidateKey,
  isImageStoreClientAbortError,
  isImageStoreOperational,
  isImageStoreUnavailableError,
  MAX_PUBLIC_PRODUCT_THUMBNAIL_BYTES,
  MAX_PUBLISHED_PRODUCT_IMAGE_BYTES,
  PUBLIC_PRODUCT_IMAGE_WIDTHS,
  recordImageStorePublicFallback,
  shortHash,
} from "./lib/imageStore";
import { logger } from "./logger";
import { digitalImageHash } from "./services/digitalCards/imageHelpers";
import { resolveKioskDevice } from "./services/kioskDeviceService";
import { inspectStorefrontContext } from "./services/storefrontContextService";
import { findStorefrontCustomizationAssetForStaff } from "./services/storefrontCustomizationAssetService";
import type { Request, Response } from "express";
import type { Readable } from "node:stream";
import type { PublicProductImageWidth } from "./lib/imageStore";
import { resolvePortalIdentity, type PortalIdentity } from "./services/countPortal/identity";

/** سنة كاملة — آمنة لأن الرابط يحمل بصمة المحتوى (تغيّر المحتوى ⇒ تغيّر الرابط). */
const ONE_YEAR = 60 * 60 * 24 * 365;

/** أنواع الصور المسموح خدمتها — قائمة بيضاء صريحة (لا نثق ببادئة data URL القادمة من DB). */
const ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]);
/** المصغّرة شبكة عرض فقط؛ حدها يمنع تحويل عمود DB إلى مسار بديل لصور كاملة كبيرة. */
const MAX_FALLBACK_THUMB_BYTES = 256 * 1024;
/** سقف مشتق العرض العام = عقد submit نفسه؛ أسوأ buffer افتراضي لكل worker = 4 × 900kB = 3.6MB. */
const MAX_PUBLIC_STORED_IMAGE_BYTES = MAX_PUBLISHED_PRODUCT_IMAGE_BYTES;
const MAX_PRIVATE_STORED_IMAGE_BYTES = 25 * 1024 * 1024;

export interface DecodedImage {
  mime: string;
  bytes: Buffer;
}

function todayYmdBaghdad(): string {
  return new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * يطابق سياق المتجر العام من دون استيراد storefrontService: ذلك الاستيراد يصنع دورة مع imageRoute.
 * لا fallback: المتجر نفسه يرفض فرعاً مفقوداً/معطلاً، ومورد الصورة يجب أن يغلق مثله لا أن يكشف
 * بنرات فرع افتراضي بالخطأ.
 */
async function resolvePublicStorefrontBranchId(): Promise<number | null> {
  const db = getDb();
  if (!db) return null;
  const context = await inspectStorefrontContext(db);
  return context.configured && context.branchActive && context.branchId != null
    ? context.branchId
    : null;
}

/**
 * يفكّ data URL إلى (نوع + بايتات). يُعيد null لأيّ شكلٍ غير متوقّع أو نوعٍ خارج القائمة البيضاء
 * — الحماية هنا مقصودة: العمود نصٌّ حرّ في DB، وخدمة `Content-Type` مأخوذاً منه بلا تحقّق تفتح
 * باب XSS (مثلاً `data:text/html`). أيّ شذوذ ⇒ ٤٠٤ لا تخمين.
 */
export function decodeDataUrl(value: string | null | undefined): DecodedImage | null {
  if (!value || typeof value !== "string") return null;
  // [\s\S] بدل العَلَم `s` (dotAll): هدف tsc هنا أقدم من es2018 فيرفضه — والنمط مكافئ تماماً.
  const m = /^data:([a-z0-9.+/-]+);base64,([\s\S]+)$/i.exec(value.trim());
  if (!m) return null;
  const mime = m[1].toLowerCase();
  if (!ALLOWED_MIME.has(mime)) return null;
  try {
    const bytes = Buffer.from(m[2], "base64");
    return bytes.length ? { mime, bytes } : null;
  } catch {
    return null;
  }
}

/** بصمة قصيرة من محتوى الصورة — تُبنى منها `v=` في الرابط و`ETag`. */
export function imageHash(dataUrl: string): string {
  return createHash("sha256").update(dataUrl).digest("hex").slice(0, 16);
}

/** يبني رابط صورة بنر — المصدر الوحيد لشكل الرابط (يستعمله bannerService). */
export function bannerImageUrl(bannerId: number, slot: string, dataUrl: string): string {
  return `/api/img/banner/${bannerId}/${slot}?v=${imageHash(dataUrl)}`;
}

/**
 * يبني رابط صورة منتج — مفتاحه **`productImages.id`** لا `productId`.
 * السبب: `isPrimary` عمودٌ منطقيّ **بلا قيد فرادة** ⇒ يجوز وجود صفَّين رئيسيَّين لمنتجٍ واحد،
 * فرابطٌ مُفتَّح بـproductId يصير غامضاً (الاستعلام يختار صفّاً والنقطة قد تختار غيره) فتُخدَم
 * بايتاتٌ لا تطابق بصمة `v=` ⇒ ينكسر عهد `immutable` بصمت. المعرّف يشير لصفٍّ بعينه ⇒ لا غموض.
 */
export function productImageUrl(
  imageId: number,
  dataUrl: string,
  width?: PublicProductImageWidth,
): string {
  const suffix = width == null ? "" : `&w=${assertPublicProductImageWidth(width)}`;
  return `/api/img/product/${imageId}?v=${imageHash(dataUrl)}${suffix}`;
}

function assertPublicProductImageWidth(value: number): PublicProductImageWidth {
  if (!(PUBLIC_PRODUCT_IMAGE_WIDTHS as readonly number[]).includes(value)) {
    throw new Error("عرض صورة المتجر غير مدعوم");
  }
  return value as PublicProductImageWidth;
}

/** يضيف عقد الحجم فقط لمسارات صور المنتج الداخلية؛ الروابط المستوردة الخارجية تبقى كما هي. */
export function withPublicProductImageWidth(value: string, width: PublicProductImageWidth): string {
  assertPublicProductImageWidth(width);
  if (!/^\/api\/img\/product\/\d+(?:\?|$)/.test(value)) return value;
  const parsed = new URL(value, "http://storefront.local");
  parsed.searchParams.set("w", String(width));
  return `${parsed.pathname}${parsed.search}`;
}

export function parsePublicProductImageWidth(value: unknown): { valid: true; width: PublicProductImageWidth | null } | { valid: false } {
  if (value == null) return { valid: true, width: null };
  if (typeof value !== "string" || !/^(?:320|640|1200)$/.test(value)) return { valid: false };
  return { valid: true, width: Number(value) as PublicProductImageWidth };
}

/**
 * رابط صورة منتجٍ **لكشك المعرض** — مسارٌ منفصل عن العلنيّ عمداً، لا ترفاً:
 *
 * بنر الكشك يعرض `isActive && !isService` **بلا** `showInStore` (قرار المالك ٨/٧: الكشك يعرض
 * الكتالوج كاملاً) ⇒ لو خُدِمت صوره من النقطة العلنية للزم **تليين بوّابتها** حتى تشمل ما أخفاه
 * المالك عن المتجر، فيكفي تخمين عددٍ صحيح لسحبه. الفصل يُبقي العلنيّ **علنياً بحقّ** ويجعل
 * **الرابط نفسه يُعلن جمهوره** ⇒ لا لبس في قابلية تخبئته: هذا `private` وذاك `public`.
 */
export function kioskProductImageUrl(imageId: number, dataUrl: string): string {
  return `/api/img/kiosk-product/${imageId}?v=${imageHash(dataUrl)}`;
}

export type ProtectedProductImageSource = {
  url: string;
  objectKey: string | null;
  contentHash: string | null;
};

/** يبني رابطاً خاصاً خفيفاً لصورة منتج من دون شحن base64 داخل ردّ tRPC. */
function protectedProductImageUrl(
  pathname: string,
  imageId: number,
  source: ProtectedProductImageSource,
): string | null {
  const version = source.objectKey
    ? source.contentHash && /^[0-9a-f]{64}$/i.test(source.contentHash)
      ? shortHash(source.contentHash)
      : null
    : decodeDataUrl(source.url)
      ? imageHash(source.url)
      : null;
  return version ? `/api/img/${pathname}/${imageId}?v=${version}` : null;
}

/** صورة شاشة المخزون/التسوية — تتطلب جلسة مستخدم نظام. */
export function inventoryProductImageUrl(
  imageId: number,
  source: ProtectedProductImageSource,
): string | null {
  return protectedProductImageUrl("inventory-product", imageId, source);
}

/** صورة عامل الجرد — تتطلب هوية صالحة لنفس جلسة الجرد وتتحقق من وجود المادة في نطاقها. */
export function countProductImageUrl(
  sessionCode: string,
  imageId: number,
  source: ProtectedProductImageSource,
): string | null {
  return protectedProductImageUrl(
    `count-product/${encodeURIComponent(sessionCode)}`,
    imageId,
    source,
  );
}

/** رابط مرفق تخصيص طلب المتجر (شعار/معاينة) — محمي بصلاحية قراءة المتجر للموظفين حصراً، بمقاطع مسار نظيفة بلا %2F. */
export function orderCustomizationAssetUrl(assetKey: string): string {
  const encodedPath = assetKey
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/api/img/order-customization/${encodedPath}`;
}

/**
 * دلالة الكاش المشتركة لكل الصور — **موضعٌ واحد عمداً**: البنر والمنتج (وأيّ صورة لاحقة) يجب
 * أن يتشاركوا `immutable`+`ETag`+`nosniff` بالضبط. تكرارها لكل نقطة يجعل انحراف إحداها مسألة وقت.
 *
 * **`visibility` ليس تفصيلاً تجميلياً:** ردٌّ يعتمد على **المصادقة** لا يجوز أن يحمل `public`
 * (تخزّنه ذاكرةٌ وسيطة مشتركة — proxy/CDN — فتقدّمه لمجهولٍ لاحقاً). `private` تُبقي كاش
 * المتصفّح — وهو كلّ ما نحتاجه — وتمنع المشتركة. لذلك تُمرَّر صراحةً لا افتراضاً.
 *
 * **ولا تكفي `private` وحدها (مراجعة Codex، P1):** كاش المتصفّح مُفتَّحٌ بالـ**رابط** لا بالجلسة،
 * و`immutable` تعني «لا تُعِد التحقّق **سنةً**» ⇒ بعد خروج الجهاز أو إبطال كوكيه، طلبٌ لاحقٌ
 * لنفس الرابط من نفس المتصفّح يُخدَم **من الكاش بلا مرورٍ بـ`kioskViewerAllowed`** — فتُعمَّر
 * صلاحيةُ الرؤية بعد انتهاء الجلسة. `Vary: Cookie` يجعل مفتاح الكاش = (الرابط + الكوكي) ⇒
 * تغيّر/زوال الكوكي = مفتاحٌ آخر = **إخفاقُ كاشٍ ⇒ شبكة ⇒ ٤٠١**. والفائدة تبقى: كوكي الجهاز
 * ثابتٌ طوال عمله فتُصاب الصور من الكاش كما هو مقصود.
 *
 * ⚠️ **للعلنيّ فقط `public` بلا `Vary`:** إضافتها هناك تُجزّئ الكاش المشترك بلا مقابل (الردّ لا
 * يعتمد على الكوكي أصلاً) فتُضعف مكسب #212/#213.
 */
function isStudioTempUser(user: { openId?: string | null } | null | undefined): boolean {
  return typeof user?.openId === "string" && user.openId.startsWith("studio-temp:");
}

function staffImageModuleAllowed(
  user: AuthUser,
  operations: readonly string[],
  modules: readonly (keyof PermissionMap)[],
): boolean {
  if (isStudioTempUser(user)) return false;
  if (user.isOwner === true || user.role === "admin") return true;
  if (hasOperationPolicy(user)) {
    return operations.some((op) => operationDecision(user, op).allowed);
  }
  const perms = resolvePermissions(
    user.role as RoleKey,
    (user.permissionsOverride as PermissionMap | null) ?? null,
  );
  return modules.some((m) => (perms[m] ?? "NONE") !== "NONE");
}

function sendImage(
  req: Request,
  res: Response,
  dataUrl: string | null,
  visibility: "public" | "private",
  requestedWidth: PublicProductImageWidth | null = null,
  expectedVersion?: string,
): Response {
  const img = decodeDataUrl(dataUrl);
  if (!img) return res.status(404).end();

  const currentHash = expectedVersion ?? imageHash(dataUrl!);
  const etag = `"${currentHash}"`;
  const isImmutable =
    expectedVersion !== undefined
      ? typeof req.query.v === "string" && req.query.v === currentHash
      : typeof req.query.v !== "string" || req.query.v === currentHash;

  // ترويسات التخبئة **قبل** فحص 304: الردّ ٣٠٤ يجب أن يحمل ما يحمله ٢٠٠ منها (خصوصاً `Vary`)
  // وإلّا حدّث الكاش مُدخَله من ردٍّ لا يصف تجزئته. (RFC 7232 §4.1)
  res.setHeader(
    "Cache-Control",
    isImmutable
      ? `${visibility}, max-age=${ONE_YEAR}, immutable`
      : `${visibility}, max-age=0, must-revalidate`,
  );
  if (visibility === "private") res.setHeader("Vary", "Cookie");
  res.setHeader("ETag", etag);
  if (requestedWidth != null) res.setHeader("X-Image-Variant", "original-fallback");

  // إعادة تحقّق رخيصة للمتصفّحات التي تتجاهل immutable (أو بعد انتهاء السنة).
  if (req.headers["if-none-match"] === etag) return res.status(304).end();

  res.setHeader("Content-Type", img.mime);
  // الصورة ليست مستنداً: نمنع أيّ محاولة تفسيرٍ كـHTML مهما كان المحتوى.
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Content-Length", String(img.bytes.length));
  return res.end(img.bytes);
}

type StoredProductImage = {
  objectKey: string | null;
  contentHash: string | null;
  mime: string | null;
  bytes: number | null;
  width?: number | null;
  height?: number | null;
  thumbDataUrl?: string | null;
};

/** 320 مشتق منشور فعلياً؛ كاشه قصير لأن schema لا يحمل hash مستقلاً للمصغّرة بعد. */
function sendPublicThumbnailVariant(req: Request, res: Response, dataUrl: string | null | undefined): Response | null {
  const img = decodeDataUrl(dataUrl);
  if (!img || img.bytes.length > MAX_PUBLIC_PRODUCT_THUMBNAIL_BYTES) return null;
  const etag = `"${imageHash(dataUrl!)}-w320"`;
  res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=86400");
  res.setHeader("ETag", etag);
  res.setHeader("X-Image-Variant", "320");
  if (req.headers["if-none-match"] === etag) return res.status(304).end();
  res.setHeader("Content-Type", img.mime);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Content-Length", String(img.bytes.length));
  return res.end(img.bytes);
}

/** محاولة واحدة إضافية فقط للأعطال العابرة upstream؛ القاطع/الطابور لا يُعاد ضغطهما. */
export async function readPublicStoredBodyWithRetry(
  read: () => Promise<Buffer | null>,
  signal: AbortSignal,
): Promise<Buffer | null> {
  try {
    return await read();
  } catch (error) {
    if (!isImageStoreUnavailableError(error) || error.reason !== "upstream" || signal.aborted) throw error;
    return read();
  }
}

/**
 * سقوط عرضي عام فقط عند تعثّر R2. لا ETag ولا immutable: لا يجوز تثبيت المصغّرة سنةً مكان
 * المشتق المعتمد. المصدر الوحيد هو thumbDataUrl المنشور في نفس صف الصورة المعتمدة، لا url ولا الأصل.
 */
function sendPublicThumbnailFallback(
  res: Response,
  dataUrl: string | null | undefined,
  varyCookie = false,
): Response | null {
  const img = decodeDataUrl(dataUrl);
  if (!img || img.bytes.length > MAX_FALLBACK_THUMB_BYTES) return null;
  res.removeHeader("ETag");
  res.removeHeader("Content-Length");
  res.setHeader("Cache-Control", varyCookie ? "private, no-store" : "no-store");
  res.setHeader("Pragma", "no-cache");
  if (varyCookie) res.setHeader("Vary", "Cookie");
  res.setHeader("Content-Type", img.mime);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("X-Image-Fallback", "thumbnail");
  res.setHeader("Content-Length", String(img.bytes.length));
  return res.end(img.bytes);
}

function preventCachingStoredImageFailure(res: Response): void {
  res.removeHeader("ETag");
  res.removeHeader("Content-Length");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
}

/**
 * يربط دورة حياة بثّ الكشك باتصال العميل. قطع downstream قبل finish يدمر upstream بلا error
 * فيراه runStream إلغاءً محايداً ويحرر permit؛ النجاح الطبيعي لا يدمر الجسم مبكراً. كل مسار
 * terminal ينظف listeners مرة واحدة حتى لا تتراكم على keep-alive.
 */
export function bindStoredStreamLifecycle(
  req: Request,
  res: Response,
  stream: Readable,
  signal?: AbortSignal,
): boolean {
  let completed = false;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    req.off("aborted", onClientAbort);
    res.off("close", onResponseClose);
    res.off("finish", onResponseFinish);
    stream.off("end", onStreamEnd);
    stream.off("error", onStreamError);
    stream.off("close", onStreamClose);
    signal?.removeEventListener("abort", onSignalAbort);
  };
  const cancelUpstream = () => {
    if (completed) return;
    if (stream.destroyed) {
      cleanup();
      return;
    }
    stream.destroy(new ImageStoreClientAbortError());
  };
  const onClientAbort = () => cancelUpstream();
  const onSignalAbort = () => cancelUpstream();
  const onResponseClose = () => {
    if (!completed) {
      // destroy(error) يطلق error لاحقاً؛ أبقِ listener حتى يستهلك علامة الإلغاء ثم ينظف.
      cancelUpstream();
      return;
    }
    cleanup();
  };
  const onResponseFinish = () => {
    completed = true;
    cleanup();
  };
  const onStreamEnd = () => {
    completed = true;
    cleanup();
  };
  const onStreamError = (error: Error) => {
    cleanup();
    if (isImageStoreClientAbortError(error)) return;
    logger.error({ err: error }, "img: object stream failed");
    if (!res.destroyed) res.destroy(error);
  };
  const onStreamClose = () => {
    cleanup();
    if (!completed && !res.destroyed) {
      const error = Object.assign(new Error("img: object stream closed before end"), { code: "ECONNRESET" });
      logger.error({ err: error }, "img: object stream failed");
      res.destroy(error);
    }
  };

  req.once("aborted", onClientAbort);
  res.once("close", onResponseClose);
  res.once("finish", onResponseFinish);
  stream.once("end", onStreamEnd);
  stream.once("error", onStreamError);
  stream.once("close", onStreamClose);
  signal?.addEventListener("abort", onSignalAbort, { once: true });

  // يغلق سباق disconnect بين بدء GET وربط دورة حياة stream؛ لا pipe إلى response ميتة.
  if (signal?.aborted || req.aborted || res.destroyed) {
    cancelUpstream();
    return false;
  }
  return true;
}

/**
 * يبثّ **المشتق المعتمد فقط** من المخزن الخاص. مفتاح المرشّح لا يصل للعميل ولا توجد نقطة للأصل:
 * صف productImages هو بوابة النشر، ومفتاحه المقبول مقصور دفاعياً على نطاق الشركة وstudio/candidate/. كما تُطابق
 * بصمة الرابط محتوى الصف قبل فتح R2 كي لا يصبح immutable صحيحاً لرابطٍ خاطئ.
 */
async function sendStoredProductImage(
  req: Request,
  res: Response,
  image: StoredProductImage,
  visibility: "public" | "private",
  requestedWidth: PublicProductImageWidth | null = null,
): Promise<Response> {
  const { objectKey, contentHash, mime, bytes } = image;
  if (
    !objectKey || !isCurrentTenantCandidateKey(objectKey) ||
    !contentHash || !/^[0-9a-f]{64}$/i.test(contentHash) ||
    !mime || !ALLOWED_MIME.has(mime.toLowerCase()) ||
    !Number.isSafeInteger(bytes) || bytes == null || bytes <= 0 || bytes > MAX_PRIVATE_STORED_IMAGE_BYTES
  ) return res.status(404).end();

  const version = shortHash(contentHash);
  if (typeof req.query.v !== "string" || req.query.v !== version) return res.status(404).end();
  if (visibility === "public" && requestedWidth === 320) {
    const thumbnail = sendPublicThumbnailVariant(req, res, image.thumbDataUrl);
    if (thumbnail) return thumbnail;
  }
  const etag = `"${version}"`;
  if (req.headers["if-none-match"] === etag) {
    res.setHeader("Cache-Control", `${visibility}, max-age=${ONE_YEAR}, immutable`);
    if (visibility === "private") res.setHeader("Vary", "Cookie");
    res.setHeader("ETag", etag);
    if (visibility === "public" && requestedWidth != null) res.setHeader("X-Image-Variant", "original-fallback");
    return res.status(304).end();
  }

  if (visibility === "public") {
    if (bytes > MAX_PUBLIC_STORED_IMAGE_BYTES) {
      preventCachingStoredImageFailure(res);
      return res.status(500).end();
    }
    let body: Buffer | null;
    const abortController = new AbortController();
    const abortRead = () => abortController.abort();
    const abortOnEarlyClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    req.once("aborted", abortRead);
    res.once("close", abortOnEarlyClose);
    try {
      // لا ترويسة 200 ولا pipe قبل اكتمال الجسم داخل semaphore والقاطع.
      body = await readPublicStoredBodyWithRetry(
        () => getImageStore().getBuffer(objectKey, bytes, { signal: abortController.signal }),
        abortController.signal,
      );
    } catch (error) {
      if (isImageStoreClientAbortError(error)) {
        preventCachingStoredImageFailure(res);
        return res;
      }
      if (!isImageStoreUnavailableError(error)) {
        preventCachingStoredImageFailure(res);
        throw error;
      }
      const fallback = sendPublicThumbnailFallback(res, image.thumbDataUrl);
      if (fallback) {
        recordImageStorePublicFallback();
        logger.warn({ component: "r2_image_store", reason: error.reason }, "img: serving approved thumbnail fallback");
        return fallback;
      }
      preventCachingStoredImageFailure(res);
      return res.status(503).end();
    } finally {
      req.off("aborted", abortRead);
      res.off("close", abortOnEarlyClose);
    }
    if (!body) {
      if (requestedWidth != null) {
        const fallback = sendPublicThumbnailFallback(res, image.thumbDataUrl);
        if (fallback) return fallback;
      }
      preventCachingStoredImageFailure(res);
      return res.status(404).end();
    }
    if (body.length !== bytes || createHash("sha256").update(body).digest("hex") !== contentHash.toLowerCase()) {
      preventCachingStoredImageFailure(res);
      return res.status(500).end();
    }
    res.setHeader("Cache-Control", `public, max-age=${ONE_YEAR}, immutable`);
    res.setHeader("ETag", etag);
    if (requestedWidth != null) res.setHeader("X-Image-Variant", "original-fallback");
    res.setHeader("Content-Type", mime.toLowerCase());
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Length", String(body.length));
    return res.end(body);
  }

  const abortController = new AbortController();
  const abortRead = () => abortController.abort();
  const abortOnEarlyClose = () => {
    if (!res.writableEnded) abortController.abort();
  };
  req.once("aborted", abortRead);
  res.once("close", abortOnEarlyClose);
  try {
    const stream = await getImageStore().getStream(objectKey, { signal: abortController.signal });
    if (abortController.signal.aborted || req.aborted || res.destroyed) {
      stream?.destroy(new ImageStoreClientAbortError());
      return res;
    }
    if (!stream) {
      const fallback = sendPublicThumbnailFallback(res, image.thumbDataUrl, true);
      if (fallback) return fallback;
      preventCachingStoredImageFailure(res);
      return res.status(404).end();
    }
    if (!bindStoredStreamLifecycle(req, res, stream, abortController.signal)) return res;

    res.setHeader("Cache-Control", `private, max-age=${ONE_YEAR}, immutable`);
    res.setHeader("Vary", "Cookie");
    res.setHeader("ETag", etag);
    res.setHeader("Content-Type", mime.toLowerCase());
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    if (bytes != null && Number.isSafeInteger(bytes) && bytes > 0) res.setHeader("Content-Length", String(bytes));
    stream.pipe(res);
    return res;
  } catch (error) {
    if (isImageStoreClientAbortError(error)) return res;
    if (!isImageStoreUnavailableError(error)) {
      preventCachingStoredImageFailure(res);
      throw error;
    }
    const fallback = sendPublicThumbnailFallback(res, image.thumbDataUrl, true);
    if (fallback) return fallback;
    preventCachingStoredImageFailure(res);
    return res.status(503).end();
  } finally {
    req.off("aborted", abortRead);
    res.off("close", abortOnEarlyClose);
  }
}

/**
 * هل للطالب حقّ رؤية كتالوج الكشك؟ **نفس شرط `kioskRead` في kioskRouter حرفياً**: مستخدم نظام
 * مسجَّل **أو** كوكي جهاز كشك. كلا الدالّتين تقرأ `req.headers.cookie` بنفسها ⇒ تُستعمَلان هنا
 * بلا وسيط إضافي، ولا نُعيد تنفيذ منطق المصادقة (تكراره = انحرافه لاحقاً).
 *
 * الكوكي تُرسَل تلقائياً مع طلب `<img>` لأنه **نفس الأصل** ⇒ لا يلزم تعديل الواجهة.
 */
async function kioskViewerStatus(req: Request): Promise<200 | 401 | 403> {
  if ((await resolveKioskDevice(req)) != null) return 200;
  const auth = await authenticateExpressRequest(req);
  if (!auth.ok) return auth.status;
  return staffImageModuleAllowed(
    auth.user,
    ["kiosk.catalog", "kiosk.devices.list", "catalog.list", "catalog.posList"],
    ["products", "pos", "sales", "store"],
  )
    ? 200
    : 403;
}

type BannerImageSlot = { url: string; mobileUrl?: string | null; sortOrder?: number; isActive?: boolean; effectiveFrom?: string | null; effectiveTo?: string | null };

/** يختار الـdata URL المنشور المطلوب من صفّ البنر حسب الفتحة (main-<i> أو mobile أو mobile-<i>). */
function pickSlot(row: { imageUrl: string | null; images: unknown; mobileImageUrl: string | null }, slot: string, today: string): string | null {
  if (slot === "mobile") return row.mobileImageUrl;
  const m = /^(main|mobile)-(\d+)$/.exec(slot);
  if (!m) return null;
  const kind = m[1];
  const idx = Number(m[2]);
  const list = Array.isArray(row.images) ? row.images : [];
  // الصور المتعددة (#203) أوّلاً بترتيب sortOrder — نفس ترتيب listActiveBanners؛ فإن لم تكن
  // مُهيّأة فالصورة الأحادية القديمة (imageUrl / mobileImageUrl) عند الفهرس 0 حصراً.
  if (list.length) {
    const sorted = [...list]
      .filter((x): x is BannerImageSlot => {
        if (!x || typeof x !== "object" || typeof (x as BannerImageSlot).url !== "string") return false;
        const image = x as BannerImageSlot;
        return image.isActive !== false && (!image.effectiveFrom || image.effectiveFrom <= today) && (!image.effectiveTo || image.effectiveTo >= today);
      })
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    if (kind === "mobile") {
      return sorted[idx]?.mobileUrl ?? (sorted.length === 1 && idx === 0 ? row.mobileImageUrl : null);
    }
    return sorted[idx]?.url ?? null;
  }
  if (kind === "mobile") return idx === 0 ? row.mobileImageUrl : null;
  return idx === 0 ? row.imageUrl : null;
}

export function imageRouter(): Router {
  const r = Router();

  r.get("/banner/:id/:slot", publicResourceHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).end();
    const db = getDb();
    if (!db) return res.status(503).end();

    try {
      const today = todayYmdBaghdad();
      const branchId = await resolvePublicStorefrontBranchId();
      if (branchId == null) return res.status(404).end();
      const row = (
        await db
          .select({ imageUrl: storeBanners.imageUrl, images: storeBanners.images, mobileImageUrl: storeBanners.mobileImageUrl })
          .from(storeBanners)
          .where(and(
            eq(storeBanners.id, id),
            eq(storeBanners.isActive, true),
            or(isNull(storeBanners.effectiveFrom), sql`${storeBanners.effectiveFrom} <= ${today}`)!,
            or(isNull(storeBanners.effectiveTo), sql`${storeBanners.effectiveTo} >= ${today}`)!,
            or(isNull(storeBanners.branchId), eq(storeBanners.branchId, branchId))!,
          ))
          .limit(1)
      )[0];
      if (!row) return res.status(404).end();

      return sendImage(req, res, pickSlot(row, String(req.params.slot), today), "public");
    } catch (e) {
      logger.error({ err: e, bannerId: id }, "img: banner fetch failed");
      return res.status(500).end();
    }
  }));

  /**
   * صورة منتج — النقطة **علنية ومجهولة الهوية**، لذا الشرط أدناه ليس تجميلاً:
   *
   * **البوّابة = رؤية المتجر على مستوى المنتج والصورة بالضبط**
   * (`isActive && !isService && showInStore && reviewStatus=APPROVED`)
   * ⇒ صفر توسيعٍ لسطح الكشف: لا تُخدَم إلا صورةُ منتجٍ يعرضه `storefront` أصلاً لكل زائر.
   * `showInStore=false` قرارُ إخفاءٍ صريحٌ من المالك (لوحة hPanel) ⇒ تخطّيه هنا يجعل تخمين
   * عددٍ صحيحٍ كافياً لسحب صور ما أخفاه عمداً.
   *
   * **ولماذا لا نشترط أكثر؟** لا المخزون ولا السعر:
   *  • المخزون — صفحة المنتج تعرض «غير متوفّر» **بصورته** (بخلاف الشبكة التي تشترط `> 0`)
   *    ⇒ اشتراطه هنا يُخفي صورة صفحةٍ تُرسَم فعلاً.
   *  • السعر/الوحدة — شروط **قابلية البيع** (أيّ وحدةٍ تُباع) لا **علنية المنتج**؛ وهي أضيق ⇒
   *    اشتراطها يخاطر بصورةٍ تختفي بلا مقابلٍ أمنيّ (المنتج علنيّ بقرار المالك على أيّ حال).
   *
   * ⚠️ **الكشك (`kioskService`) خارج هذه النقطة عمداً:** بنره يعرض `isActive && !isService`
   * **بلا** `showInStore` ⇒ تغطيتُه هنا تعني تليين البوّابة حتى تشمل ما أخفاه المالك عن المتجر.
   * وهو خلف مصادقة (مستخدم أو كوكي جهاز) بينما هذه النقطة مجهولة ⇒ جمهورٌ مختلف يستحقّ
   * نقطةً واعيةً بمصادقته، لا بوّابةً مُوسَّعة. يبقى الكشك على data URL حتى تُبنى تلك (راجع تقرير الجلسة).
   */
  const servePublicProduct = publicResourceHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).end();
    const requestedWidth = parsePublicProductImageWidth(req.query.w);
    if (!requestedWidth.valid) return res.status(400).end();
    const db = getDb();
    if (!db) return res.status(503).end();

    try {
      const row = (
        await db
          .select({
            url: productImages.url,
            objectKey: productImages.objectKey,
            contentHash: productImages.contentHash,
            mime: productImages.mime,
            bytes: productImages.bytes,
            width: productImages.width,
            height: productImages.height,
            thumbDataUrl: productImages.thumbDataUrl,
          })
          .from(productImages)
          .innerJoin(products, eq(products.id, productImages.productId))
          .where(
            and(
              eq(productImages.id, id),
              eq(productImages.reviewStatus, "APPROVED"),
              eq(products.isActive, true),
              eq(products.isService, false),
              eq(products.showInStore, true),
              eq(productImages.reviewStatus, "APPROVED")
            )
          )
          .limit(1)
      )[0];
      if (!row) return res.status(404).end();

      if (row.objectKey) return await sendStoredProductImage(req, res, row, "public", requestedWidth.width);
      return sendImage(req, res, row.url, "public", requestedWidth.width);
    } catch (e) {
      logger.error({ err: e, productImageId: id }, "img: product image fetch failed");
      return res.status(500).end();
    }
  });

  r.get("/product/:id", servePublicProduct);

  /**
   * صورة تعريف المادة في شاشة المخزون/التسوية. تختلف عن `/product` العلنية: المنتج قد يكون
   * مخفياً من المتجر أو معطلاً لكنه يحمل رصيداً يحتاج تسوية، لذلك البوابة هنا جلسة نظام
   * صالحة لا `showInStore`. الرد private لأن حق الرؤية مستمد من الكوكي.
   */
  r.get("/inventory-product/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).end();
    const db = getDb();
    if (!db) return res.status(503).end();

    try {
      const auth = await authenticateExpressRequest(req);
      if (!auth.ok) return res.status(auth.status).end();
      if (
        !staffImageModuleAllowed(
          auth.user,
          [
            "catalog.list",
            "catalog.get",
            "catalog.posList",
            "inventory.stockStatus",
            "storeAdmin.catalog.list",
            "storeAdmin.orders.detail",
            "productStudio.campaigns.list",
          ],
          ["products", "inventory", "store", "pos", "sales", "purchases", "workorders"],
        )
      ) {
        return res.status(403).end();
      }
      const row = (
        await db
          .select({
            url: productImages.url,
            objectKey: productImages.objectKey,
            contentHash: productImages.contentHash,
            mime: productImages.mime,
            bytes: productImages.bytes,
            thumbDataUrl: productImages.thumbDataUrl,
          })
          .from(productImages)
          .where(
            and(
              eq(productImages.id, id),
              eq(productImages.reviewStatus, "APPROVED"),
            ),
          )
          .limit(1)
      )[0];
      if (!row) return res.status(404).end();
      if (row.objectKey) return await sendStoredProductImage(req, res, row, "private");
      return sendImage(req, res, row.url, "private");
    } catch (e) {
      logger.error({ err: e, productImageId: id }, "img: inventory product image fetch failed");
      return res.status(500).end();
    }
  });

  /**
   * صورة تعريف المادة لعامل الجرد الخارجي/الداخلي. `resolvePortalIdentity` يثبت الكوكي أو
   * تكليف USER، والاستعلام الثاني يثبت أن الصورة تخص متغيّراً داخل **نفس** الجلسة؛ تخمين
   * imageId من عامل PIN لا يكشف صور الكتالوج الخارجة عن نطاقه.
   */
  r.get("/count-product/:sessionCode/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).end();
    const db = getDb();
    if (!db) return res.status(503).end();

    try {
      const { user } = await getSessionContext(req);
      if (isStudioTempUser(user)) return res.status(403).end();
      let identity: PortalIdentity;
      try {
        identity = await resolvePortalIdentity(
          { req, user },
          String(req.params.sessionCode ?? ""),
        );
      } catch {
        return res.status(401).end();
      }

      const row = (
        await db
          .select({
            url: productImages.url,
            objectKey: productImages.objectKey,
            contentHash: productImages.contentHash,
            mime: productImages.mime,
            bytes: productImages.bytes,
            thumbDataUrl: productImages.thumbDataUrl,
          })
          .from(productImages)
          .innerJoin(
            productVariants,
            eq(productVariants.productId, productImages.productId),
          )
          .innerJoin(
            stocktakeItems,
            and(
              eq(stocktakeItems.variantId, productVariants.id),
              eq(stocktakeItems.sessionId, identity.session.id),
            ),
          )
          .where(
            and(
              eq(productImages.id, id),
              eq(productImages.reviewStatus, "APPROVED"),
              or(
                isNull(productImages.variantId),
                eq(productImages.variantId, stocktakeItems.variantId),
              )!,
            ),
          )
          .limit(1)
      )[0];
      if (!row) return res.status(404).end();
      if (row.objectKey) return await sendStoredProductImage(req, res, row, "private");
      return sendImage(req, res, row.url, "private");
    } catch (e) {
      logger.error(
        { err: e, productImageId: id, sessionCode: req.params.sessionCode },
        "img: stocktake product image fetch failed",
      );
      return res.status(500).end();
    }
  });

  /**
   * صورة منتجٍ لكشك المعرض — **خلف مصادقة** (مستخدم نظام أو كوكي جهاز)، بخلاف النقطة العلنية.
   *
   * البوّابة هنا = رؤية **الكشك** (`isActive && !isService`، بلا `showInStore`) لأن بنره يعرض
   * الكتالوج كاملاً بقرار المالك. وهذا بالضبط سبب فصل المسار: توسيعُ العلنيّ ليشمله كان
   * سيكشف صور ما أُخفي عن المتجر لأيّ مجهولٍ يخمّن عدداً.
   *
   * والردّ `private` لا `public`: يعتمد على المصادقة ⇒ لا تخزّنه ذاكرةٌ وسيطة مشتركة.
   */
  r.get("/kiosk-product/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).end();
    const db = getDb();
    if (!db) return res.status(503).end();

    try {
      const viewerStatus = await kioskViewerStatus(req);
      if (viewerStatus !== 200) return res.status(viewerStatus).end();

      const row = (
        await db
          .select({
            url: productImages.url,
            objectKey: productImages.objectKey,
            contentHash: productImages.contentHash,
            mime: productImages.mime,
            bytes: productImages.bytes,
            thumbDataUrl: productImages.thumbDataUrl,
          })
          .from(productImages)
          .innerJoin(products, eq(products.id, productImages.productId))
          .where(and(
            eq(productImages.id, id),
            eq(productImages.reviewStatus, "APPROVED"),
            eq(products.isActive, true),
            eq(products.isService, false),
          ))
          .limit(1)
      )[0];
      if (!row) return res.status(404).end();

      if (row.objectKey) return await sendStoredProductImage(req, res, row, "private");
      return sendImage(req, res, row.url, "private");
    } catch (e) {
      logger.error({ err: e, productImageId: id }, "img: kiosk product image fetch failed");
      return res.status(500).end();
    }
  });

  /**
   * مرفق تخصيص طلب متجر (شعار العميل أو معاينة الإنتاج) — **سريّ وخاصّ بالموظفين المخوّلين بقراءة المتجر**:
   *  - الزائر غير المسجّل ⇒ 401
   *  - الموظف الذي لا يملك صلاحية `store` (مثل `courier` حيث `store === "NONE"`) ⇒ 403
   *  - المرفق يُخدَم من المخزن الخاص مع `Cache-Control: private, no-store` و`X-Content-Type-Options: nosniff`.
   */
  r.get(/^\/order-customization\/.+$/, async (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).end();

    const abortController = new AbortController();
    const abortRead = () => abortController.abort();
    const abortOnEarlyClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    req.once("aborted", abortRead);
    res.once("close", abortOnEarlyClose);

    try {
      const { user: rawUser } = await getSessionContext(req);
      if (!rawUser) {
        preventCachingStoredImageFailure(res);
        return res.status(401).end();
      }

      const user = rawUser as AuthUser;
      if (isStudioTempUser(user)) {
        preventCachingStoredImageFailure(res);
        return res.status(403).end();
      }
      if (user.isOwner) normalizeOwnerAuthority(user);
      else await resolveCustomRole(user);

      let allowOrderAssets = true;
      let allowQuoteAssets = true;
      if (user.isOwner !== true && hasOperationPolicy(user)) {
        allowOrderAssets = operationDecision(user, "storeAdmin.orders.detail").allowed;
        allowQuoteAssets =
          operationDecision(user, "storeAdmin.quoteRequests.list").allowed ||
          operationDecision(user, "storeAdmin.quoteRequests.prepareOfficialQuotation").allowed;
        if (!allowOrderAssets && !allowQuoteAssets) {
          preventCachingStoredImageFailure(res);
          return res.status(403).end();
        }
      } else if (user.role !== "admin") {
        const permissions = resolvePermissions(
          user.role as RoleKey,
          (user.permissionsOverride as PermissionMap | null) ?? null,
        );
        if ((permissions.store ?? "NONE") === "NONE") {
          preventCachingStoredImageFailure(res);
          return res.status(403).end();
        }
      }

      const crossBranch = canCrossBranches(user);
      if (!crossBranch && user.branchId == null) {
        preventCachingStoredImageFailure(res);
        return res.status(403).end();
      }
      const scopedBranchId = crossBranch ? null : Number(user.branchId);

      let identifier = "";
      try {
        identifier = decodeURIComponent(req.path.slice("/order-customization/".length));
      } catch {
        preventCachingStoredImageFailure(res);
        return res.status(400).end();
      }
      const asset = await findStorefrontCustomizationAssetForStaff(identifier, {
        scopedBranchId,
        allowOrderAssets,
        allowQuoteAssets,
      });
      if (!asset) {
        preventCachingStoredImageFailure(res);
        return res.status(404).end();
      }

      if (!isImageStoreOperational()) {
        preventCachingStoredImageFailure(res);
        return res.status(503).end();
      }

      const body = await getImageStore().getBuffer(asset.assetKey, asset.byteLength, {
        signal: abortController.signal,
      });
      if (!body) {
        preventCachingStoredImageFailure(res);
        return res.status(404).end();
      }
      if (
        body.length !== asset.byteLength ||
        createHash("sha256").update(body).digest("hex") !== asset.sha256.toLowerCase()
      ) {
        preventCachingStoredImageFailure(res);
        return res.status(500).end();
      }

      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Vary", "Cookie");
      res.setHeader("Content-Type", asset.mimeType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      res.setHeader("Content-Length", String(body.length));
      return res.end(body);
    } catch (error) {
      if (isImageStoreClientAbortError(error)) return res;
      preventCachingStoredImageFailure(res);
      if (isImageStoreUnavailableError(error)) {
        return res.status(503).end();
      }
      logger.error({ err: error }, "img: order customization asset fetch failed");
      return res.status(500).end();
    } finally {
      req.off("aborted", abortRead);
      res.off("close", abortOnEarlyClose);
    }
  });

  /**
   * شعار المزوّد/المنصة التعليمية — محمي بجلسة موظف (private + Vary: Cookie + immutable بتجدد ?v=hash).
   */
  r.get("/digital-provider/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).end();
    const db = getDb();
    if (!db) return res.status(503).end();
    try {
      const auth = await authenticateExpressRequest(req);
      if (!auth.ok) return res.status(auth.status).end();
      if (
        !staffImageModuleAllowed(
          auth.user,
          [
            "digitalCards.providers.list",
            "digitalCards.offerings.list",
            "digitalCards.pos.listCards",
            "digitalCards.sales.saleDetails",
          ],
          ["digital_cards", "pos", "sales", "reports"],
        )
      ) {
        return res.status(403).end();
      }
      const row = (
        await db
          .select({ logoUrl: digitalProviders.logoUrl })
          .from(digitalProviders)
          .where(eq(digitalProviders.id, id))
          .limit(1)
      )[0];
      const logoUrl = row?.logoUrl?.trim() || null;
      return sendImage(
        req,
        res,
        logoUrl,
        "private",
        null,
        logoUrl ? digitalImageHash(logoUrl) : undefined,
      );
    } catch (e) {
      logger.error({ err: e, digitalProviderId: id }, "img: digital provider image fetch failed");
      return res.status(500).end();
    }
  });

  /**
   * صورة الكارت الرقمي الفعلية: صورة الكارت المخصّصة إن وُجدت، وإلا وراثة شعار المزوّد حيّاً.
   */
  r.get("/digital-offering/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).end();
    const db = getDb();
    if (!db) return res.status(503).end();
    try {
      const auth = await authenticateExpressRequest(req);
      if (!auth.ok) return res.status(auth.status).end();
      if (
        !staffImageModuleAllowed(
          auth.user,
          [
            "digitalCards.offerings.list",
            "digitalCards.providers.list",
            "digitalCards.pos.listCards",
            "digitalCards.sales.saleDetails",
          ],
          ["digital_cards", "pos", "sales", "reports"],
        )
      ) {
        return res.status(403).end();
      }
      const row = (
        await db
          .select({
            imageUrl: digitalOfferings.imageUrl,
            providerLogoUrl: digitalProviders.logoUrl,
          })
          .from(digitalOfferings)
          .innerJoin(digitalProviders, eq(digitalProviders.id, digitalOfferings.providerId))
          .where(eq(digitalOfferings.id, id))
          .limit(1)
      )[0];
      const ownTrimmed = row?.imageUrl?.trim() || null;
      const providerTrimmed = row?.providerLogoUrl?.trim() || null;
      const effective = ownTrimmed || providerTrimmed;
      const variant = ownTrimmed ? "custom" : "inherited";
      return sendImage(
        req,
        res,
        effective,
        "private",
        null,
        effective ? digitalImageHash(effective, variant) : undefined,
      );
    } catch (e) {
      logger.error({ err: e, digitalOfferingId: id }, "img: digital offering image fetch failed");
      return res.status(500).end();
    }
  });

  return r;
}
