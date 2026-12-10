/**
 * shared/sensitiveDataMasking.ts — إخفاء البيانات الحساسة الفعلي وفق صلاحية الدور والمالك (W-03).
 *
 * يُنهي الفجوة التوثيقية القديمة عبر توفير دوال إخفاء حتمية مشتركة بين الخادم والعميل:
 *  - `maskPurchaseCost`: إخفاء كلفة الشراء عن غير المخوّلين برؤية التكاليف.
 *  - `maskSupplierPhone`: إخفاء أرقام هواتف الموردين عن الأدوار غير المختصة بالمشتريات/المالية/الإدارة.
 *  - `maskCustomerPhone`: إخفاء هاتف العميل عن غير الإدارة أو مالك السجل المباشر.
 *  - `maskSecretToken`: تقنيع الأسرار والتوكنات (إخفاء كامل لغير المالك/المدير، وآخر 4 محارف للأسرار الطويلة للمدير فقط).
 */
import { z } from "zod";
import { canSeeCost } from "./permissions";

export interface SensitiveDataMasking {
  maskPurchaseCost: boolean;
  maskProfitMargin: boolean;
  maskSupplierPhone: boolean;
  maskCustomerContact: boolean;
}

export const sensitiveDataMaskingSchema = z.object({
  maskPurchaseCost: z.boolean().optional(),
  maskProfitMargin: z.boolean().optional(),
  maskSupplierPhone: z.boolean().optional(),
  maskCustomerContact: z.boolean().optional(),
});

export interface SensitiveMaskingViewer {
  role?: string | null;
  userId?: number | null;
  isOwner?: boolean | null;
  canSeeCost?: boolean | null;
  atomicPermissions?: Record<string, boolean> | null;
  maskingOverrides?: Partial<SensitiveDataMasking> | null;
}

export interface OwnershipMaskingOptions {
  /** معرّف المستخدم المالك للسجل (مثلاً البائع أو المندوب المسند إليه العميل/الطلب). */
  ownerUserId?: number | null;
}

const SUPPLIER_CONTACT_ALLOWED_ROLES = new Set([
  "admin",
  "manager",
  "accountant",
  "purchasing",
  "purchasing_specialist",
]);

const CUSTOMER_CONTACT_UNMASKED_ROLES = new Set([
  "admin",
  "manager",
]);

const SECRET_PREVIEW_ALLOWED_ROLES = new Set([
  "admin",
]);

export const MASKED_COST_PLACEHOLDER = "••••";
export const REDACTED_SECRET_PLACEHOLDER = "••••••••••••";

function normalizeViewer(
  viewer?: string | SensitiveMaskingViewer | null,
): SensitiveMaskingViewer {
  if (!viewer) return {};
  if (typeof viewer === "string") return { role: viewer };
  return viewer;
}

function isDirectOwner(
  viewer: SensitiveMaskingViewer,
  options?: OwnershipMaskingOptions,
): boolean {
  if (viewer.isOwner === true) return true;
  if (
    viewer.userId != null &&
    options?.ownerUserId != null &&
    Number.isInteger(Number(viewer.userId)) &&
    Number(viewer.userId) > 0 &&
    Number(viewer.userId) === Number(options.ownerUserId)
  ) {
    return true;
  }
  return false;
}

function maskPhoneDigits(rawPhone: string): string {
  const trimmed = rawPhone.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 5) {
    return "•".repeat(trimmed.length);
  }
  const prefixLen = trimmed.startsWith("+964") ? 4 : Math.min(3, trimmed.length - 3);
  const suffixLen = 3;
  if (trimmed.length <= prefixLen + suffixLen) {
    return `${trimmed.slice(0, 2)}${"•".repeat(Math.max(1, trimmed.length - 4))}${trimmed.slice(-2)}`;
  }
  const hiddenCount = Math.max(4, trimmed.length - prefixLen - suffixLen);
  return `${trimmed.slice(0, prefixLen)}${"•".repeat(hiddenCount)}${trimmed.slice(-suffixLen)}`;
}

/** يحلّ سياسة إخفاء البيانات الحساسة الفعلية للمستخدم الحالي. */
export function resolveSensitiveDataMasking(
  viewerInput?: string | SensitiveMaskingViewer | null,
  options?: OwnershipMaskingOptions,
): SensitiveDataMasking {
  const viewer = normalizeViewer(viewerInput);
  const role = (viewer.role ?? "").trim().toLowerCase();
  const owner = isDirectOwner(viewer, options);

  const roleCanSeeCost =
    owner ||
    (viewer.canSeeCost === true) ||
    (viewer.canSeeCost !== false &&
      (canSeeCost(role) ||
        viewer.atomicPermissions?.["purchasing.purchase_orders.view_cost"] === true));

  const roleCanSeeSupplierPhone =
    owner ||
    SUPPLIER_CONTACT_ALLOWED_ROLES.has(role) ||
    viewer.atomicPermissions?.["purchasing.suppliers.view"] === true;

  const roleCanSeeCustomerPhone =
    owner ||
    CUSTOMER_CONTACT_UNMASKED_ROLES.has(role) ||
    viewer.atomicPermissions?.["admin.customers.view_unmasked_contact"] === true;

  const overrides = viewer.maskingOverrides;
  const maskCost = overrides?.maskPurchaseCost ?? !roleCanSeeCost;
  const maskMargin = overrides?.maskProfitMargin ?? maskCost;
  const maskSupplier = overrides?.maskSupplierPhone ?? !roleCanSeeSupplierPhone;
  const maskCustomer = overrides?.maskCustomerContact ?? !roleCanSeeCustomerPhone;

  return {
    maskPurchaseCost: Boolean(maskCost),
    maskProfitMargin: Boolean(maskMargin),
    maskSupplierPhone: Boolean(maskSupplier),
    maskCustomerContact: Boolean(maskCustomer),
  };
}

/** يخفي كلفة الشراء عن الأدوار غير المخوّلة برؤية التكاليف. */
export function maskPurchaseCost(
  cost: string | number | null | undefined,
  viewer?: string | SensitiveMaskingViewer | null,
  options?: OwnershipMaskingOptions,
): string | null {
  if (cost === null || cost === undefined) return null;
  const str = String(cost).trim();
  if (!str) return null;
  const policy = resolveSensitiveDataMasking(viewer, options);
  return policy.maskPurchaseCost ? MASKED_COST_PLACEHOLDER : str;
}

/** يخفي رقم هاتف المورد عن غير الإدارة والمحاسبة ومسؤولي المشتريات والمالك. */
export function maskSupplierPhone(
  phone: string | null | undefined,
  viewer?: string | SensitiveMaskingViewer | null,
  options?: OwnershipMaskingOptions,
): string | null {
  if (phone === null || phone === undefined) return null;
  const trimmed = phone.trim();
  if (!trimmed) return null;
  const policy = resolveSensitiveDataMasking(viewer, options);
  return policy.maskSupplierPhone ? maskPhoneDigits(trimmed) : trimmed;
}

/** يخفي رقم هاتف العميل عن غير الإدارة أو المالك المباشر للسجل. */
export function maskCustomerPhone(
  phone: string | null | undefined,
  viewer?: string | SensitiveMaskingViewer | null,
  options?: OwnershipMaskingOptions,
): string | null {
  if (phone === null || phone === undefined) return null;
  const trimmed = phone.trim();
  if (!trimmed) return null;
  const policy = resolveSensitiveDataMasking(viewer, options);
  return policy.maskCustomerContact ? maskPhoneDigits(trimmed) : trimmed;
}

/**
 * يقنّع الأسرار والتوكنات دائماً لمنع تسريب النص الخام:
 * - للمدير (`admin`) أو المالك (`isOwner`): يعرض قناعاً ثابتاً مع آخر 4 محارف فقط للأسرار الطويلة (> 8 محارف).
 * - لبقية الأدوار أو الجلسات غير الموثقة: يُخفي القيمة بالكامل (`••••••••••••`) دون كشف أي محرف طرفي.
 */
export function maskSecretToken(
  secret: string | null | undefined,
  viewerInput?: string | SensitiveMaskingViewer | null,
  options?: OwnershipMaskingOptions,
): string | null {
  if (!secret) return null;
  const trimmed = secret.trim();
  if (!trimmed) return null;
  const viewer = normalizeViewer(viewerInput);
  const role = (viewer.role ?? "").trim().toLowerCase();
  const canSeeTail = isDirectOwner(viewer, options) || SECRET_PREVIEW_ALLOWED_ROLES.has(role);
  if (!canSeeTail) {
    return REDACTED_SECRET_PLACEHOLDER;
  }
  if (trimmed.length <= 8) {
    return "•".repeat(trimmed.length);
  }
  return `${"•".repeat(8)}${trimmed.slice(-4)}`;
}
