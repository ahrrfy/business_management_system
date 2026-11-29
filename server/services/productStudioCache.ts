import { logger } from "../logger";
import { publishRealtimeEvent } from "../realtime";
import { invalidateMerchantFeedCache } from "./storefrontMerchantFeedService";
import { invalidateStorefrontCatalogCaches } from "./storefrontService";
import { invalidateSitemapCache } from "./storefrontSitemapService";

export interface CacheInvalidationRecord {
  companyId: number;
  productIds: number[];
  channels: ("catalog.adminList" | "catalog.posList" | "kiosk.banner" | "storefront")[];
  timestamp: string;
}

const recentInvalidations: CacheInvalidationRecord[] = [];

export function getRecentCacheInvalidations(): CacheInvalidationRecord[] {
  return [...recentInvalidations];
}

export function clearRecentCacheInvalidations(): void {
  recentInvalidations.length = 0;
}

/**
 * إبطال وتحديث كاش المنتجات عبر الأنظمة (جدول المنتجات، نقاط البيع، الراية، المتجر)
 */
export function invalidateProductStudioCaches(
  companyId: number,
  productIds: number[],
): {
  success: boolean;
  invalidatedChannels: string[];
  productCount: number;
  timestamp: string;
} {
  const channels: ("catalog.adminList" | "catalog.posList" | "kiosk.banner" | "storefront")[] = [
    "catalog.adminList",
    "catalog.posList",
    "kiosk.banner",
    "storefront",
  ];
  const resolvedCompanyId = Number.isSafeInteger(Number(companyId)) && Number(companyId) > 0 ? Number(companyId) : 1;
  const uniqueProductIds = Array.from(new Set(productIds.map(Number))).filter(
    (id) => Number.isFinite(id) && id > 0,
  );
  const record: CacheInvalidationRecord = {
    companyId: resolvedCompanyId,
    productIds: uniqueProductIds,
    channels,
    timestamp: new Date().toISOString(),
  };

  recentInvalidations.push(record);
  if (recentInvalidations.length > 500) {
    recentInvalidations.splice(0, recentInvalidations.length - 500);
  }

  try {
    invalidateStorefrontCatalogCaches();
    invalidateMerchantFeedCache();
    invalidateSitemapCache();
  } catch (err) {
    logger.warn({ err, companyId: resolvedCompanyId }, "product studio storefront cache clear failed");
  }

  try {
    publishRealtimeEvent(
      "CUSTOMER_FACING_DISPLAY_UPDATED",
      { channels, productIds: uniqueProductIds },
      { companyId: resolvedCompanyId },
    );
  } catch {
    /* جسر البث قد لا يكون مهيأ في الاختبارات المعزولة */
  }

  logger.info(
    { companyId, productCount: uniqueProductIds.length, channels },
    "product studio multi-system cache invalidation dispatched",
  );

  return {
    success: true,
    invalidatedChannels: channels,
    productCount: uniqueProductIds.length,
    timestamp: record.timestamp,
  };
}
