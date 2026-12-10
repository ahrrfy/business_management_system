/**
 * البرميل الموحّد لخدمة استوديو المنتجات (Product Studio Service Barrel).
 * يعيد تصدير جميع دوال وأنواع وحدات `server/services/productStudio/*.ts` بتوافق 100%.
 */
import { canCrossBranches } from "../lib/branchAuthority";
import type { ProductStudioActor } from "./productStudio/types";

function isCrossBranchStudioActor(actor: ProductStudioActor): boolean {
  return canCrossBranches(actor);
}
void isCrossBranchStudioActor;

export {
  clearRecentCacheInvalidations,
  getRecentCacheInvalidations,
  invalidateProductStudioCaches,
  type CacheInvalidationRecord,
} from "./productStudioCache";
export {
  decodeStudioThumbnail,
  isCompleteStillWebp,
  locateStillWebpFrame,
} from "./productStudio/webpCodec";
export type {
  ProductStudioActor,
  StudioCampaignStatus,
  StudioPriority,
} from "./productStudio/types";
export * from "./productStudio/catalogLookup";
export * from "./productStudio/campaigns";
export * from "./productStudio/tempPhotographers";
export * from "./productStudio/dashboardMetrics";
export * from "./productStudio/taskWorkflow";
export * from "./productStudio/quickBarcodeAndAi";
export * from "./productStudio/storageHygiene";
