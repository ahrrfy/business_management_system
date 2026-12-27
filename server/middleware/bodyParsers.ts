import express, { type Express } from "express";
import {
  hasOverfilledPublicSensitiveBatch,
  parseCanonicalTrpcProcedures,
} from "./publicSensitiveBatch";
import { isPublicStorefrontProcedure } from "./publicStorefrontHost";

const INTERNAL_10MB_PROCEDURES = new Set([
  "catalog.createProduct",
  "catalog.updateProductVariants",
  "hrEnterprise.documents.add",
  "hrEnterprise.documents.update",
  "storeAdmin.banners.create",
  "storeAdmin.banners.update",
]);

const INTERNAL_4MB_PROCEDURES = new Set([
  "productStudio.quickAiTransform",
  "productStudio.quickSaveBarcodeProductImage",
]);

function isInternal3MbProcedure(proc: string): boolean {
  return (
    proc === "vouchers.create" ||
    proc === "expenses.requestAccrualCorrection" ||
    proc === "payroll.createRemittance" ||
    proc === "payroll.advanceGrant" ||
    proc === "hrEnterprise.loans.requestAndDisburse" ||
    proc === "assets.addDocument" ||
    proc === "recruitment.create" ||
    proc.startsWith("storeAdmin.banners.") ||
    proc === "storeAdmin.banners" ||
    proc.startsWith("storeAdmin.catalog.") ||
    proc === "storeAdmin.catalog" ||
    proc.startsWith("digitalCards.providers.") ||
    proc.startsWith("digitalCards.offerings.")
  );
}

function isUnauthenticatedEntryProcedure(proc: string): boolean {
  return (
    isPublicStorefrontProcedure(proc) ||
    proc.startsWith("auth.") ||
    proc.startsWith("platformAdmin.") ||
    proc === "count.auth" ||
    proc === "kiosk.deviceLogin"
  );
}

export function selectJsonBodyLimitForTrpcPath(path: string): "10mb" | "4mb" | "3mb" | null {
  const procedures = parseCanonicalTrpcProcedures(path);
  if (!procedures || hasOverfilledPublicSensitiveBatch(path)) {
    return null;
  }
  if (procedures.includes("storefront.uploadCustomizationAsset")) {
    const allStorefront = procedures.every((p) => p.startsWith("storefront."));
    return allStorefront ? "3mb" : null;
  }
  if (procedures.includes("recruitment.submit")) {
    const allPublicRecruitment = procedures.every(
      (p) => p === "recruitment.submit" || p === "recruitment.openVacancies" || p === "kiosk.publicBranches",
    );
    return allPublicRecruitment ? "3mb" : null;
  }
  if (procedures.some(isUnauthenticatedEntryProcedure)) {
    return null;
  }
  if (procedures.some((p) => INTERNAL_10MB_PROCEDURES.has(p))) {
    return "10mb";
  }
  if (procedures.some((p) => INTERNAL_4MB_PROCEDURES.has(p))) {
    return "4mb";
  }
  if (procedures.some(isInternal3MbProcedure)) {
    return "3mb";
  }
  return null;
}

/**
 * مُحلِّلات جسم الطلب العامة (body parsers) — منقولة **حرفياً** من `server/index.ts` (كانت تُسجَّل
 * عاماً قبل تركيب `/api/webhooks`، فيَستهلك json العام تدفّق الطلب أولاً؛ `express.raw()` الخاص
 * بمسارات webhook في `channelWebhooks.ts` كان يستلم عندها كائناً محلولاً لا Buffer خاماً ⇒ تحقّق
 * HMAC كان مستحيل النجاح مع Meta الحقيقية أبداً — اختبارات الراوتر الحالية كانت تمرّ لأنها تركّبه
 * معزولاً بلا هذا الوسيط العام).
 *
 * التعديل الوحيد عن النسخة الأصلية في index.ts: json/urlencoded العامّان (آخر سطرين) يتخطّيان أيّ
 * مسار `/api/webhooks/*` — تلك المسارات تركّب `express.raw()` الخاص بها داخل channelWebhooks.ts
 * وتحتاج Buffer خاماً كاملاً لتوقيع HMAC، لا كائناً محلولاً مسبقاً.
 */
export function applyBodyParsers(app: Express): void {
  const json10mb = express.json({ limit: "10mb" });
  const json1mb = express.json({ limit: "1mb" });
  const urlencoded1mb = express.urlencoded({ limit: "1mb", extended: true });
  const elevatedJsonParsers = new Map<
    "10mb" | "4mb" | "3mb",
    ReturnType<typeof express.json>
  >([["10mb", json10mb]]);
  const getElevatedJsonParser = (elevatedLimit: "10mb" | "4mb" | "3mb") => {
    let parser = elevatedJsonParsers.get(elevatedLimit);
    if (!parser) {
      parser = express.json({ limit: elevatedLimit });
      elevatedJsonParsers.set(elevatedLimit, parser);
    }
    return parser;
  };

  // حجم الجسم: ١mb افتراضياً لكل المسارات (سطح هجوم DoS أصغر على /auth.login وغيرها).
  // الاستثناء الوحيد: /api/print/raw يرفع لـ١٠mb لأن العميل يرسل raster ESC/POS كبير
  // (نقطية الإيصال العربي مُولَّدة على Canvas) — لا حدّ ١mb لأنه يقطع الطباعة الفعلية.
  app.use("/api/print/raw", json10mb);
  // attachment-upload (٥/٧): سند بمرفق صورة (data URL مضغوطة حتى ٧٠٠ك ⇒ ~٩٣٣ك نصاً) قد يُقارب/يتجاوز
  // ١mb مع بقية حمولة السند. استثناء مماثل لـ/api/print/raw أعلاه — لكن بفحص substring لا مسار ثابت
  // (batch tRPC قد يُجمِّع عدّة إجراءات في مسار واحد ك"vouchers.create,other").
  app.use("/api/trpc", (req, res, next) => {
    const elevatedLimit = selectJsonBodyLimitForTrpcPath(req.path);
    if (elevatedLimit) {
      return getElevatedJsonParser(elevatedLimit)(req, res, next);
    }
    next();
  });
  // json/urlencoded العامّان: يتخطّيان /api/webhooks/* — تلك المسارات تحتاج Buffer خاماً كاملاً
  // (express.raw() الخاص بها في channelWebhooks.ts) لتوقيع HMAC، لا كائناً محلولاً مسبقاً هنا.
  app.use((req, res, next) => {
    if (req.path.startsWith("/api/webhooks") || req.path === "/api/backups/restore-upload") return next();
    return json1mb(req, res, next);
  });
  app.use((req, res, next) => {
    if (req.path.startsWith("/api/webhooks") || req.path === "/api/backups/restore-upload") return next();
    return urlencoded1mb(req, res, next);
  });
}
