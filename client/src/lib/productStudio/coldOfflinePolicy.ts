import { type StudioTenantScope } from "@/lib/productStudio/studioTenantScope";
import { isPublicHost, isPublicPath } from "@/lib/siteHosts";

/**
 * استوديو صور المنتجات يتطلب اتصالاً بالخادم والمخزن السحابي؛ وضع العمل دون اتصال محصور بنقطة البيع فقط.
 */
export const COLD_OFFLINE_STUDIO_PATH = "/catalog/image-studio";
export const STUDIO_APP_PATH = "/inventory/studio";
export const LEGACY_PRODUCT_STUDIO_PATH = "/catalog/product-studio";
export const STUDIO_ROUTE_PATHS = [
  STUDIO_APP_PATH,
  COLD_OFFLINE_STUDIO_PATH,
  LEGACY_PRODUCT_STUDIO_PATH,
] as const;

export function isProductStudioRoute(location: string): boolean {
  const rawPath = (location || "/").split(/[?#]/, 1)[0] || "/";
  const cleanPath = rawPath.length > 1 ? rawPath.replace(/\/+$/, "") || "/" : rawPath;
  return STUDIO_ROUTE_PATHS.some(
    (studioPath) => cleanPath === studioPath || cleanPath.startsWith(`${studioPath}/`),
  );
}

export function isColdOfflineStudioRoute(_location: string): boolean {
  return false;
}

/**
 * يربط إذن Studio البارد بثلاثة أدلة محلية معاً: PIN هذه الجلسة، ملف الجهاز،
 * وهوية المسودة المشفّرة. الهوية وحدها ليست تصريحاً.
 */
export function coldOfflineStudioActor(_args: {
  pinVerified: boolean;
  profile: {
    companyId: number | null | undefined;
    userId: number;
    role: string;
    hasPin: boolean;
  } | null;
  draftIdentity: StudioTenantScope | null;
}): (StudioTenantScope & { role: string }) | null {
  return null;
}

/** يكتب الحقلـات العامة لملف PIN فقط؛ PIN لا ينشأ ولا ينتقل من الجلسة. */
export function studioOfflineProfileInput(user: {
  id: number;
  name: string | null | undefined;
  email?: string | null;
  role: string | null | undefined;
  branchId: number | null | undefined;
  companyId: number | null | undefined;
}) {
  return {
    id: Number(user.id),
    companyId: user.companyId ?? null,
    name: user.name?.trim() || user.email?.trim() || "",
    role: user.role ?? "",
    branchId: user.branchId ?? null,
  };
}

/** AppLayout لا يوقف auth.me إلا بعد أن يثبت المسار وPIN وملف جلسة محلي. */
export function shouldSkipColdStudioAuth({
  location,
  offline,
  pinVerified,
  localProfile,
}: {
  location: string;
  offline: boolean;
  pinVerified: boolean;
  localProfile: {
    companyId?: number | null;
    userId: number;
    role: string;
  } | null;
}): boolean {
  return (
    isColdOfflineStudioRoute(location) &&
    offline &&
    pinVerified &&
    localProfile != null
  );
}

/** مساحة الاستعادة الباردة لا تملك أي مدخل يوسّعها إلى تدفق شبكي آخر. */
export function coldStudioShellCapabilities(coldStudio: boolean) {
  return {
    mountGlobalSearch: !coldStudio,
    mountMobileBottomNav: !coldStudio,
    allowRemoteNavigation: !coldStudio,
  };
}

/** CommandPalette يضم البحث العالمي وماسح الباركود؛ لا يركبان على URL Studio البارد أو المسارات العامة. */
export function shouldMountGlobalStudioTools({
  location,
  offline,
  hostname,
}: {
  location: string;
  offline: boolean;
  hostname?: string;
}): boolean {
  const rawPath = (location || "/").split(/[?#]/, 1)[0] || "/";
  const cleanPath =
    rawPath.length > 1 ? rawPath.replace(/\/+$/, "") || "/" : rawPath;
  const effectiveHostname =
    hostname ?? (typeof window !== "undefined" ? window.location.hostname : "");
  if (isPublicPath(cleanPath)) return false;
  if (cleanPath === "/" && isPublicHost(effectiveHostname)) return false;
  return !offline || !isColdOfflineStudioRoute(cleanPath);
}

/**
 * الفصل بين التحرير المحلي والسلطة البعيدة متعمّد: الهوية المشفرة تساعد في إيجاد
 * المسودة فقط، ولا تسمح بطلب خادم أو مخزن أو مزود AI.
 */
export function studioOfflineCapabilities({
  offline,
  storageReady,
}: {
  offline: boolean;
  storageReady: boolean | undefined;
}) {
  return {
    canEditLocalDraft: !offline && storageReady === true,
    canCallServer: !offline,
    canUseProviderOrStorage: !offline && storageReady === true,
  };
}
