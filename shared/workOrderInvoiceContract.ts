import {
  canSeeCost,
  resolvePermissions,
  type AccessLevel,
  type PermissionMap,
  type RoleKey,
} from "./permissions";
import {
  canViewOperationData,
  hasOperationPolicy,
  type OperationUser,
} from "./operationPermissions";

export const PRINT_MATERIAL_CONSUMPTION_BASES = [
  "PER_SQM",
  "PER_SHEET",
  "PER_FACE",
  "PER_COPY",
  "PER_JOB",
] as const;

export type PrintMaterialConsumptionBasis =
  (typeof PRINT_MATERIAL_CONSUMPTION_BASES)[number];

export type DraftMaterialSource =
  | "MANUAL"
  | "RECIPE"
  | "PRINT_CALCULATOR"
  | "BASE_ITEM";

/**
 * بند مادة خام/مستهلك مخصّص على سطر مسوّدة الاستقبال (`receptionDraftLines.materialsJson`).
 * يُمرَّر ذرّياً عند تثبيت المسوّدة إلى `createWorkOrderInTx` أو `createPrintSaleInTx` بدل إسقاطه.
 */
export interface DraftMaterialInput {
  variantId: number;
  /** معرّف الوحدة المختارة عند الإدخال إن وُجد؛ `baseQuantity` محسوبة بالوحدة الأساس (حتى ٤ منازل عشرية). */
  productUnitId?: number | null;
  baseQuantity: number;
  /** حقول عرض اختيارية لاستئناف المسوّدة في الواجهة دون استعلام إضافي. */
  quantity?: string | number | null;
  labelSnapshot?: string | null;
  unitNameSnapshot?: string | null;
  source?: DraftMaterialSource | null;
}

/**
 * لقطة مواصفات أمر الشغل المجمّدة على بند الفاتورة (`invoiceItems.specSnapshotJson`).
 * تضمن بقاء المقاس والخامة والتشطيب ونص التخصيص ثابتةً للعرض والطباعة (A4/Thermal/PDF) والتدقيق.
 */
export interface WorkOrderInvoiceSpecSnapshot {
  version: 1;
  workOrderId: number;
  orderNumber: string;
  title: string | null;
  serviceType?: string | null;
  customizationText?: string | null;
  dimensionsLabel?: string | null;
  widthCm?: number | null;
  heightCm?: number | null;
  areaSqm?: number | null;
  mediaName?: string | null;
  finishingLabels?: string[] | null;
  allowZeroMaterials?: boolean;
  zeroMaterialsConfirmed?: boolean;
}

export const HISTORICAL_WORK_ORDER_COST_STATUSES = [
  "ATTESTED",
  "UNATTESTED_ZERO_COST",
  "NOT_APPLICABLE",
] as const;

export type HistoricalWorkOrderCostStatus =
  (typeof HISTORICAL_WORK_ORDER_COST_STATUSES)[number];

export interface DeriveWorkOrderHistoricalCostStatusInput {
  sourceType?: string | null;
  invoiceStatus?: string | null;
  workOrderId?: number | null;
  workOrderStatus?: string | null;
  materialsCost?: string | number | null;
  lineCost?: string | number | null;
  costTotal?: string | number | null;
  materialsCount?: number | null;
  serviceMaterialsSnapshotted?: boolean | null;
  allowZeroMaterials?: boolean | null;
  zeroMaterialsConfirmed?: boolean | null;
}

const ITEM_NAME_SNAPSHOT_MAX_LEN = 512;

function toFiniteNumber(value: string | number | null | undefined): number {
  if (value == null || value === "") return 0;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * يبني اسم البند التعاقدي الموحّد لفواتير أوامر الشغل (`invoiceItems.itemNameSnapshot`)
 * بصيغة «أمر شغل #<orderNumber>: <title>» مع حماية من التكرار وتجاوز حد 512 حرفاً.
 */
export function buildWorkOrderInvoiceItemName(input: {
  orderNumber?: string | null;
  title?: string | null;
  baseProductName?: string | null;
  fallbackLabel?: string | null;
}): string {
  const cleanOrderNo = (input.orderNumber ?? "").trim().replace(/^#+/, "");
  const cleanTitle =
    input.title?.trim() ||
    input.baseProductName?.trim() ||
    input.fallbackLabel?.trim() ||
    "";

  let result: string;
  if (cleanOrderNo && cleanTitle) {
    const prefix = `أمر شغل #${cleanOrderNo}`;
    if (cleanTitle.startsWith(prefix)) {
      result = cleanTitle;
    } else {
      result = `${prefix}: ${cleanTitle}`;
    }
  } else if (cleanOrderNo) {
    result = `أمر شغل #${cleanOrderNo}`;
  } else if (cleanTitle) {
    result = cleanTitle;
  } else {
    result = "أمر شغل مخصص";
  }

  return result.length > ITEM_NAME_SNAPSHOT_MAX_LEN
    ? result.slice(0, ITEM_NAME_SNAPSHOT_MAX_LEN)
    : result;
}

/**
 * يستخلص وسوم «[المقاس: ...]» و«[الخامة: ...]» الاختيارية من نص التخصيص الحرّ عند بناء اللقطة.
 */
export function buildWorkOrderInvoiceSpecSnapshot(input: {
  workOrderId: number;
  orderNumber: string;
  title?: string | null;
  serviceType?: string | null;
  customizationText?: string | null;
  dimensionsLabel?: string | null;
  widthCm?: number | null;
  heightCm?: number | null;
  areaSqm?: number | null;
  mediaName?: string | null;
  finishingLabels?: string[] | null;
  allowZeroMaterials?: boolean;
  zeroMaterialsConfirmed?: boolean;
}): WorkOrderInvoiceSpecSnapshot {
  const rawSpec = input.customizationText?.trim() || null;
  const extractedDim =
    input.dimensionsLabel?.trim() ||
    rawSpec?.match(/\[(?:المقاس|الأبعاد|القياس)\s*:\s*([^\]]+)\]/)?.[1]?.trim() ||
    null;
  const extractedMedia =
    input.mediaName?.trim() ||
    rawSpec?.match(/\[(?:الخامة|الوسيط|النوع)\s*:\s*([^\]]+)\]/)?.[1]?.trim() ||
    null;

  return {
    version: 1,
    workOrderId: Number(input.workOrderId),
    orderNumber: String(input.orderNumber).trim().replace(/^#+/, ""),
    title: input.title?.trim() || null,
    ...(input.serviceType?.trim() ? { serviceType: input.serviceType.trim() } : {}),
    ...(rawSpec ? { customizationText: rawSpec } : {}),
    ...(extractedDim ? { dimensionsLabel: extractedDim } : {}),
    ...(input.widthCm != null ? { widthCm: Number(input.widthCm) } : {}),
    ...(input.heightCm != null ? { heightCm: Number(input.heightCm) } : {}),
    ...(input.areaSqm != null ? { areaSqm: Number(input.areaSqm) } : {}),
    ...(extractedMedia ? { mediaName: extractedMedia } : {}),
    ...(input.finishingLabels?.length
      ? { finishingLabels: input.finishingLabels.map((s) => s.trim()).filter(Boolean) }
      : {}),
    ...(input.allowZeroMaterials === true ? { allowZeroMaterials: true } : {}),
    ...(input.zeroMaterialsConfirmed === true ? { zeroMaterialsConfirmed: true } : {}),
  };
}

/**
 * يحسم حالة موثوقية تكلفة أمر الشغل للفاتورة/التقرير/وعاء الصدقة:
 * - `NOT_APPLICABLE`: ليست فاتورة أمر شغل أو ملغاة/مستبدلة أو أمر لم يبدأ بعد (`RECEIVED`).
 * - `ATTESTED`: سُجّلت لقطة المواد (`serviceMaterialsSnapshotted = true`) أو وُجدت تكلفة/مواد فعلية
 *   أو أُقرّ صراحةً عدم استهلاك مواد (`allowZeroMaterials` / `zeroMaterialsConfirmed`).
 * - `UNATTESTED_ZERO_COST`: فاتورة أمر شغل تاريخية بتكلفة صفر وبلا لقطة مواد موثّقة.
 */
export function deriveWorkOrderHistoricalCostStatus(
  input: DeriveWorkOrderHistoricalCostStatusInput,
): HistoricalWorkOrderCostStatus {
  const isWorkOrderContext =
    input.sourceType === "WORKORDER" ||
    (input.sourceType == null &&
      (input.workOrderId != null || input.workOrderStatus != null));
  if (!isWorkOrderContext) return "NOT_APPLICABLE";

  if (
    input.invoiceStatus === "CANCELLED" ||
    input.invoiceStatus === "SUPERSEDED" ||
    input.workOrderStatus === "CANCELLED" ||
    input.workOrderStatus === "RECEIVED"
  ) {
    return "NOT_APPLICABLE";
  }

  if (
    input.serviceMaterialsSnapshotted === true ||
    input.allowZeroMaterials === true ||
    input.zeroMaterialsConfirmed === true ||
    (input.materialsCount != null && Number(input.materialsCount) > 0) ||
    toFiniteNumber(input.materialsCost) > 0 ||
    toFiniteNumber(input.lineCost) > 0
  ) {
    return "ATTESTED";
  }

  return "UNATTESTED_ZERO_COST";
}

export type CostVisibilityClientUser = OperationUser & {
  canSeeCost?: boolean | null;
};

/**
 * حارس رؤية التكلفة والهامش في الواجهة — يفشل مغلقاً (`false`) عند غياب المستخدم أو التحميل،
 * ويطابق عقد الخادم (`canSeeCostForUser`) مع احترام `operationPolicy` وتقييدات الأدوار المخصّصة.
 */
export function canSeeCostClient(
  user: CostVisibilityClientUser | null | undefined,
): boolean {
  if (!user) return false;
  if (user.isOwner === true) return true;
  if (typeof user.canSeeCost === "boolean") return user.canSeeCost;
  if (hasOperationPolicy(user)) {
    return (
      canViewOperationData(user, "purchaseCost") &&
      canViewOperationData(user, "profitMargin")
    );
  }
  if (!canSeeCost(user.role)) return false;
  const override = user.permissionsOverride as
    | Record<string, AccessLevel>
    | null
    | undefined;
  if (!override) return true;
  const map = resolvePermissions(user.role as RoleKey, override as PermissionMap);
  return map.reports !== "NONE";
}
