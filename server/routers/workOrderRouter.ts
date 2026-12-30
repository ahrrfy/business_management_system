import { receptionComposedPaymentsSchema } from "../services/reception/splitPayments";
import { recipeSelectionsSchema } from "@shared/recipeVariantSelection";
import {checkoutChargesFields,hasCheckoutCharges} from "../services/checkoutCharges";
import { TRPCError } from "@trpc/server";
import type { InvoiceExtraChargesSummary } from "@shared/checkoutCharges";
import { loadInvoiceExtraCharges } from "../services/invoiceExtraChargesRead";
import { appErrorMessage } from "@shared/errors";
import { canUserWaiveDeliveryFee } from "@shared/deliveryFeeCollection";
import { isQuantity } from "@shared/quantity";
import { hasOperationPolicy, operationDecision, operationRecordScope, summarizeOperationModules, type OperationUser } from "@shared/operationPermissions";
import { failOpaque } from "../lib/opaqueFailure";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, like, lt, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { z } from "zod";
import { workOrderRefundPreflight } from "../services/workOrder/refundPreflight";
import { canCrossBranches, resolveActorBranchId } from "../lib/branchAuthority";
import { REFUND_RAILS } from "@shared/refundRail";
import {
  auditLogs,
  branchStock,
  customers,
  invoices,
  onlineOrders,
  deliveryConsignments,
  deliveryParties,
  productUnits,
  productVariants,
  products,
  roles,
  users,
  receptionDrafts,
  serviceTypes,
  shifts,
  workOrderEvents,
  workOrderImages,
  workOrderMaterials,
  workOrders,
} from "../../drizzle/schema";
import { buildCatalogSearchOrder, buildCatalogSearchWhere } from "../services/catalog/search";
import { phoneSuffix10 } from "../lib/phone";
import { getDb } from "../db";
import {
  cancelWorkOrder,
  claimWorkOrder,
  createWorkOrder,
  deliverWorkOrder,
  lookupWorkOrderMaterialByBarcode,
  markWorkOrderReady,
  searchWorkOrderMaterials,
  setWorkOrderMaterials,
  startWorkOrder,
  updateWorkOrder,
  updateWorkOrderDeliveryMethod,
} from "../services/workOrderService";
import {
  approveWorkOrderCancellationRefund,
  getWorkOrderCancellationRefundStatus,
  listPendingWorkOrderCancellationRefunds,
} from "../services/workOrder/cancel";
import { logAudit } from "../services/auditService";
import { verifyManagerApproval } from "./saleRouter";
import { managerApprovalSchema } from "@shared/managerApproval";
import { reassignWorkOrder, releaseWorkOrder } from "../services/workOrder/lifecycle";
import { setWorkOrderKanbanState } from "../services/workOrder/kanbanState";
import { activeWorkOrderConsignmentJoinCondition, excludeDispatchedReadySql, findSiblingWorkOrdersByBaseCode, loadWorkOrderLinkedChargesBeforeInvoice, loadWorkOrderListEffectiveFinancials, resolveHandoverBarcodeTarget, resolveWorkOrderHandoverFinancials, resolveWorkOrderSiblingsSummary } from "../services/workOrder/kanbanQueries";
import { shelfAuditDeliverWorkOrders } from "../services/workOrder/shelfAudit";
import { computeHandoverCreditEligibilities } from "../services/workOrder/creditEligibility";
import {
  collapseLinkedDeliveryBarcodeCandidates,
  namespaceAllowsTarget,
  prepareDeliveryBarcodeLookup,
  resolveActiveInvoiceCandidates,
  // حسمُ التعارض وترتيب أشقاء الوصل الموحّد يمرّ عبر resolveHandoverBarcodeTarget.
} from "../services/delivery/barcodeLookupPolicy";
import { WO_KANBAN_STATES } from "@shared/workOrderKanban"; import { isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { nextActionTerminalReason } from "@shared/nextAction";
import { deriveWorkOrderNextActionFromRow } from "../services/nextActionDerivation";
import { setWorkOrderDesign } from "../services/workOrder/design";
import { maySeeDrawerCash as sharedMaySeeDrawerCash } from "@shared/workOrderControlAuthority";
import { canSeeCostForUser, assertCostAuthorized, ownerProcedure, protectedProcedure, router, workordersCashierProcedure, workordersDirectCancelProcedure, workordersExecProcedure, workordersManagerProcedure, workordersReadProcedure } from "../trpc";
import { attestHistoricalWorkOrderMaterialsInTx } from "../services/workOrder/historicalAttestation";
import { hasModuleAccess, type PermissionMap } from "@shared/permissions";
import { storedOperationUser } from "../services/authorization/operationAuthority";
import { workOrderAssigneeAllowed } from "../services/authorization/operationRecipientEligibility";
import { invoiceBarcodeSet, onlineOrderLabelToken, workOrderBarcodeSet } from "../services/barcodeService";
import { nonNegMoneyString, positiveMoneyString } from "../lib/schemas";
import { assertValidImageDataUrl } from "../lib/imageValidation";
import { isDupEntry } from "@shared/errorMap.ar";
import { money, round2 } from "../services/money";
import { retryOnDeadlock } from "../lib/retryDeadlock";
import { pauseIfRetryableDbError } from "../lib/retryDup";
import { withTx } from "../services/tx";
import { findSiblingFeeContextTx } from "../services/workOrder/fulfillment";
import { workOrderFeeHeldCashNet, workOrderFeeHeldNet, workOrderFeeHeldRequiresManagerApprovalTx } from "../services/workOrder/deliveryFeeRefund";
import { getWorkOrderPinnedDesignRevision } from "../services/workOrder/designApproval";
import { checkoutReception } from "../services/receptionCheckoutService";
import { logger } from "../logger";
import { upsertConversation } from "../services/conversationService";
import { normalizeIraqPhoneE164 } from "../lib/phone";
import { POS_EXTERNAL_PAYMENT_DISABLED_MESSAGE, isPosPaymentMethodEnabled } from "@shared/posPaymentPolicy";
import {
  approveWorkOrderControlRequest,
  getWorkOrderControlPreflight,
  getWorkOrderControlRequest,
  listPendingWorkOrderControls,
  listWorkOrderControlsForOrder,
  rejectWorkOrderControlRequest,
  requestWorkOrderControl,
  withdrawWorkOrderControlRequest,
} from "../services/workOrder/controlRequests";
import {
  addWorkOrderDeposit,
  refundWorkOrderDepositPartial,
} from "../services/workOrder/depositAdjust";
import { appliedCollectionsForWorkOrder } from "../services/deposits";
import { loadWorkOrderDepositReceiptBalances } from "../services/workOrder/depositReceiptSet";
import { recordWorkOrderSpoilage } from "../services/workOrder/materials";
import { addWorkOrderExtraCharge } from "../services/workOrder/extraCharges";
import { currentOnlineOrderStatus } from "../services/storeAdmin/onlineOrderTracking";
const workOrderCreatorUser = alias(users, "workOrderCreatorUser");
const materialsEditorUser = alias(users, "materialsEditorUser"); // محرّر البنود الأخير (0199)
const consignmentByInv = alias(deliveryConsignments, "dc_by_inv");
const partyByInv = alias(deliveryParties, "dp_by_inv");

const WORK_ORDER_COST_SENSITIVE_KEYS = new Set([
  "materialsCost",
  "laborCost",
  "unitCost",
  "lineCost",
  "costTotal",
  "profit",
]);

function stripWorkOrderSensitiveCostValue<T>(value: T): T {
  if (value == null) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        const parsed = JSON.parse(value);
        return JSON.stringify(stripWorkOrderSensitiveCostValue(parsed)) as unknown as T;
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripWorkOrderSensitiveCostValue(item)) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (WORK_ORDER_COST_SENSITIVE_KEYS.has(k)) continue;
      out[k] = stripWorkOrderSensitiveCostValue(v);
    }
    return out as T;
  }
  return value;
}
const activeInvoiceConsignmentJoinCondition = and(
  isNotNull(workOrders.invoiceId),
  eq(consignmentByInv.invoiceId, workOrders.invoiceId),
  notInArray(consignmentByInv.status, ["CANCELLED", "RETURNED"]),
  sql`${consignmentByInv.id} = (
    SELECT MAX(dc_inv_latest.id)
    FROM deliveryConsignments dc_inv_latest
    WHERE dc_inv_latest.invoiceId = ${workOrders.invoiceId}
      AND dc_inv_latest.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
  )`,
)!;
const workOrderCreatorDisplayName = sql<string | null>`COALESCE(
  NULLIF(TRIM(${workOrderCreatorUser.name}), ''),
  NULLIF(TRIM(${workOrderCreatorUser.username}), ''),
  NULLIF(TRIM(${workOrderCreatorUser.email}), ''),
  CONCAT('مستخدم #', ${workOrders.createdBy})
)`;

const receptionPaymentMethod = z
  .enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "TELECOM"])
  .refine(isPosPaymentMethodEnabled, { message: POS_EXTERNAL_PAYMENT_DISABLED_MESSAGE });
const priceTierEnum = z.enum(["RETAIL", "WHOLESALE", "GOVERNMENT"]);
const quantityString = z.string().regex(/^\d+(\.\d{1,3})?$/, "كمية غير صالحة");
const positiveMaterialQuantity = z.number().positive().refine(isQuantity, "كمية المادة يجب ألا تتجاوز أربع منازل عشرية أو حد المخزون");
const nonNegativeMaterialQuantity = z.number().nonnegative().refine(isQuantity, "كمية المادة يجب ألا تتجاوز أربع منازل عشرية أو حد المخزون");
const workOrderControlReason = z.string().trim().min(3).max(500);
const workOrderMaterialPayload = z.object({
  materials: z.array(z.object({
    variantId: z.number().int().positive(),
    baseQuantity: positiveMaterialQuantity,
  })).max(200),
});
const workOrderCancelPayload = z.object({
  refundShiftId: z.number().int().positive().nullish(),
  /**
   * رافدُ ردّ العربون عبر مسار الاعتماد — بدونه تُصبح الروافدُ غائبةً عن كلّ إلغاءٍ يحتاج ردّاً
   * (`controlRequired.cancel` صحيحٌ لأيّ أمرٍ بعربونٍ أو حصصٍ أو أمانةٍ أو خامة).
   */
  refundRail: z.enum(REFUND_RAILS).nullish(),
  refundReference: z.string().trim().min(3).max(100).nullish(),
  confirmAllMaterialsReturnedUsable: z.boolean().nullish(),
  materials: z.array(z.object({
    workOrderMaterialId: z.number().int().positive(),
    returnBase: nonNegativeMaterialQuantity,
    wasteBase: nonNegativeMaterialQuantity,
  })).max(200).nullish(),
});
const workOrderRefundSourcePlan = z.object({
  sourceReceiptId: z.number().int().positive(),
  amount: positiveMoneyString,
  collectedMethod: z.enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "TELECOM"]),
  refundMethod: z.enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET"]),
  counterRole: z.enum(["OTHER_LIABILITY", "AR"]),
});
const workOrderCommercialPayload = z.object({
  title: z.string().trim().min(1).max(255).optional(),
  customizationText: z.string().max(5000).nullish(),
  salePrice: positiveMoneyString.optional(),
  laborCost: nonNegMoneyString.optional(),
  quantity: z.number().int().positive().optional(),
  baseVariantId: z.number().int().positive().nullish(),
  baseProductUnitId: z.number().int().positive().nullish(),
  oldBaseDisposition: z
    .object({
      returnBase: z.number().min(0),
      wasteBase: z.number().min(0),
    })
    .nullish(),
  refundExcessDeposit: z
    .object({
      refundRail: z.enum(REFUND_RAILS),
      refundShiftId: z.number().int().positive().nullish(),
      refundReference: z.string().trim().max(100).nullish(),
    })
    .nullish(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  priority: z.enum(["LOW", "NORMAL", "URGENT"]).nullish(),
  customerId: z.number().int().positive().nullish(),
  contactName: z.string().trim().max(255).nullish(),
  contactPhone: z.string().trim().max(32).nullish(),
  receptionChannel: z.enum(["WALK_IN", "WHATSAPP", "INSTAGRAM", "TIKTOK", "PHONE", "OTHER"]).nullish(),
  channelHandle: z.string().max(120).nullish(),
});
const workOrderReopenStatusPayload = z.object({
  targetStatus: z.enum(["RECEIVED", "IN_PROGRESS"]),
  confirmAllMaterialsReturnedUsable: z.boolean().nullish(),
  materials: z
    .array(
      z.object({
        workOrderMaterialId: z.number().int().positive(),
        returnBase: z.number().min(0),
        wasteBase: z.number().min(0),
      }),
    )
    .max(200)
    .nullish(),
});
const workOrderReversePayload = z.object({
  expectedVersion: z.number().int().positive(),
  reopen: z.boolean(),
  preserveDepositAsLiability: z.boolean().optional(),
  reopenTargetStatus: z.enum(["READY", "IN_PROGRESS", "RECEIVED"]).optional(),
  postReopenEdit: workOrderCommercialPayload.nullish(),
  refundRail: z.enum(["DRAWER", "TREASURY"]).nullish(),
  refundShiftId: z.number().int().positive().nullish(),
  refundSources: z.array(workOrderRefundSourcePlan).max(200),
});
const receptionWorkOrderSchema = z.object({
  baseVariantId: z.number().int().positive().nullish(),
  baseProductUnitId: z.number().int().positive().nullish(),
  title: z.string().trim().min(1),
  customizationText: z.string().nullish(),
  quantity: z.number().int().positive().default(1),
  materials: z.array(z.object({ variantId: z.number().int().positive(), baseQuantity: positiveMaterialQuantity })).default([]),
  recipeSelections: recipeSelectionsSchema.optional(),
  laborCost: nonNegMoneyString.default("0"),
  salePrice: positiveMoneyString,
  dueDate: z.string().nullish(),
  notes: z.string().nullish(),
  assignedTo: z.number().int().positive().nullish(),
  receptionChannel: z.enum(["WALK_IN", "WHATSAPP", "INSTAGRAM", "TIKTOK", "PHONE", "OTHER"]).nullish(),
  channelHandle: z.string().max(120).nullish(),
  priority: z.enum(["LOW", "NORMAL", "URGENT"]).nullish(),
  deposit: nonNegMoneyString.nullish(),
  paymentMethod: receptionPaymentMethod.nullish(),
  paymentReference: z.string().max(100).nullish(),
  paymentReceiptUrl: z.string().nullish(),
  hasDelivery: z.boolean().nullish(),
  deliveryAddress: z.string().nullish(),
  deliveryCost: nonNegMoneyString.nullish(),
  deliveryPhone: z.string().max(20).nullish(),
  // ٥/٨ — مَن يقبض أجرة التوصيل (الأجرة تمريرٌ لا إيراد، خارج salePrice دائماً).
  deliveryFeeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).nullish(),
  deliveryFeeTender: z.object({
  method: z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]),
  reference: z.string().trim().max(100).nullish(),
  externalPaymentAttemptId: z.number().int().positive().nullish(),
  externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
  combinedWithPaymentIndex: z.number().int().min(0).nullish(),
}).nullish(),
  // زبون عابر بلا سجلّ عميل: مرجعٌ للطلب فقط (لا عميل ولا ذمّة).
  contactName: z.string().trim().max(255).nullish(),
  contactPhone: z.string().trim().max(32).nullish(),
  designImages: z.array(z.object({
    url: z.string().min(1),
    caption: z.string().max(255).nullish(),
    sortOrder: z.number().int().min(0).nullish(),
  })).max(10).default([]),
});

const receptionCheckoutSchema = z.object({
  ...checkoutChargesFields,
  payments: receptionComposedPaymentsSchema.optional(),
  branchId: z.number().int().positive(),
  shiftId: z.number().int().positive(),
  customerId: z.number().int().positive().nullish(),
  // صدق طريقة الدفع (١٨/٨): تلزم فقط حين يُقبض مالٌ الآن (حارس superRefine أدناه). سلّةٌ
  // آجلة/COD/مموَّلة بعربون محتجَز تمرّ بلا طريقة فتُختَم الفاتورة NULL = «آجل» بالاشتقاق.
  paymentMethod: receptionPaymentMethod.nullish(),
  paymentReference: z.string().trim().max(100).nullish(),
  paymentExternalPaymentAttemptId:z.number().int().positive().nullish(),
  paymentExternalPaymentDeviceId:z.string().trim().min(1).max(64).nullish(),
  paidAmount: nonNegMoneyString.nullish(),
  clientRequestId: z.string().min(1).max(60),
  // فئة سعر صريحة لكامل سلة الاستقبال (غيابها ⇒ فئة العميل الافتراضية ثم RETAIL، نمط resolveTier).
  priceTier: priceTierEnum.nullish(),
  // كوبون CRM — على البيع المباشر فقط (لا خدمات طباعة).
  couponCode: z.string().trim().min(1).max(64).nullish(),
  // ش٠ (٥/٨، V1): تقريب نقدي IQD — يسري خادمياً على البيع المباشر الخالص النقديّ فقط
  // (الحارس في receptionCheckoutService يُسقطه عن السلة المختلطة/غير النقدية حتى لو أُرسل).
  cashRoundIQD: z.boolean().optional(),
  // ش٦ — تقريب السلّة المختلطة: الواجهة تبيّت فرق السلّة كلّها في مبلغ الفاتورة الحاملة
  // وتسمّيها هنا؛ الخادم يقيّد الفرق ADJUST عليها (محروس: نقديّ + |الفرق| < ٢٥٠ + ناتجٌ موجب).
  cashRoundingOverride: z.enum(["SALE", "PRINT"]).nullish(),
  // ش٦ (V15): أجرة توصيل الطلب المقبوضة الآن أمانةً للمندوب — نقداً في الدرج حتماً.
  deliveryFeeHeld: positiveMoneyString.nullish(),
  deliveryFeeTender: z.object({
  method: z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]),
  reference: z.string().trim().max(100).nullish(),
  externalPaymentAttemptId: z.number().int().positive().nullish(),
  externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
  combinedWithPaymentIndex: z.number().int().min(0).nullish(),
}).nullish(),
  // ش٧: إسناد الطلب لمندوبٍ داخل نفس المعاملة — المتبقّي عهدةٌ عليه لا نقدٌ في الدرج.
  delivery: z.object({
    partyId: z.number().int().min(0).nullish(),
    assignedUserId: z.number().int().positive().nullish(),
    fee: nonNegMoneyString.nullish(),
    feeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).nullish(),
    recipientName: z.string().trim().max(255).nullish(),
    recipientPhone: z.string().trim().max(32).nullish(),
    address: z.string().trim().max(500).nullish(),
    governorate: z.string().trim().max(40).nullish(),
    // رقم بوليصة شركة التوصيل — نصّ للحفاظ على الأصفار البادئة؛ إلزام الشركة داخل الخدمة.
    externalTrackingRef: z.string().trim().max(100).nullish(),
  }).nullish(),
  // الاستقبال (٨/٨): تأكيد الموظّف توفّر الأصناف غير المجرودة فيزيائياً (بيع بالسالب لطلب COD في وضع الافتتاح).
  openingSellUnavailableConfirmed: z.boolean().optional(),
  // نمط دفع الفاتورة (PREPAID/COD/CREDIT) — يميّز الحجز والدفع عند الاستلام عن البيع الآجل.
  paymentMode: z.enum(["PREPAID", "COD", "CREDIT"]).nullish(),
  // بيع مباشر بدون عربون: المقبوض أقلّ من إجمالي البضاعة/الطباعة بلا توصيل ⇒ المتبقّي ذمّةٌ على
  // عميل استقبال فعّال بهوية مكتملة (اسم + هاتف عراقي). التفويض الخادمي محصور في checkoutReception.
  deferredDirect: z.boolean().optional(),
  // ش١ (م٦): اعتماد مديرٍ للخصم اليدويّ >١٠٪ (شارة باركود / PIN / بريد وكلمة مرور).
  managerApproval: managerApprovalSchema.optional(),
  // ٥/٨ — زبونٌ عابر: اسمٌ وهاتفٌ مرجعيّان يُكتبان على الفاتورة نفسها بلا إنشاء عميل ولا ذمّة.
  // يحلّان محلّ إجبار الكاشير على إنشاء عميلٍ لكل بيعٍ نقديّ (وكان يفشل بـFORBIDDEN لأدوارٍ
  // تفتح محطة الاستقبال بلا صلاحية crm=FULL، فيسقط الاسم والهاتف بعد الطباعة تماماً).
  contactName: z.string().trim().max(255).nullish(),
  contactPhone: z.string().trim().max(32).nullish(),
  regularSale: z.object({
    lines: z.array(z.object({
      variantId: z.number().int().positive(),
      productUnitId: z.number().int().positive(),
      quantity: quantityString,
      discountPercent: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
      // ترويج/كوبون (نمط POS.tsx buildSaleLine): سعر قائمة صحيح الدينار + خصم صريح، يتحقّق منه
      // الخادم مقابل العرض الفعلي (sale/create.ts) بلا رفضٍ لو تغيّر العرض بين العرض والحفظ.
      unitPriceOverride: nonNegMoneyString.optional(),
      discountAmount: nonNegMoneyString.optional(),
      promotionId: z.number().int().positive().nullish(),
      promotionDiscount: nonNegMoneyString.optional(),
      cashierDiscountAmount: nonNegMoneyString.optional(),
      recipeSelections: recipeSelectionsSchema.optional(),
    })).min(1),
    amount: positiveMoneyString,
    // ٢٣/٨ — خصمُ رأس الفاتورة على البيع المباشر (سلطةُ كاشيرٍ إلى ١٥٪، فوقه اعتمادُ مدير):
    // مبلغٌ مطلق (لا نسبة) يمرَّر لـcreateSaleInTx كما في POS.tsx تماماً، فيدخل computeInvoiceTotals
    // ويحرسه invoiceDiscountExceedsThreshold على الإجماليّ. المتّجهةُ الوحيدة لخصم فاتورةٍ في
    // الاستقبال — كوبون/سطر يظلّان مسارَي خصمٍ مستقلَّين.
    invoiceDiscount: nonNegMoneyString.optional(),
  }).nullish(),
  printSale: z.object({
    lines: z.array(z.object({
      variantId: z.number().int().positive(),
      productUnitId: z.number().int().positive(),
      quantity: quantityString,
      unitPriceOverride: nonNegMoneyString.optional(),
      discountPercent: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
      recipeSelections: recipeSelectionsSchema.optional(),
    })).min(1),
    amount: positiveMoneyString,
    invoiceDiscount: nonNegMoneyString.optional(),
  }).nullish(),
  workOrders: z.array(receptionWorkOrderSchema).max(50).default([]),
}).superRefine((input, ctx) => {
  if(!hasCheckoutCharges(input)&&input.payments?.some(leg=>!money(leg.amount).gt(0)))ctx.addIssue({code:z.ZodIssueCode.custom,path:["payments"],message:"مبلغ دفعة البضاعة يجب أن يكون موجباً"});
  if (!input.regularSale && !input.printSale && input.workOrders.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "السلة فارغة" });
  }
  if (input.workOrders.length > 0 && input.customerId == null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["customerId"],
      message: "أوامر الشغل تتطلب عميلاً محفوظاً مع اسم ورقم هاتف",
    });
  }
  // صدق طريقة الدفع: قبضٌ موجب بلا طريقة = إدخالٌ ناقص (والعكس — طريقةٌ بلا قبض — تُهمَل
  // في الخدمة بدل أن تُختَم كذباً على الفاتورة).
  if (!input.payments && money(input.paidAmount ?? "0").gt(0) && !input.paymentMethod) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["paymentMethod"],
      message: "حدّد طريقة القبض للمبلغ المستلم",
    });
  }
  if (
    !input.payments &&
    money(input.paidAmount ?? "0").gt(0) &&
    input.paymentMethod != null &&
    input.paymentMethod !== "CASH" &&
    input.deliveryFeeTender?.combinedWithPaymentIndex == null &&
    (!input.paymentExternalPaymentAttemptId || !input.paymentExternalPaymentDeviceId)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["paymentExternalPaymentAttemptId"],
      message: "اكد الدفع الخارجي قبل اتمام قبض الاستقبال",
    });
  }
  for (let index = 0; index < input.workOrders.length; index += 1) {
    const order = input.workOrders[index];
    if (!input.payments && money(order.deposit ?? "0").gt(0) && (order.paymentMethod ?? null) !== (input.paymentMethod ?? null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["workOrders", index, "paymentMethod"], message: "طريقة دفع العربون لا تطابق طريقة دفع العملية" });
    }
  }
});

/**
 * يربط عميل أمر الشغل بمحادثة واتساب جاهزة في صندوق القنوات. الربط أثر تشغيلي لاحق
 * للالتزام المالي؛ فشله لا يُرجع أمراً/فاتورة التزما فعلاً، لذلك يستعمله المستهلكون best-effort.
 */
async function ensureWorkOrderWhatsAppConversation(input: {
  branchId: number;
  customerId: number | null | undefined;
  receptionChannel?: string | null;
  channelHandle?: string | null;
}) {
  if (input.customerId == null) return;
  const db = getDb();
  if (!db) return;
  const customer = (await db.select({
    name: customers.name,
    phone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
  }).from(customers).where(eq(customers.id, input.customerId)).limit(1))[0];
  if (!customer) return;
  const rawPhone = input.receptionChannel === "WHATSAPP" && input.channelHandle?.trim()
    ? input.channelHandle.trim()
    : customer.phone;
  if (!rawPhone || rawPhone.replace(/\D/g, "").length < 6) return;
  const handle = normalizeIraqPhoneE164(rawPhone).replace(/^\+/, "");
  if (!handle) return;
  await upsertConversation({
    branchId: input.branchId,
    channel: "WHATSAPP",
    channelHandle: handle,
    customerId: input.customerId,
    displayName: customer.name,
  });
}

/** حاجز خادمي: المعرّف وحده لا يكفي؛ أمر الشغل يجب أن يبقى قابلاً للاتصال حتى مع عميل قديم. */
async function assertWorkOrderCustomerReady(customerId: number) {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const customer = (await db.select({
    id: customers.id,
    isActive: customers.isActive,
    phone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
  }).from(customers).where(eq(customers.id, customerId)).limit(1))[0];
  if (!customer || !customer.isActive) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "العميل غير موجود أو معطّل" });
  }
  if (!customer.phone || customer.phone.replace(/\D/g, "").length < 6) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "رقم هاتف العميل مطلوب قبل حفظ أمر الشغل",
    });
  }
}

/** حالات أمر الشغل — مطابقة حرفياً لـmysqlEnum("workOrderStatus") في drizzle/schema.ts:1443. */
const woStatus = z.enum(["RECEIVED", "IN_PROGRESS", "READY", "DELIVERED", "CANCELLED"]);
/** الحالات النشطة (غير النهائية) — ما يعنى به الفنّي في محطة التنفيذ. */
export const WO_ACTIVE_STATUSES = ["RECEIVED", "IN_PROGRESS", "READY"] as const;

// استخدام ! كحرف هروب بـ ESCAPE '!' — بديل آمن عن \ (لا يُصاب بـNO_BACKSLASH_ESCAPES MySQL mode). نمط inventoryRouter.
const escLike = (s: string) => s.replace(/[!%_]/g, "!$&");

/** فلاتر القائمة/العدّادات المشتركة — تُبنى شروطاً واحدة كي لا تنحرف البطاقات عن الجدول. */
const woListFilters = {
  customerId: z.number().int().positive().optional(),
  q: z.string().trim().max(120).optional(),
  /** نطاق تاريخ الإنشاء YYYY-MM-DD (شامل لليوم بحدود UTC — إطار businessDay). */
  from: z.string().optional(),
  to: z.string().optional(),
  // اِستقبال (٤/٨): نطاق تاريخ **التسليم الفعلي** — مستقلّ عن from/to (تاريخ الإنشاء). قسم «سُلِّمت
  // اليوم» في ReceptionOrderQueue يحتاج أوامر سُلِّمت اليوم بصرف النظر عن تاريخ إنشائها (قد يكون
  // الأمر أُنشئ أمس وسُلِّم اليوم) — from/to كانا سيُخفيانه صامتاً لو استُعملا هنا.
  deliveredFrom: z.string().optional(),
  deliveredTo: z.string().optional(),
  /** فلتر الفنّي المسؤول — لا يوسّع النطاق: عزل الفرع/الموظف القائم يبقى حاكماً فوقه. */
  assignedTo: z.number().int().positive().optional(),
  /**
   * **«لم يحضر أصحابها»** (ش٤): أوامرُ `READY` مضى على **جاهزيّتها** كذا يوماً بلا تسليم.
   *
   * ولحظةُ الجاهزية **مشتقّة** لا عمود: `workStartedAt + workSeconds` — صحيحةٌ لأنّ
   * `markWorkOrderReady` هو الكاتبُ الوحيد لـ`workSeconds` (يحسبه `TIMESTAMPDIFF` من البدء
   * حتى لحظته). فلا عمودَ رابعَ يُضاف ولا كاتبَ جديدَ ينجرف.
   */
  awaitingPickupDays: z.number().int().min(1).max(365).optional(),
};
/** يحوّل فلاتر q/from/to/deliveredFrom/deliveredTo/assignedTo إلى شروط SQL — q على رقم الأمر/العنوان/اسم العميل (join العملاء قائم). */
export function buildWoFilterConds(input: { customerId?: number; q?: string; from?: string; to?: string; deliveredFrom?: string; deliveredTo?: string; assignedTo?: number; awaitingPickupDays?: number } | undefined): SQL[] {
  const conds: SQL[] = [];
  const search = input?.q?.trim();
  if (search) {
    const pat = `%${escLike(search)}%`;
    const sfx = phoneSuffix10(search);
    const searchConds = [
      sql`${workOrders.orderNumber} LIKE ${pat} ESCAPE '!'`,
      sql`${workOrders.title} LIKE ${pat} ESCAPE '!'`,
      sql`${customers.name} LIKE ${pat} ESCAPE '!'`,
      sql`coalesce(${customers.phone}, '') LIKE ${pat} ESCAPE '!'`,
      sql`coalesce(${customers.phone2}, '') LIKE ${pat} ESCAPE '!'`,
      sql`coalesce(${customers.phone3}, '') LIKE ${pat} ESCAPE '!'`,
      sql`coalesce(${customers.whatsapp}, '') LIKE ${pat} ESCAPE '!'`,
      sql`coalesce(${workOrders.deliveryPhone}, '') LIKE ${pat} ESCAPE '!'`,
      sql`coalesce(${workOrders.contactPhone}, '') LIKE ${pat} ESCAPE '!'`,
    ];
    if (sfx) {
      const sfxPat = `%${escLike(sfx)}%`;
      searchConds.push(
        sql`coalesce(${customers.phone}, '') LIKE ${sfxPat} ESCAPE '!'`,
        sql`coalesce(${customers.phone2}, '') LIKE ${sfxPat} ESCAPE '!'`,
        sql`coalesce(${customers.whatsapp}, '') LIKE ${sfxPat} ESCAPE '!'`,
        sql`coalesce(${workOrders.deliveryPhone}, '') LIKE ${sfxPat} ESCAPE '!'`,
        sql`coalesce(${workOrders.contactPhone}, '') LIKE ${sfxPat} ESCAPE '!'`,
      );
    }
    conds.push(or(...searchConds)!);
  }
  if (input?.from) {
    const from = new Date(input.from);
    if (!isNaN(from.getTime())) conds.push(gte(workOrders.createdAt, from));
  }
  if (input?.to) {
    // شامل لليوم: < بداية اليوم التالي بـUTC (نمط movementsRich — حتميّ مهما كانت منطقة عملية Node).
    const to = new Date(input.to);
    if (!isNaN(to.getTime())) {
      const next = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate() + 1));
      conds.push(lt(workOrders.createdAt, next));
    }
  }
  if (input?.deliveredFrom) {
    const from = new Date(input.deliveredFrom);
    if (!isNaN(from.getTime())) conds.push(gte(workOrders.deliveredAt, from));
  }
  if (input?.deliveredTo) {
    const to = new Date(input.deliveredTo);
    if (!isNaN(to.getTime())) {
      const next = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate() + 1));
      conds.push(lt(workOrders.deliveredAt, next));
    }
  }
  if (input?.assignedTo != null) conds.push(eq(workOrders.assignedTo, input.assignedTo));
  if (input?.customerId != null) conds.push(eq(workOrders.customerId, input.customerId));
  if (input?.awaitingPickupDays != null) {
    // الأمرُ جاهزٌ فعلاً، ولحظةُ جاهزيّته أقدمُ من العتبة. `workSeconds IS NULL` تُستبعَد صراحةً:
    // جاهزيّةٌ بلا مؤقّت (بياناتٌ قديمة) لا يُعرف عمرُها ⇒ ادّعاؤها «متأخّرة» كذبٌ، وادّعاؤها
    // «حديثة» كذبٌ آخر — إخراجُها من الفلتر هو الصادق، وتبقى مرئيّةً في القائمة بلا فلتر.
    conds.push(
      sql`${workOrders.status} = 'READY' AND ${workOrders.workStartedAt} IS NOT NULL AND ${workOrders.workSeconds} IS NOT NULL
          AND ${excludeDispatchedReadySql()}
          AND DATE_ADD(${workOrders.workStartedAt}, INTERVAL ${workOrders.workSeconds} SECOND)
              < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${input.awaitingPickupDays} DAY)`,
    );
  }
  return conds;
}
/**
 * اِستقبال (تكامل التوصيل، ٤/٨): رؤية حالة الإرسالية/الجهة داخل قوائم أوامر الشغل — **نفس بوّابة**
 * `deliveryReadProcedure` بالضبط (`requireModule("store","READ")`) كي لا ينحرف من يرى DeliveryHub
 * عمّن يرى نفس المعلومة مضمّنةً في شاشة الاستقبال (defense-in-depth، نمط canSeeCostForUser).
 */
function canSeeDeliveryForUser(user: { role: string; permissionsOverride?: unknown }): boolean {
  if (user.role === "admin") return true;
  const override = (user.permissionsOverride as any) ?? null;
  if (hasModuleAccess(user.role, override, "store", "READ")) return true;
  // ١٨/٨ (بلاغ المالك: «لا تظهر… ولا حتى لفنّي المطبعة»): **مشغّل المحطة** (`workorders:FULL`)
  // هو من يُسنِد الطلب للمندوب فعلاً؛ إخفاءُ حالةِ ما أسنده عنه ليس تشديداً بل عمًى تشغيليّ —
  // يرى الأمر «جاهز» ولا يعلم أنّه خرج، فيسحبه في الكانبان أو يحاول إسناده ثانيةً.
  // النطاق هنا **معلومةٌ مضمّنة** (حالة/جهة/رقم الإرسالية) لا شاشةُ DeliveryHub وتسوياتها؛
  // فتحُها لمن يشغّل الإسناد يوافق الحاجة بلا توسيع وحدة المتجر. قالب `print_operator` بلا
  // مفتاح `store` إطلاقاً وكان يسقط إلى NONE صامتاً.
  return workOrdersFullAccess(user);
}

/**
 * مشغّلُ المحطّة فعلاً (`workorders:FULL`) — بوّابةُ «طابور الفرع». دالّةٌ مستقلّة عن
 * `canSeeDeliveryForUser` عمداً: هذه تُجيب «هل يعمل في المحطّة؟» وتلك تُجيب «هل يرى حالة التوصيل؟».
 */
function workOrdersFullAccess(user: OperationUser, scopePath = "workOrders.list"): boolean {
  if (user.role === "admin" || user.isOwner) return true;
  if (hasOperationPolicy(user)) return operationRecordScope(user, scopePath) === "BRANCH" || (!!user.resolvedOperationPolicy && summarizeOperationModules(user.resolvedOperationPolicy).workorders === "FULL");
  return hasModuleAccess(user.role, (user.permissionsOverride as never) ?? null, "workorders", "FULL");
}

function assertWorkOrderRecordOwnerScope(
  wo: { createdBy: number | null; assignedTo: number | null },
  ctx: { user: OperationUser; scopedOwnerId: number | null },
  scopePath: string,
): void {
  if (ctx.scopedOwnerId == null) return;
  const isCreator = wo.createdBy != null && Number(wo.createdBy) === ctx.scopedOwnerId;
  const isAssignee = wo.assignedTo != null && Number(wo.assignedTo) === ctx.scopedOwnerId;
  const explicitOwnScope =
    hasOperationPolicy(ctx.user) && operationRecordScope(ctx.user, scopePath) === "OWN";
  const canInspectUnassignedQueue =
    wo.assignedTo == null && !explicitOwnScope && workOrdersFullAccess(ctx.user, scopePath);
  if (!isCreator && !isAssignee && !canInspectUnassignedQueue) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "لا تملك صلاحية عرض أمر الشغل هذا",
        why: "نطاق صلاحيتك محصور بأوامر الشغل التي أنشأتها أو المسندة إليك فقط",
        doThis: "استعرض أوامرك الخاصة أو اطلب من مشرف الفرع مراجعة الأمر",
      }),
    });
  }
}

/**
 * أيحقّ لهذا الفاعل رؤيةُ **أرصدة الأدراج** بالأرقام؟ (مراجعة Codex P2)
 *
 * نقطتا التمهيد محروستان ببوّابة الفعل (`workorders`/`store`) عمداً — كي لا يُعطَّل فعلٌ
 * مصرَّحٌ به لمن لا يملك الخزينة. لكنّ ذلك **لا يمنحه سطحَ الخزينة**: الرقمُ الدقيق يبقى
 * خلف `treasury:READ`، ومن دونه يكفيه علَمُ `sufficient` لاختيارٍ صائب. (كان `sales_rep` —
 * بلا صندوق — يتلقّى أرصدةَ كلّ درجٍ مفتوحٍ بالفرع، وهو نقضٌ لعزل الأدراج المقرَّر في تدقيق ٢/٧.)
 */
function maySeeDrawerCash(user: { role?: string | null; permissionsOverride?: unknown }): boolean {
  // المنطقُ نفسه انتقل إلى `@shared/workOrderControlAuthority` لأنّ `controlPreflight` صار
  // يحتاجه أيضاً — نسختان لسياسة إفصاحٍ واحدة تنجرفان حتماً (§٥).
  return sharedMaySeeDrawerCash(user.role ?? "", (user.permissionsOverride ?? null) as never);
}

export const workOrderRouter = router({
  /**
   * ⚠️ **بوّابةُ التمهيد = بوّابةُ أوسعِ فعلٍ يقودُ إليه** (`workordersExecProcedure`، ١/٩/٢٦):
   * فنّي المطبعة صار يملك **طلبَ الإلغاء** (قرار المالك)، وتمهيدُه هو ما يُخبره أيحتاج اعتماد
   * مديرٍ أم لا. إبقاؤه على بوّابة الكاشير كان يُنتج FORBIDDEN ⇒ زرٌّ ظاهرٌ لا يفعل شيئاً —
   * نفسُ عطب «الشاشة تحجب ما يملكه الخادم» (#911). وحجبُ أرصدة الأدراج ليس شأنَ هذه النقطة:
   * منتقي الدرج يقرأ `refundPreflight` الذي يُخفي الرقمَ عمّن لا يملك `treasury:READ`.
   */
  controlPreflight: workordersExecProcedure
    .input(z.object({ workOrderId: z.number().int().positive() }))
    .query(({ input, ctx }) => getWorkOrderControlPreflight(input.workOrderId, {
      userId: ctx.user.id,
      branchId: ctx.user.branchId ?? 0,
      role: ctx.user.role,
      permissionsOverride: ctx.user.permissionsOverride,
    })),

  /**
   * `workordersExecProcedure` ثمّ **تضييقٌ داخل الخدمة بحسب نوع الطلب**: الإلغاءُ وحده مفتوحٌ
   * لفنّي المطبعة، والتعديلُ التجاريّ/المادّيّ وعكسُ التسليم يبقى على كاشير/مدير
   * (`mayRequestWorkOrderControl`). التضييقُ في الخدمة لا في الراوتر كي لا تُعمى قناةٌ أخرى.
   */
  requestControl: workordersExecProcedure
    .input(z.discriminatedUnion("requestType", [
      z.object({
        requestType: z.literal("COMMERCIAL_EDIT"),
        requestKey: z.string().trim().min(1).max(120),
        workOrderId: z.number().int().positive(),
        baseVersion: z.number().int().positive(),
        reason: workOrderControlReason,
        payload: workOrderCommercialPayload,
      }),
      z.object({
        requestType: z.literal("MATERIAL_ADJUST"),
        requestKey: z.string().trim().min(1).max(120),
        workOrderId: z.number().int().positive(),
        baseVersion: z.number().int().positive(),
        reason: workOrderControlReason,
        payload: workOrderMaterialPayload,
      }),
      z.object({
        requestType: z.literal("CANCEL"),
        requestKey: z.string().trim().min(1).max(120),
        workOrderId: z.number().int().positive(),
        baseVersion: z.number().int().positive(),
        reason: workOrderControlReason,
        payload: workOrderCancelPayload,
      }),
      z.object({
        requestType: z.literal("REVERSE_DELIVERY"),
        requestKey: z.string().trim().min(1).max(120),
        workOrderId: z.number().int().positive(),
        baseVersion: z.number().int().positive(),
        reason: workOrderControlReason,
        payload: workOrderReversePayload,
      }),
      z.object({
        requestType: z.literal("REOPEN_STATUS"),
        requestKey: z.string().trim().min(1).max(120),
        workOrderId: z.number().int().positive(),
        baseVersion: z.number().int().positive(),
        reason: workOrderControlReason,
        payload: workOrderReopenStatusPayload,
      }),
    ]))
    .mutation(({ input, ctx }) => requestWorkOrderControl(input, {
      userId: ctx.user.id,
      branchId: ctx.user.branchId ?? 0,
      role: ctx.user.role,
      permissionsOverride: ctx.user.permissionsOverride,
    })),

  pendingControlRequests: workordersManagerProcedure.query(({ ctx }) =>
    listPendingWorkOrderControls({
      userId: ctx.user.id,
      branchId: ctx.user.branchId ?? 0,
      role: ctx.user.role,
    })),

  orderPendingControls: workordersExecProcedure
    .input(z.object({ workOrderId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      listWorkOrderControlsForOrder(input.workOrderId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      })),

  controlRequest: workordersManagerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(({ input, ctx }) => getWorkOrderControlRequest(input.id, {
      userId: ctx.user.id,
      branchId: ctx.user.branchId ?? 0,
      role: ctx.user.role,
    })),

  /**
   * **الاعتمادُ يقبل رافدَ ردٍّ بديلاً** (بلاغ المالك ٢/٩/٢٦): الطالبُ اختار الدرج ساعةَ الطلب،
   * وفُرِّغ الدرجُ بالبيع قبل الاعتماد، فوقف المديرُ أمام «رصيد الدرج أقل من المطلوب» وحمولةٍ
   * مبصومةٍ لا تُعدَّل. الحقولُ الثلاثة اختيارية: غيابُها = تنفيذُ ما أقرّه الطالب حرفياً
   * (السلوك القائم بلا تغيير). ⛔ ولا تمسّ الشروطَ المادّية — تلك يحرسها `payloadHash`.
   */
  approveControl: workordersManagerProcedure
    .input(z.object({
      id: z.number().int().positive(),
      note: z.string().trim().max(500).nullish(),
      refundRail: z.enum(REFUND_RAILS).nullish(),
      refundShiftId: z.number().int().positive().nullish(),
      refundReference: z.string().trim().max(100).nullish(),
    }))
    .mutation(({ input, ctx }) => approveWorkOrderControlRequest(input.id, {
      userId: ctx.user.id,
      branchId: ctx.user.branchId ?? 0,
      role: ctx.user.role,
      isOwner: Boolean(ctx.user.isOwner),
    }, input.note, {
      refundRail: input.refundRail ?? null,
      refundShiftId: input.refundShiftId ?? null,
      refundReference: input.refundReference ?? null,
    })),

  rejectControl: workordersManagerProcedure
    .input(z.object({ id: z.number().int().positive(), reason: workOrderControlReason }))
    .mutation(({ input, ctx }) => rejectWorkOrderControlRequest(input.id, {
      userId: ctx.user.id,
      branchId: ctx.user.branchId ?? 0,
      role: ctx.user.role,
      isOwner: Boolean(ctx.user.isOwner),
    }, input.reason)),

  withdrawControl: workordersExecProcedure
    .input(z.object({ id: z.number().int().positive(), reason: z.string().trim().max(500).nullish() }))
    .mutation(({ input, ctx }) => withdrawWorkOrderControlRequest(input.id, {
      userId: ctx.user.id,
      branchId: ctx.user.branchId ?? 0,
      role: ctx.user.role,
    }, input.reason)),

  // §٧ IDOR: الكاشير لا يجب أن يرى أوامر فروع أخرى. branchScopedProcedure يحقن
  // scopedBranchId=null للأدمن، ورقم الفرع للمدير وغيره.
  list: workordersReadProcedure
    .input(
      z
        .object({
          limit: z.number().int().positive().max(500).default(100), // تدقيق ٣/٨: سقف صريح ضدّ DoS الذاكرة.
          branchId: z.number().int().positive().optional(),
          // ترشيح خادميّ بالحالة — لمحطة التنفيذ ولأي شاشة تريد «العمل النشط» وحده.
          // ⚠️ لماذا: القائمة تُرتَّب desc(id) وتُقتطع بـlimit، والحالات النهائية (DELIVERED/
          // CANCELLED) تتراكم بلا سقف ⇒ نافذة الـN الأحدث تمتلئ بالتاريخ فيسقط **عملٌ نشط**
          // من الشاشة بصمت (أمرٌ في الطابور لا يظهر للفنّي = ضرر تشغيليّ لا مجرّد بطء).
          // الترشيح خادمياً يجعل مجموعة العمل النشط صغيرةً بطبيعتها وكاملةً دائماً.
          statuses: z.array(woStatus).min(1).optional(),
          /** أوامر مُسنَدة للمستخدم الحالي فقط (هوية من ctx — لا تُقبل من العميل: منع IDOR). */
          assignedToMe: z.boolean().optional(),
          /** أوامر غير مُسنَدة لأحد (الطابور العام المشترك). */
          unassignedOnly: z.boolean().optional(),
          /**
           * **طابور الفرع** (قرار المالك ١٩/٨): الشاشات التشغيلية — الكانبان وطابور المحطّة —
           * تعرض أوامر الفرع كلّها لا ما أنشأه الموظّف وحده. موظّفةُ استقبالٍ لا ترى طلبات
           * زميلتها كانت تعجز عن الردّ على زبونٍ سألها عن طلبٍ استقبلته الوردية السابقة.
           *
           * يُسقط **عزل الموظّف وحده**؛ وعزلُ الفرع يبقى حاكماً دائماً (`scopedBranchId`).
           * وبوّابته `workorders:FULL` — أي مَن يعمل في المحطّة فعلاً، لا كل من يقرأ الوحدة.
           * والعزل الماليّ (فواتيره/مبيعاته/تقاريره) **لا يتأثّر**: مسارُه `sales` لا هذا.
           */
          branchQueue: z.boolean().optional(),
          /** استبعاد طلبات READY المُسنَدة فعلياً لإرسالية توصيل نشطة من عرض الكانبان. */
          excludeDispatchedReady: z.boolean().optional(),
          ...woListFilters,
          // keyset للتصدير الكامل: id < cursor مع الحفاظ على الشكل المُعاد مصفوفةً صرفة
          // (WorkOrderStation وشاشات أخرى تعتمد RouterOutputs["workOrders"]["list"] مصفوفة).
          // صفحة أقصر من limit = النهاية؛ آخر id في الصفحة = cursor التالي.
          cursor: z.number().int().positive().optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return [];
      // إن كان للمستخدم نطاق فرع ⇒ نُجبره ولا نسمح بالمرور حوله. للمرتفعين يطبَّق الفلتر إن أُعطي.
      const effectiveBranchId = ctx.scopedBranchId ?? input?.branchId;
      const branchCond = effectiveBranchId != null ? eq(workOrders.branchId, effectiveBranchId) : undefined;
      // عزل الموظف: غير المرتفعين يرون أوامرهم فقط — ما أنشأوه (الكاشير) أو المُسنَد إليهم (الفني).
      // admin/manager (scopedOwnerId=null) يرون كل أوامر النطاق.
      // ⚠️ استثناء الطابور غير المُسنَد من **عزل الموظف** (عزل الفرع يبقى ساريًا دائماً):
      // «الطابور العام» في محطة التنفيذ أوامرُ **لا مالك لها بعد** (assignedTo IS NULL)، ينشئها
      // الكاشير ليسحبها أيّ فنّي. عزل الموظف (PR #57، ٢٤/٦) طُبّق على workOrders.list في نفس يوم
      // إطلاق المحطة فصار الشرط `createdBy=me OR assignedTo=me` يُخفي هذا الطابور عن الفنّيين
      // كلياً — بينما `claim` يسمح لهم بسحبه (workordersExecProcedure) ⇒ زرُّ سحبٍ لعملٍ لا يُرى.
      // العطل صامت (طابور فارغ يبدو «لا عمل» لا «عملٌ محجوب»). الاستثناء ضيّق عمداً: يسري فقط
      // حين unassignedOnly=true ⇒ لا يكشف سجلَّ أيّ موظفٍ آخر (الأمر بلا مالك بحكم التعريف).
      // سياسة عزل سجلّات الموظف (٢٤/٦) تبقى كما هي لكل ما عداه.
      const canonical = hasOperationPolicy(ctx.user);
      const fullStationAccess = workOrdersFullAccess(ctx.user, "workOrders.list");
      const sharedQueue = input?.unassignedOnly === true && (!canonical || fullStationAccess);
      const branchQueue = input?.branchQueue === true && fullStationAccess;
      const ownerCond =
        ctx.scopedOwnerId != null && !sharedQueue && !branchQueue
          ? or(eq(workOrders.createdBy, ctx.scopedOwnerId), eq(workOrders.assignedTo, ctx.scopedOwnerId))
          : undefined;
      const extra = [
        input?.statuses?.length ? inArray(workOrders.status, input.statuses) : undefined,
        // الهوية من ctx حصراً — لا userId من العميل (وإلا قرأ فنّيٌّ أوامر غيره).
        input?.assignedToMe ? eq(workOrders.assignedTo, Number(ctx.user!.id)) : undefined,
        sharedQueue ? isNull(workOrders.assignedTo) : undefined,
        input?.excludeDispatchedReady === true ? excludeDispatchedReadySql() : undefined,
        input?.cursor != null ? lt(workOrders.id, input.cursor) : undefined,
      ].filter(Boolean) as SQL[];
      const allConds = [branchCond, ownerCond, ...extra, ...buildWoFilterConds(input)].filter(Boolean) as SQL[];
      const whereCond = allConds.length ? and(...allConds) : undefined;
      // لوحة الكانبان: نُرجع كل ما تحتاجه البطاقة (أولوية/قناة/مسؤول/هاتف العميل/عربون).
      const rows = await db
        .select({
          id: workOrders.id,
          branchId: workOrders.branchId,
          customerId: workOrders.customerId,
          // ش٥: ملخص الطلب الجامع مشتقّ من المسوّدة، كي تعرض نقاط الدخول حالة الطلب كاملة.
          draftId: workOrders.draftId,
          draftNumber: sql<string | null>`(
            SELECT rd.draftNumber FROM receptionDrafts rd
            WHERE rd.id = ${workOrders.draftId}
            LIMIT 1
          )`,
          draftTotalCount: sql<number>`(
            SELECT COUNT(*) FROM workOrders wo_draft
            WHERE wo_draft.draftId = ${workOrders.draftId}
              AND wo_draft.workOrderStatus <> 'CANCELLED'
          )`,
          draftReadyCount: sql<number>`(
            SELECT COUNT(*) FROM workOrders wo_draft_ready
            WHERE wo_draft_ready.draftId = ${workOrders.draftId}
              AND wo_draft_ready.workOrderStatus IN ('READY', 'DELIVERED')
          )`,
          orderNumber: workOrders.orderNumber,
          title: workOrders.title,
          customizationText: workOrders.customizationText,
          quantity: workOrders.quantity,
          status: workOrders.status,
          // الموجة ١ (0292): إشارةُ الفنّيّ داخل المرحلة — تُعرض كنقطةٍ ملوّنة على البطاقة.
          kanbanState: workOrders.kanbanState,
          blockedReason: workOrders.blockedReason,
          priority: workOrders.priority,
          receptionChannel: workOrders.receptionChannel,
          salePrice: workOrders.salePrice,
          deposit: workOrders.deposit, invoiceId: workOrders.invoiceId,
          invoiceNumber: invoices.invoiceNumber,
          invoiceHasDelivery: invoices.hasDelivery,
          invoiceDeliveryAddress: invoices.deliveryAddress,
          invoiceDeliveryPhone: invoices.deliveryPhone,
          invoiceDeliveryGovernorate: invoices.deliveryGovernorate,
          invoicePlannedDeliveryFee: invoices.plannedDeliveryFee,
          invoiceDeliveryFeeCollection: invoices.deliveryFeeCollection,
          invoicePaymentMode: invoices.paymentMode,
          paymentMode: workOrders.paymentMode,
          dueDate: workOrders.dueDate,
          createdAt: workOrders.createdAt,
          // SLA age (Slice 5، ٢٨/٨/٢٦): يُحسَب على العميل من هذه الحقول عبر
          // `computeStateAgeMinutes` (shared/orderSla.ts) — READY = workStartedAt + workSeconds.
          workStartedAt: workOrders.workStartedAt,
          workSeconds: workOrders.workSeconds,
          deliveredAt: workOrders.deliveredAt,
          updatedAt: workOrders.updatedAt,
          createdBy: workOrders.createdBy,
          createdByName: workOrderCreatorDisplayName,
          assignedTo: workOrders.assignedTo,
          assigneeName: users.name,
          customerName: customers.name,
          customerPhone: sql<string | null>`COALESCE(CASE WHEN ${workOrders.hasDelivery} THEN NULLIF(${workOrders.deliveryPhone}, '') ELSE NULL END, NULLIF(${workOrders.contactPhone}, ''), NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
          // لملصق الشحن من بطاقة اللوحة (طباعة عنوان التوصيل بلا فتح التفاصيل).
          hasDelivery: workOrders.hasDelivery,
          deliveryAddress: workOrders.deliveryAddress,
          deliveryPhone: workOrders.deliveryPhone,
          deliveryCost: workOrders.deliveryCost,
          // Slice E (٢٩/٨/٢٦): رسالة واتساب من قائمة الطلبات تحتاج مَن يقبض الأجرة لتصرّح
          // بإجماليّ ما يدفعه العميل للمندوب (COURIER يجمع، COUNTER/SHOP لا).
          deliveryFeeCollection: workOrders.deliveryFeeCollection,
          // اِستقبال (٤/٨): حالة الإرسالية إن وُجدت — لطابور الاستقبال («جاهز» ⇐ تحت التسليم/الإرسال
          // ⇐ مُرسَل لجهة X). NULL طبيعي لأغلب الصفوف (لم تُرسَل بعد). تُحجب أدناه بحسب canSeeDeliveryForUser.
          consignmentId: sql<number | null>`COALESCE(${deliveryConsignments.id}, ${consignmentByInv.id})`,
          consignmentStatus: sql<typeof deliveryConsignments.$inferSelect["status"] | null>`COALESCE(${deliveryConsignments.status}, ${consignmentByInv.status})`,
          // ١٨/٨: حالةُ **الطرد** — بها وحدها يُعرَف «مُسنَد لم يخرج» من «بالطريق» من «تعذّر»
          // (`deriveWoDeliveryState`). كانت الشاشة ترى حالة الإغلاق فقط فتقول «مُرسَل» لكلّها.
          parcelStatus: sql<typeof deliveryConsignments.$inferSelect["parcelStatus"] | null>`COALESCE(${deliveryConsignments.parcelStatus}, ${consignmentByInv.parcelStatus})`,
          consignmentNumber: sql<string | null>`COALESCE(${deliveryConsignments.consignmentNumber}, ${consignmentByInv.consignmentNumber})`,
          courierDeliveredAt: sql<Date | null>`COALESCE(${deliveryConsignments.courierDeliveredAt}, ${consignmentByInv.courierDeliveredAt})`,
          deliveryPartyId: sql<number | null>`COALESCE(${deliveryConsignments.partyId}, ${consignmentByInv.partyId})`,
          deliveryPartyName: sql<string | null>`COALESCE(${deliveryParties.name}, ${partyByInv.name})`,
        })
        .from(workOrders)
        .leftJoin(customers, eq(workOrders.customerId, customers.id))
        .leftJoin(workOrderCreatorUser, eq(workOrders.createdBy, workOrderCreatorUser.id))
        .leftJoin(users, eq(workOrders.assignedTo, users.id))
        .leftJoin(
          deliveryConsignments,
          activeWorkOrderConsignmentJoinCondition(),
        )
        .leftJoin(deliveryParties, eq(deliveryConsignments.partyId, deliveryParties.id))
        .leftJoin(consignmentByInv, activeInvoiceConsignmentJoinCondition)
        .leftJoin(partyByInv, eq(consignmentByInv.partyId, partyByInv.id))
        .leftJoin(invoices, eq(workOrders.invoiceId, invoices.id))
        .where(whereCond)
        .orderBy(desc(workOrders.id))
        .limit(input?.limit ?? 100);

      // صورة مصغّرة لكل أمر = أوّل صورة (حسب sortOrder) — استعلام واحد لكل الصفحة.
      const ids = rows.map((r) => Number(r.id));
      const thumbs = new Map<number, string>();
      if (ids.length) {
        const imgs = await db
          .select({ workOrderId: workOrderImages.workOrderId, url: workOrderImages.url })
          .from(workOrderImages)
          .where(inArray(workOrderImages.workOrderId, ids))
          .orderBy(
            asc(workOrderImages.workOrderId),
            // ش٢ (0236): **النسخةُ العليا أوّلاً** — وليس تخفيفاً للحجم بل **صحّةَ عرض**:
            // بلا هذا الترتيب تعرض بطاقةُ الأمر تصميماً **مهجوراً** أبطلته نسخةٌ أحدث،
            // فيبني الفنّيّ على صورةٍ لم يوافق عليها العميل.
            desc(workOrderImages.revision),
            asc(workOrderImages.sortOrder),
            asc(workOrderImages.id),
          );
        for (const im of imgs) {
          const k = Number(im.workOrderId);
          if (!thumbs.has(k)) thumbs.set(k, im.url);
        }
      }
      // §٧ defense-in-depth: معلومة الإرسالية/الجهة تُحجب عمّن لا يرى «store» READ (نفس بوّابة DeliveryHub).
      const financialsById = await loadWorkOrderListEffectiveFinancials(rows);
      const seeDelivery = canSeeDeliveryForUser(ctx.user);

      // جلب آخر إرسالية تاريخية (حتى لو RETURNED أو CANCELLED أو DELIVERED) لصفوف READY بلا إرسالية نشطة
      // لمنع التخمين البصري الأعمى من invoiceId != null في طابور الاستقبال.
      const lastCnByWoId = new Map<
        number,
        {
          status: typeof deliveryConsignments.$inferSelect["status"];
          partyName: string | null;
          consignmentNumber: string;
        }
      >();
      const readyNoActiveCn = seeDelivery
        ? rows.filter((r) => r.status === "READY" && r.consignmentId == null)
        : [];
      if (readyNoActiveCn.length > 0) {
        const woIdsNoCn = readyNoActiveCn.map((r) => Number(r.id));
        const invIdsNoCn = Array.from(
          new Set(
            readyNoActiveCn
              .map((r) => (r.invoiceId != null ? Number(r.invoiceId) : 0))
              .filter((id) => id > 0),
          ),
        );
        const histConds = [inArray(deliveryConsignments.workOrderId, woIdsNoCn)];
        if (invIdsNoCn.length > 0) {
          histConds.push(inArray(deliveryConsignments.invoiceId, invIdsNoCn));
        }
        const histCns = await db
          .select({
            id: deliveryConsignments.id,
            workOrderId: deliveryConsignments.workOrderId,
            invoiceId: deliveryConsignments.invoiceId,
            status: deliveryConsignments.status,
            consignmentNumber: deliveryConsignments.consignmentNumber,
            partyName: deliveryParties.name,
          })
          .from(deliveryConsignments)
          .leftJoin(deliveryParties, eq(deliveryConsignments.partyId, deliveryParties.id))
          .where(histConds.length > 1 ? or(...histConds) : histConds[0]!)
          .orderBy(desc(deliveryConsignments.id));
        const byInv = new Map<number, (typeof histCns)[number]>();
        for (const h of histCns) {
          if (h.workOrderId != null && !lastCnByWoId.has(Number(h.workOrderId))) {
            lastCnByWoId.set(Number(h.workOrderId), {
              status: h.status,
              partyName: h.partyName ?? null,
              consignmentNumber: h.consignmentNumber,
            });
          }
          if (h.invoiceId != null && !byInv.has(Number(h.invoiceId))) {
            byInv.set(Number(h.invoiceId), h);
          }
        }
        for (const r of readyNoActiveCn) {
          const woId = Number(r.id);
          if (!lastCnByWoId.has(woId) && r.invoiceId != null) {
            const matched = byInv.get(Number(r.invoiceId));
            if (matched) {
              lastCnByWoId.set(woId, {
                status: matched.status,
                partyName: matched.partyName ?? null,
                consignmentNumber: matched.consignmentNumber,
              });
            }
          }
        }
      }

      const readyInvIds = Array.from(
        new Set(
          rows
            .filter((r) => r.status === "READY" && r.invoiceId != null)
            .map((r) => Number(r.invoiceId)),
        ),
      );
      const readyBookedByInvId = new Map<number, string>();
      if (readyInvIds.length > 0) {
        const readyInvs = await db
          .select({
            id: invoices.id,
            customerId: invoices.customerId,
            status: invoices.status,
            total: invoices.total,
            returnedTotal: invoices.returnedTotal,
            paidAmount: invoices.paidAmount,
          })
          .from(invoices)
          .where(inArray(invoices.id, readyInvIds));
        for (const ri of readyInvs) {
          if (ri.customerId != null && !isDeadInvoiceStatus(ri.status)) {
            const booked = round2(
              money(ri.total)
                .minus(money(ri.returnedTotal ?? "0"))
                .minus(money(ri.paidAmount ?? "0")),
            );
            if (booked.gt(0)) readyBookedByInvId.set(Number(ri.id), booked.toFixed(2));
          }
        }
      }

      const readyCreditTargets = rows
        .filter((r) => r.status === "READY")
        .map((r) => {
          const fin = financialsById.get(Number(r.id));
          const effSale = fin?.effectiveSalePrice ?? String(r.salePrice);
          const effDep = fin?.effectiveDeposit ?? r.deposit ?? "0";
          const rem = round2(money(effSale).minus(money(effDep)));
          return {
            key: Number(r.id),
            customerId: r.customerId != null ? Number(r.customerId) : null,
            remainingDue: rem.gt(0) ? rem.toFixed(2) : "0.00",
            alreadyBookedAmount:
              r.invoiceId != null ? (readyBookedByInvId.get(Number(r.invoiceId)) ?? "0.00") : "0.00",
          };
        });
      const creditByWoId = await computeHandoverCreditEligibilities(
        db,
        readyCreditTargets,
        { userId: ctx.user.id, role: ctx.user.role, isOwner: ctx.user.isOwner },
      );

      return rows.map((r) => {
        const woId = Number(r.id);
        const lastCn = seeDelivery ? lastCnByWoId.get(woId) : undefined;
        const creditInfo = creditByWoId.get(woId);
        return {
          ...r,
          ...(financialsById.get(woId) ?? { effectiveSalePrice: String(r.salePrice), effectiveDeposit: r.deposit }),
          thumbnailUrl: thumbs.get(woId) ?? null,
          consignmentId: seeDelivery ? r.consignmentId : null,
          consignmentStatus: seeDelivery ? r.consignmentStatus : null,
          parcelStatus: seeDelivery ? r.parcelStatus : null,
          consignmentNumber: seeDelivery ? r.consignmentNumber : null,
          courierDeliveredAt: seeDelivery ? r.courierDeliveredAt : null,
          deliveryPartyId: seeDelivery ? r.deliveryPartyId : null,
          deliveryPartyName: seeDelivery ? r.deliveryPartyName : null,
          lastConsignmentStatus: lastCn?.status ?? null,
          lastConsignmentPartyName: lastCn?.partyName ?? null,
          lastConsignmentNumber: lastCn?.consignmentNumber ?? null,
          customerCreditPolicy: creditInfo?.customerCreditPolicy ?? null,
          creditDirectAllowed: creditInfo?.creditDirectAllowed ?? false,
          creditBlockReason: creditInfo?.creditBlockReason ?? null,
        };
      });
    }),

  /**
   * عدّ خفيف لكل حالة (+ المتأخّرة عن الاستحقاق) ضمن نفس نطاق/فلاتر القائمة — لبطاقات الإحصاءات.
   * لماذا: القائمة صارت تجلب النشطة كاملةً وDELIVERED محدودةً، فبطاقة «مُسلَّم» من صفوف الشاشة
   * كانت ستعدّ النافذة المعروضة فقط. العدّ خادمياً = أرقام صحيحة مهما اقتُطع العرض.
   */
  counts: workordersReadProcedure
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          /** مرآةُ `list.branchQueue` — وإلّا كذبت العدّادات على الشاشة التي تعرض الصفوف. */
          branchQueue: z.boolean().optional(),
          ...woListFilters,
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const emptyStats = { count: 0, totalValue: "0", late: 0, blocked: 0 };
      const db = getDb();
      if (!db) {
        return {
          received: 0,
          inProgress: 0,
          ready: 0,
          delivered: 0,
          cancelled: 0,
          late: 0,
          // الموجة ١ (٣٠/٨/٢٦) — «العمود يخبرك بالاختناق»: KPIs لكل عمود لبطاقة رأس اللوحة.
          stats: {
            RECEIVED: emptyStats,
            IN_PROGRESS: emptyStats,
            READY: emptyStats,
            DELIVERED: emptyStats,
            CANCELLED: emptyStats,
          },
        };
      }
      // نفس عزل list حرفياً: الفرع مُجبَر لغير المرتفعين، وعزل الموظف (منشئ/مُسنَد) لغير المدير.
      const effectiveBranchId = ctx.scopedBranchId ?? input?.branchId;
      const branchCond = effectiveBranchId != null ? eq(workOrders.branchId, effectiveBranchId) : undefined;
      const ownerCond =
        ctx.scopedOwnerId != null && !(input?.branchQueue === true && workOrdersFullAccess(ctx.user, "workOrders.counts"))
          ? or(eq(workOrders.createdBy, ctx.scopedOwnerId), eq(workOrders.assignedTo, ctx.scopedOwnerId))
          : undefined;
      const allConds = [branchCond, ownerCond, ...buildWoFilterConds(input)].filter(Boolean) as SQL[];
      const whereCond = allConds.length ? and(...allConds) : undefined;
      // «اليوم» بحدود UTC (إطار businessDay) — dueDate عمود DATE فتصلح مقارنته نصّياً بحتمية.
      const todayUtc = new Date().toISOString().slice(0, 10);
      // أمر الشغل في READY يُعدّ جاهزاً للتسليم/بانتظار العميل ما لم يكن مُسنداً لإرسالية توصيل نشطة
      const isDispatchedReady = sql<boolean>`(${workOrders.status} = 'READY' AND (
        EXISTS (
          SELECT 1 FROM deliveryConsignments dc
          WHERE dc.workOrderId = ${workOrders.id}
            AND dc.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
        )
        OR (
          ${workOrders.invoiceId} IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM deliveryConsignments dc_inv
            WHERE dc_inv.invoiceId = ${workOrders.invoiceId}
              AND dc_inv.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
          )
        )
      ))`;
      const rows = await db
        .select({
          status: workOrders.status,
          c: sql<number>`sum(case when ${isDispatchedReady} then 0 else 1 end)`,
          // الموجة ١: مجموع قيمة العمل الجاري في العمود — «مسحوبٌ منه ٥ملايين» يبيّن التركّز.
          // salePrice decimal ⇒ mysql2 يُرجعه نصّاً؛ نبقيه نصّاً ونحوّله في العرض بـmoney utils.
          totalValue: sql<string>`COALESCE(SUM(case when ${isDispatchedReady} then 0 else ${workOrders.salePrice} end), 0)`,
          lateC: sql<number>`sum(case when ${workOrders.dueDate} is not null and ${workOrders.dueDate} < ${todayUtc} and not ${isDispatchedReady} then 1 else 0 end)`,
          // إشارةُ الفنّيّ BLOCKED — تُعرض بجانب العدّ لتفسير الاختناق («٩ منها ٤ معطَّلة»).
          blockedC: sql<number>`sum(case when ${workOrders.kanbanState} = 'BLOCKED' and not ${isDispatchedReady} then 1 else 0 end)`,
        })
        .from(workOrders)
        .leftJoin(customers, eq(workOrders.customerId, customers.id))
        .where(whereCond)
        .groupBy(workOrders.status);
      const by = new Map(rows.map((r) => [String(r.status), r]));
      const num = (s: string) => Number(by.get(s)?.c ?? 0);
      const readStats = (s: string) => {
        const r = by.get(s);
        return {
          count: Number(r?.c ?? 0),
          totalValue: String(r?.totalValue ?? "0"),
          late: Number(r?.lateC ?? 0),
          blocked: Number(r?.blockedC ?? 0),
        };
      };
      // «متأخّرة» = استحقاق فائت وحالة نشطة (المُسلَّم/الملغى ليسا متأخّرين بحكم التعريف).
      const late = (WO_ACTIVE_STATUSES as readonly string[]).reduce((acc, s) => acc + Number(by.get(s)?.lateC ?? 0), 0);
      return {
        received: num("RECEIVED"),
        inProgress: num("IN_PROGRESS"),
        ready: num("READY"),
        delivered: num("DELIVERED"),
        cancelled: num("CANCELLED"),
        late,
        // الحقول القديمة تبقى للتوافق؛ الشاشة تقرأ `stats` للـKPIs الجديدة.
        stats: {
          RECEIVED: readStats("RECEIVED"),
          IN_PROGRESS: readStats("IN_PROGRESS"),
          READY: readStats("READY"),
          DELIVERED: readStats("DELIVERED"),
          CANCELLED: readStats("CANCELLED"),
        },
      };
    }),

  get: workordersReadProcedure.input(z.object({ workOrderId: z.number().int().positive() })).query(async ({ input, ctx }) => {
    const db = getDb();
    if (!db) return null;
    const wo = (
      await db
        .select({
          id: workOrders.id,
          orderNumber: workOrders.orderNumber,
          // ش٥ (0238): المسوّدة الجامعة — تُغذّي «ضمن الطلب D-… (٣ بنود)».
          draftId: workOrders.draftId,
          title: workOrders.title,
          customizationText: workOrders.customizationText,
          quantity: workOrders.quantity,
          status: workOrders.status,
          priority: workOrders.priority,
          receptionChannel: workOrders.receptionChannel,
          channelHandle: workOrders.channelHandle,
          branchId: workOrders.branchId,
          customerId: workOrders.customerId,
          customerName: customers.name,
          customerPhone: sql<string | null>`COALESCE(CASE WHEN ${workOrders.hasDelivery} THEN NULLIF(${workOrders.deliveryPhone}, '') ELSE NULL END, NULLIF(${workOrders.contactPhone}, ''), NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
          // زبون عابر بلا سجلّ عميل — مرجعٌ نصّيّ فقط (يلزم شاشة التعديل لعرضه/تصحيحه).
          contactName: workOrders.contactName,
          contactPhone: workOrders.contactPhone,
          baseVariantId: workOrders.baseVariantId,
          materialsCost: workOrders.materialsCost,
          laborCost: workOrders.laborCost,
          salePrice: workOrders.salePrice,
          deposit: workOrders.deposit,
          paymentMethod: workOrders.paymentMethod, paymentMode: workOrders.paymentMode,
          paymentReference: workOrders.paymentReference,
          paymentReceiptUrl: workOrders.paymentReceiptUrl,
          dueDate: workOrders.dueDate,
          invoiceId: workOrders.invoiceId,
          // ٢٠/٨ (أمسكته الجولة البصرية): حوارُ الاسترجاع كان يعرض **`deposit`** بوصفه
          // «المقبوض فعلاً» — وهو صفرٌ حين يُدفع المبلغ **عند التسليم** لا عربوناً، فيَعِد
          // الحوارُ بردّ صفرٍ بينما يخرج من الدرج ٤٠ ألفاً. المقبوضُ الحقيقيّ على الفاتورة.
          invoiceCustomerId: invoices.customerId,
          invoiceNumber: invoices.invoiceNumber,
          invoiceStatus: invoices.status,
          invoicePaidAmount: invoices.paidAmount,
          invoiceTotal: invoices.total,
          invoiceReturnedTotal: invoices.returnedTotal,
          invoiceHasDelivery: invoices.hasDelivery,
          invoiceDeliveryAddress: invoices.deliveryAddress,
          invoiceDeliveryPhone: invoices.deliveryPhone,
          invoiceDeliveryGovernorate: invoices.deliveryGovernorate,
          invoicePlannedDeliveryFee: invoices.plannedDeliveryFee,
          invoiceDeliveryFeeCollection: invoices.deliveryFeeCollection,
          invoicePaymentMode: invoices.paymentMode,
          hasDelivery: workOrders.hasDelivery,
          // م٢ ق١١ (٣/٩/٢٦): مصدرا اشتقاق «الخطوة التالية» — إشارةُ الفنّيّ داخل المرحلة
          // ("جاهز/محجوز/عادي") وسببُ التعطّل حين تكون الإشارة `BLOCKED`. كانا يظهران في
          // list وحده فتحسبهما رقاقةُ التفاصيل من قواميسَ محلّية.
          kanbanState: workOrders.kanbanState,
          blockedReason: workOrders.blockedReason,
          deliveryAddress: workOrders.deliveryAddress,
          deliveryPhone: workOrders.deliveryPhone,
          deliveryCost: workOrders.deliveryCost,
          // Slice D (٢٩/٨/٢٦) — «إجمالي ما يدفعه العميل» يُعرَض في بطاقة الأمر ⇒ يلزمه معرفة مَن
          // يقبض الأجرة (نفس منطق DispatchDialog): COURIER يجمعها فوق COD، COUNTER/SHOP لا يزيد.
          deliveryFeeCollection: workOrders.deliveryFeeCollection,
          assignedTo: workOrders.assignedTo,
          assigneeName: users.name,
          createdBy: workOrders.createdBy,
          createdByName: workOrderCreatorDisplayName,
          // شَريحة #4: مؤقّت تَنفيذ حَقيقي بَدل اشتقاق من auditLogs.
          workStartedAt: workOrders.workStartedAt,
          workSeconds: workOrders.workSeconds,
          deliveredAt: workOrders.deliveredAt,
          createdAt: workOrders.createdAt,
          updatedAt: workOrders.updatedAt,
          // وسم «عُدِّلت بنوده» (0199) — التمييز البصريّ الذي طلبه المالك. مستقلٌّ عن
          // `updatedAt` عمداً: ذاك يتحرّك مع كل كتابة فيفقد الوسم معناه.
          materialsEditedAt: workOrders.materialsEditedAt,
          materialsEditCount: workOrders.materialsEditCount,
          version: workOrders.version,
          materialsEditedByName: materialsEditorUser.name,
          // اِستقبال (٤/٨): حالة الإرسالية إن وُجدت — تُحجب أدناه بحسب canSeeDeliveryForUser.
          consignmentId: sql<number | null>`COALESCE(${deliveryConsignments.id}, ${consignmentByInv.id})`,
          consignmentStatus: sql<typeof deliveryConsignments.$inferSelect["status"] | null>`COALESCE(${deliveryConsignments.status}, ${consignmentByInv.status})`,
          // ١٨/٨: حالةُ **الطرد** — بها وحدها يُعرَف «مُسنَد لم يخرج» من «بالطريق» من «تعذّر»
          // (`deriveWoDeliveryState`). كانت الشاشة ترى حالة الإغلاق فقط فتقول «مُرسَل» لكلّها.
          parcelStatus: sql<typeof deliveryConsignments.$inferSelect["parcelStatus"] | null>`COALESCE(${deliveryConsignments.parcelStatus}, ${consignmentByInv.parcelStatus})`,
          consignmentNumber: sql<string | null>`COALESCE(${deliveryConsignments.consignmentNumber}, ${consignmentByInv.consignmentNumber})`,
          courierDeliveredAt: sql<Date | null>`COALESCE(${deliveryConsignments.courierDeliveredAt}, ${consignmentByInv.courierDeliveredAt})`,
          deliveryPartyId: sql<number | null>`COALESCE(${deliveryConsignments.partyId}, ${consignmentByInv.partyId})`,
          deliveryPartyName: sql<string | null>`COALESCE(${deliveryParties.name}, ${partyByInv.name})`,
        })
        .from(workOrders)
        .leftJoin(customers, eq(workOrders.customerId, customers.id))
        .leftJoin(workOrderCreatorUser, eq(workOrders.createdBy, workOrderCreatorUser.id))
        .leftJoin(users, eq(workOrders.assignedTo, users.id))
        .leftJoin(
          deliveryConsignments,
          // ربط أحدث إرسالية نشطة فقط مع استبعاد CANCELLED وRETURNED
          // لمنع تكرار صفّ أمر الشغل (fan-out) عند وجود إرسالية مرتجعة
          // قديمة وإرسالية نشطة جديدة لنفس الأمر.
          activeWorkOrderConsignmentJoinCondition(),
        )
        .leftJoin(deliveryParties, eq(deliveryConsignments.partyId, deliveryParties.id))
        .leftJoin(consignmentByInv, activeInvoiceConsignmentJoinCondition)
        .leftJoin(partyByInv, eq(consignmentByInv.partyId, partyByInv.id))
        .leftJoin(materialsEditorUser, eq(workOrders.materialsEditedBy, materialsEditorUser.id))
        .leftJoin(invoices, eq(workOrders.invoiceId, invoices.id))
        .where(eq(workOrders.id, input.workOrderId))
        .limit(1)
    )[0];
    if (!wo) return null;
    // §٧ IDOR: لا تكشف وجود أمر فرع آخر لغير المدير.
    if (ctx.scopedBranchId != null && Number(wo.branchId) !== ctx.scopedBranchId) return null;
    assertWorkOrderRecordOwnerScope(wo, ctx, "workOrders.get");
    // §٧ defense-in-depth: نفس حجب list — تُصفَّر معلومة الإرسالية/الجهة عمّن لا يرى «store» READ.
    const seeDelivery = canSeeDeliveryForUser(ctx.user);
    const deliveryInfo = seeDelivery
      ? {
          consignmentId: wo.consignmentId,
          consignmentStatus: wo.consignmentStatus,
          parcelStatus: wo.parcelStatus,
          consignmentNumber: wo.consignmentNumber,
          courierDeliveredAt: wo.courierDeliveredAt,
          deliveryPartyId: wo.deliveryPartyId,
          deliveryPartyName: wo.deliveryPartyName,
        }
      : { consignmentId: null, consignmentStatus: null, parcelStatus: null, consignmentNumber: null, courierDeliveredAt: null, deliveryPartyId: null, deliveryPartyName: null };
    const materials = await db
      .select({
        id: workOrderMaterials.id,
        variantId: workOrderMaterials.variantId,
        baseQuantity: workOrderMaterials.baseQuantity,
        unitCost: workOrderMaterials.unitCost,
        lineCost: workOrderMaterials.lineCost,
        productName: products.name,
        sku: productVariants.sku,
        variantName: productVariants.variantName,
        color: productVariants.color,
        size: productVariants.size,
        colorHex: productVariants.colorHex,
        variantKind: productVariants.variantKind,
      })
      .from(workOrderMaterials)
      .leftJoin(productVariants, eq(workOrderMaterials.variantId, productVariants.id))
      .leftJoin(products, eq(productVariants.productId, products.id))
      .where(eq(workOrderMaterials.workOrderId, input.workOrderId));
    // صور نموذج العمل (مرفقات) — للوحة التفاصيل.
    const images = await db
      .select({
        id: workOrderImages.id,
        url: workOrderImages.url,
        caption: workOrderImages.caption,
        // ش٢ (0236): النسخة — تُغذّي شارة «نسخة ٣ من ٣» ومبدّل النسخ السابقة.
        revision: workOrderImages.revision,
      })
      .from(workOrderImages)
      .where(eq(workOrderImages.workOrderId, input.workOrderId))
      .orderBy(desc(workOrderImages.revision), asc(workOrderImages.sortOrder), asc(workOrderImages.id));
    const blockingTask = null;
    /**
     * ش٥ (0238) — **إخوةُ الطلب**: الزبون يرى طلباً واحداً، وأوامرُ السلّة الواحدة كانت لا
     * يعرف بعضُها بعضاً. استعلامٌ مفهرسٌ واحد (`idx_wo_draft`) بدل مسحِ `idempotencyKeys`
     * الذي كان الاشتقاق الوحيد الممكن وهو **أحاديُّ الاتجاه** و**بلا فهرس على `refId`**.
     *
     * قراءةٌ محضة — الحارسُ الذي يرفض الشحن الجزئيّ الصامت يأتي في نفس الشريحة لاحقاً،
     * فيقرأ هذه الحقيقة بدل أن يخترعها.
     */
    const designPinnedRevision = await getWorkOrderPinnedDesignRevision(input.workOrderId);
    const siblings = wo.draftId == null
      ? await resolveWorkOrderSiblingsSummary({
          id: Number(wo.id),
          branchId: Number(wo.branchId),
          draftId: null,
          invoiceId: wo.invoiceId == null ? null : Number(wo.invoiceId),
          orderNumber: wo.orderNumber,
        })
      : await (async () => {
          const rows = await db
            .select({
              id: workOrders.id,
              orderNumber: workOrders.orderNumber,
              title: workOrders.title,
              status: workOrders.status,
            })
            .from(workOrders)
            .where(eq(workOrders.draftId, Number(wo.draftId)))
            .orderBy(asc(workOrders.id));
          const draft = (
            await db
              .select({ draftNumber: receptionDrafts.draftNumber })
              .from(receptionDrafts)
              .where(eq(receptionDrafts.id, Number(wo.draftId)))
              .limit(1)
          )[0];
          return {
            draftId: Number(wo.draftId),
            draftNumber: draft?.draftNumber ?? null,
            total: rows.length,
            ready: rows.filter((r) => r.status === "READY" || r.status === "DELIVERED").length,
            items: rows,
          };
        })();
    const qrPayload = workOrderBarcodeSet({
      orderNumber: wo.orderNumber,
      createdAt: wo.createdAt instanceof Date ? wo.createdAt : new Date(wo.createdAt),
      branchId: wo.branchId,
    }).qrPayload;

    /**
     * م٢ ق١١ — «الخطوة التالية». `blockingTaskLabel` يقرأ عنوانَ المهمّة الحاجزة الحقيقيّة
     * من الاستعلام أعلاه فيسري نصُّها إلى `blockedBy` مباشرةً بدل صياغةٍ محلّية تفوّت السبب.
     * الحقل اختياريّ — لا يكسر مستهلكي `workOrders.get` القدامى.
     */
    const nextAction = deriveWorkOrderNextActionFromRow({
      workOrderId: wo.id,
      status: wo.status,
      assignedToUserId: wo.assignedTo,
      hasDelivery: Boolean(wo.hasDelivery),
      consignmentId: deliveryInfo.consignmentId ?? null,
      courierDeliveredAt: deliveryInfo.courierDeliveredAt ?? null,
      kanbanState: wo.kanbanState,
      blockedReason: wo.blockedReason,
      blockingTaskLabel: null,
    });
    const nextActionReason =
      nextAction == null ? nextActionTerminalReason("WORK_ORDER", wo.status) : null;

    let getExtraCharges: InvoiceExtraChargesSummary | null = null;
    if (wo.invoiceId != null && wo.invoiceStatus != null && !isDeadInvoiceStatus(wo.invoiceStatus)) {
      getExtraCharges = await loadInvoiceExtraCharges(db, {
        id: Number(wo.invoiceId),
        branchId: Number(wo.branchId),
        sourceId: `WO-${wo.id}`,
        correctionOfInvoiceId: null,
      });
    } else {
      const preExtraMap = await loadWorkOrderLinkedChargesBeforeInvoice([Number(wo.id)]);
      getExtraCharges = preExtraMap.get(Number(wo.id))?.extraCharges ?? null;
    }
    const getExtraTotalD = getExtraCharges
      ? round2(money(getExtraCharges.total).minus(money(getExtraCharges.refundedTotal ?? "0")))
      : money(0);
    const getExtraPaidD = getExtraCharges
      ? round2(
          money(
            getExtraCharges.paidAmount ??
              getExtraCharges.payments?.reduce((s, p) => s.plus(money(p.amount)), money(0)) ??
              getExtraTotalD,
          ),
        )
      : money(0);
    const getExtraUnpaidD = getExtraCharges
      ? round2(
          money(
            getExtraCharges.unpaidAmount ??
              (getExtraTotalD.minus(getExtraPaidD).gt(0)
                ? getExtraTotalD.minus(getExtraPaidD)
                : money(0)),
          ),
        )
      : money(0);
    const extraTotal = (getExtraTotalD.gt(0) ? getExtraTotalD : money(0)).toFixed(2);
    const extraPaid = (getExtraPaidD.gt(0) ? getExtraPaidD : money(0)).toFixed(2);
    const extraUnpaid = (getExtraUnpaidD.gt(0) ? getExtraUnpaidD : money(0)).toFixed(2);
    const hasGetExtra = money(extraTotal).gt(0) || money(extraPaid).gt(0);

    const getFin = resolveWorkOrderHandoverFinancials(
      {
        salePrice: String(wo.salePrice),
        deposit: wo.deposit != null ? String(wo.deposit) : null,
        invoiceId: wo.invoiceId != null ? Number(wo.invoiceId) : null,
      },
      wo.invoiceId != null && wo.invoiceStatus != null
        ? {
            status: wo.invoiceStatus,
            total: wo.invoiceTotal ?? wo.salePrice,
            returnedTotal: wo.invoiceReturnedTotal ?? "0",
            paidAmount: wo.invoicePaidAmount ?? "0",
          }
        : null,
      hasGetExtra ? { extraTotal, extraPaid } : null,
    );

    const depositBreakdown: Array<{ source: "DRAFT" | "DIRECT"; method: string; amount: string }> = [];
    try {
      const applied = await appliedCollectionsForWorkOrder(db as never, Number(wo.id));
      for (const part of applied) {
        if (money(part.amount).gt(0)) {
          depositBreakdown.push({
            source: "DRAFT",
            method: String(part.method),
            amount: round2(money(part.amount)).toFixed(2),
          });
        }
      }
      const appliedSum = applied.reduce((s, p) => s.plus(money(p.amount)), money(0));
      const directExp = round2(money(wo.deposit ?? "0").minus(appliedSum));
      if (directExp.gt(0)) {
        const directDepositReceiptId = (wo as { depositReceiptId?: number | null }).depositReceiptId;
        const directRows = await loadWorkOrderDepositReceiptBalances(
          db as never,
          {
            id: Number(wo.id),
            branchId: Number(wo.branchId),
            depositReceiptId: directDepositReceiptId != null ? Number(directDepositReceiptId) : null,
          },
          directExp.toFixed(2),
          { lock: false },
        );
        for (const dr of directRows) {
          if (money(dr.remainingAmount).gt(0)) {
            depositBreakdown.push({
              source: "DIRECT",
              method: String(dr.receipt.paymentMethod ?? "CASH"),
              amount: round2(money(dr.remainingAmount)).toFixed(2),
            });
          }
        }
      }
    } catch {
      // في حال غياب سجلات تاريخية مفصلة يبقى إجمالي العربون الأساسي المصدر المعتمد للعرض.
    }
    const financialFields = {
      effectiveSalePrice: getFin.salePrice,
      effectiveDeposit: getFin.deposit,
      extraTotal,
      extraPaid,
      extraUnpaid,
      extraCharges: getExtraCharges,
      depositBreakdown,
    };
    const getRem = round2(money(getFin.salePrice).minus(money(getFin.deposit ?? "0")));
    const getBookedD =
      wo.invoiceId != null &&
      wo.invoiceCustomerId != null &&
      wo.invoiceStatus != null &&
      !isDeadInvoiceStatus(wo.invoiceStatus)
        ? round2(
            money(wo.invoiceTotal ?? wo.salePrice)
              .minus(money(wo.invoiceReturnedTotal ?? "0"))
              .minus(money(wo.invoicePaidAmount ?? "0")),
          )
        : money(0);
    const getCreditInfo = (
      await computeHandoverCreditEligibilities(
        db,
        [
          {
            key: Number(wo.id),
            customerId: wo.customerId != null ? Number(wo.customerId) : null,
            remainingDue: getRem.gt(0) ? getRem.toFixed(2) : "0.00",
            alreadyBookedAmount: getBookedD.gt(0) ? getBookedD.toFixed(2) : "0.00",
          },
        ],
        { userId: ctx.user.id, role: ctx.user.role, isOwner: ctx.user.isOwner },
      )
    ).get(Number(wo.id));
    const creditFields = {
      customerCreditPolicy: getCreditInfo?.customerCreditPolicy ?? null,
      creditDirectAllowed: getCreditInfo?.creditDirectAllowed ?? false,
      creditBlockReason: getCreditInfo?.creditBlockReason ?? null,
    };

    // §٧ تكلفة: نُخفي materialsCost/laborCost/unitCost عن غير المرتفعين (defense-in-depth).
    // نُبقي شكل الـtype ثابتاً (null بدلاً من حذف الحقول) لئلا تنكسر شاشة التفاصيل.
    if (!canSeeCostForUser(ctx.user)) {
      const safeMaterials = materials.map((m) => ({ ...m, unitCost: null as unknown as string, lineCost: null }));
      return {
        ...wo,
        ...deliveryInfo,
        ...creditFields,
        ...financialFields,
        materialsCost: null as unknown as string,
        laborCost: null as unknown as string,
        materials: safeMaterials,
        images,
        designPinnedRevision,
        blockingTask,
        siblings,
        qrPayload,
        nextAction,
        nextActionReason,
      };
    }
    return { ...wo, ...deliveryInfo, ...creditFields, ...financialFields, materials, images, designPinnedRevision, blockingTask, siblings, qrPayload, nextAction, nextActionReason };
  }),

  recordSpoilage: workordersExecProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        variantId: z.number().int().positive(),
        baseQuantity: z.number().positive().refine(isQuantity, "كمية التالف غير صالحة"),
        reason: z.string().trim().min(3).max(500),
      }),
    )
    .mutation(({ input, ctx }) =>
      recordWorkOrderSpoilage(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
      }),
    ),

  getByNumber: workordersReadProcedure
    .input(z.object({ orderNumber: z.string().trim().min(1) }))
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return null;
      const lookup = prepareDeliveryBarcodeLookup(input.orderNumber);
      const { code, systemCode, trackingCode, strippedTrackingCode, documentCode, namespace, numericId } = lookup;
      const scopedBranchId = canCrossBranches(ctx.user)
        ? null
        : (ctx.user.branchId == null ? -1 : Number(ctx.user.branchId));
      const branchFilter = scopedBranchId != null
        ? scopedBranchId
        : null;

      const isActiveCnSql = sql`(${deliveryConsignments.status} NOT IN ('CANCELLED', 'RETURNED') AND ${deliveryConsignments.parcelStatus} NOT IN ('CANCELLED', 'RETURNED'))`;

      const [workOrderCandidates, rawInvoiceCandidates, onlineOrderCandidates, consignmentSources] = await Promise.all([
        namespaceAllowsTarget(namespace, "WORK_ORDER")
          ? db
              .select({
                id: workOrders.id,
                invoiceId: workOrders.invoiceId,
                matchRank: sql<number>`CASE WHEN ${workOrders.orderNumber} IN (${code}, ${documentCode}, ${`WO-${code}`}) THEN 100 ELSE 10 END`,
              })
              .from(workOrders)
              .where(and(
                namespace === "WORK_ORDER"
                  ? or(eq(workOrders.orderNumber, systemCode), eq(workOrders.orderNumber, documentCode))
                  : namespace === "NUMERIC"
                    ? or(
                        eq(workOrders.orderNumber, code),
                        eq(workOrders.orderNumber, `WO-${code}`),
                        numericId != null ? eq(workOrders.id, numericId) : sql`0=1`,
                      )
                    : eq(workOrders.orderNumber, code),
                branchFilter != null ? eq(workOrders.branchId, branchFilter) : sql`1=1`,
              ))
              .orderBy(desc(workOrders.id))
              .limit(5)
          : Promise.resolve([]),
        namespaceAllowsTarget(namespace, "INVOICE")
          ? db
              .select({
                id: invoices.id,
                sourceType: invoices.sourceType,
                sourceId: invoices.sourceId,
                correctedByInvoiceId: invoices.correctedByInvoiceId,
                matchRank: sql<number>`CASE WHEN ${invoices.invoiceNumber} IN (${code}, ${documentCode}, ${`INV-${code}`}) THEN 100 ELSE 10 END`,
              })
              .from(invoices)
              .where(and(
                namespace === "INVOICE"
                  ? or(eq(invoices.invoiceNumber, systemCode), eq(invoices.invoiceNumber, documentCode))
                  : namespace === "NUMERIC"
                    ? or(
                        eq(invoices.invoiceNumber, code),
                        eq(invoices.invoiceNumber, `INV-${code}`),
                        numericId != null ? eq(invoices.id, numericId) : sql`0=1`,
                      )
                    : eq(invoices.invoiceNumber, code),
                branchFilter != null ? eq(invoices.branchId, branchFilter) : sql`1=1`,
              ))
              .orderBy(desc(invoices.id))
              .limit(5)
          : Promise.resolve([]),
        namespaceAllowsTarget(namespace, "ONLINE_ORDER")
          ? db
              .select({
                id: onlineOrders.id,
                invoiceId: onlineOrders.invoiceId,
                matchRank: sql<number>`CASE WHEN ${onlineOrders.orderNumber} IN (${code}, ${documentCode}, ${`ORD-${code}`}) THEN 100 ELSE 10 END`,
              })
              .from(onlineOrders)
              .where(and(
                namespace === "ONLINE_ORDER"
                  ? or(eq(onlineOrders.orderNumber, systemCode), eq(onlineOrders.orderNumber, documentCode))
                  : namespace === "NUMERIC"
                    ? or(
                        eq(onlineOrders.orderNumber, code),
                        eq(onlineOrders.orderNumber, `ORD-${code}`),
                        numericId != null ? eq(onlineOrders.id, numericId) : sql`0=1`,
                      )
                    : eq(onlineOrders.orderNumber, code),
                branchFilter != null ? eq(onlineOrders.branchId, branchFilter) : sql`1=1`,
              ))
              .orderBy(desc(onlineOrders.id))
              .limit(5)
          : Promise.resolve([]),
        namespaceAllowsTarget(namespace, "CONSIGNMENT")
          ? db
              .select({
                id: deliveryConsignments.id,
                workOrderId: deliveryConsignments.workOrderId,
                invoiceId: deliveryConsignments.invoiceId,
                sourceType: deliveryConsignments.sourceType,
                sourceId: deliveryConsignments.sourceId,
                linkedOnlineOrderId: onlineOrders.id,
                matchRank: sql<number>`MAX(CASE
                  WHEN ${deliveryConsignments.consignmentNumber} IN (${code}, ${systemCode}, ${documentCode}) THEN CASE WHEN ${isActiveCnSql} THEN 100 ELSE 80 END
                  WHEN ${deliveryConsignments.externalTrackingRef} = ${trackingCode} THEN CASE WHEN ${isActiveCnSql} THEN 50 ELSE 35 END
                  WHEN TRIM(LEADING '0' FROM ${deliveryConsignments.externalTrackingRef}) = ${strippedTrackingCode} THEN CASE WHEN ${isActiveCnSql} THEN 40 ELSE 25 END
                  ELSE CASE WHEN ${isActiveCnSql} THEN 10 ELSE 5 END END)`,
              })
              .from(deliveryConsignments)
              .leftJoin(onlineOrders, eq(deliveryConsignments.invoiceId, onlineOrders.invoiceId))
              .where(and(
                namespace === "CONSIGNMENT"
                  ? or(
                      eq(deliveryConsignments.consignmentNumber, systemCode),
                      eq(deliveryConsignments.consignmentNumber, documentCode),
                    )
                  : namespace === "NUMERIC"
                    ? or(
                        numericId != null ? eq(deliveryConsignments.id, numericId) : sql`0=1`,
                        eq(deliveryConsignments.consignmentNumber, code),
                        trackingCode
                          ? or(
                              eq(deliveryConsignments.externalTrackingRef, trackingCode),
                              eq(sql`TRIM(LEADING '0' FROM ${deliveryConsignments.externalTrackingRef})`, strippedTrackingCode),
                            )
                          : sql`0=1`,
                      )
                    : or(
                        eq(deliveryConsignments.consignmentNumber, systemCode),
                        eq(deliveryConsignments.consignmentNumber, code),
                        trackingCode
                          ? or(
                              eq(deliveryConsignments.externalTrackingRef, trackingCode),
                              eq(sql`TRIM(LEADING '0' FROM ${deliveryConsignments.externalTrackingRef})`, strippedTrackingCode),
                            )
                          : sql`0=1`,
                      ),
                branchFilter != null ? eq(deliveryConsignments.branchId, branchFilter) : sql`1=1`,
              ))
              .groupBy(
                deliveryConsignments.id,
                deliveryConsignments.workOrderId,
                deliveryConsignments.invoiceId,
                deliveryConsignments.sourceType,
                deliveryConsignments.sourceId,
                onlineOrders.id,
                deliveryConsignments.consignmentNumber,
                deliveryConsignments.externalTrackingRef,
              )
              .orderBy(desc(deliveryConsignments.id))
              .limit(5)
          : Promise.resolve([]),
      ]);

      const invoiceCandidates = await resolveActiveInvoiceCandidates(
        rawInvoiceCandidates,
        async (nextId) => {
          const [next] = await db
            .select({
              id: invoices.id,
              sourceType: invoices.sourceType,
              sourceId: invoices.sourceId,
              correctedByInvoiceId: invoices.correctedByInvoiceId,
            })
            .from(invoices)
            .where(and(
              eq(invoices.id, nextId),
              branchFilter != null ? eq(invoices.branchId, branchFilter) : sql`1=1`,
            ))
            .limit(1);
          return next ?? null;
        },
      );

      const rawSiblingWorkOrders = await findSiblingWorkOrdersByBaseCode(input.orderNumber, branchFilter);
      const siblingCreditMap =
        rawSiblingWorkOrders.length > 0
          ? await computeHandoverCreditEligibilities(
              db,
              rawSiblingWorkOrders.map((s) => {
                const sRem = round2(money(s.salePrice).minus(money(s.deposit ?? "0")));
                return {
                  key: Number(s.id),
                  customerId: s.customerId != null ? Number(s.customerId) : null,
                  remainingDue: sRem.gt(0) ? sRem.toFixed(2) : "0.00",
                  alreadyBookedAmount: s.alreadyBookedAmount ?? "0.00",
                };
              }),
              { userId: ctx.user.id, role: ctx.user.role, isOwner: ctx.user.isOwner },
            )
          : new Map();
      const siblingWorkOrders = rawSiblingWorkOrders.map((s) => {
        const sc = siblingCreditMap.get(Number(s.id));
        return {
          ...s,
          customerCreditPolicy: sc?.customerCreditPolicy ?? null,
          creditDirectAllowed: sc?.creditDirectAllowed ?? false,
          creditBlockReason: sc?.creditBlockReason ?? null,
        };
      });
      let selectedTarget = resolveHandoverBarcodeTarget(code, namespace, collapseLinkedDeliveryBarcodeCandidates({
        namespace,
        workOrders: workOrderCandidates,
        invoices: invoiceCandidates,
        onlineOrders: onlineOrderCandidates,
        consignments: consignmentSources, mapConsignmentToSource: true,
      }), siblingWorkOrders);

      if (selectedTarget?.kind === "INVOICE") {
        const owningWorkOrders = await db
          .select({ id: workOrders.id })
          .from(workOrders)
          .where(
            and(
              eq(workOrders.invoiceId, selectedTarget.id),
              ne(workOrders.status, "CANCELLED"),
              branchFilter != null ? eq(workOrders.branchId, branchFilter) : sql`1=1`,
            ),
          )
          .limit(2);
        if (owningWorkOrders.length === 1) {
          selectedTarget = {
            kind: "WORK_ORDER",
            id: Number(owningWorkOrders[0]!.id),
            matchRank: selectedTarget.matchRank,
          };
        }
      }

      const [row] = await db
        .select({
          id: workOrders.id,
          orderNumber: workOrders.orderNumber,
          title: workOrders.title,
          status: workOrders.status,
          salePrice: workOrders.salePrice,
          deposit: workOrders.deposit,
          customerId: workOrders.customerId,
          customerName: customers.name,
          customerPhone: sql<string | null>`COALESCE(CASE WHEN ${workOrders.hasDelivery} THEN NULLIF(${workOrders.deliveryPhone}, '') ELSE NULL END, NULLIF(${workOrders.contactPhone}, ''), NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''))`,
          hasDelivery: workOrders.hasDelivery, deliveryAddress: workOrders.deliveryAddress,
          deliveryPhone: workOrders.deliveryPhone,
          deliveryCost: workOrders.deliveryCost,
          deliveryFeeCollection: workOrders.deliveryFeeCollection,
          branchId: workOrders.branchId,
          invoiceId: workOrders.invoiceId,
          version: workOrders.version,
          notes: workOrders.customizationText,
          createdAt: workOrders.createdAt,
        })
        .from(workOrders)
        .leftJoin(customers, eq(workOrders.customerId, customers.id))
        .where(and(
          selectedTarget?.kind === "WORK_ORDER"
            ? eq(workOrders.id, selectedTarget.id)
            : sql`0=1`,
          branchFilter != null ? eq(workOrders.branchId, branchFilter) : sql`1=1`,
        ))
        .limit(1);
      if (row) {
        const cnSelect = {
          id: deliveryConsignments.id,
          consignmentNumber: deliveryConsignments.consignmentNumber,
          partyId: deliveryConsignments.partyId,
          partyName: deliveryParties.name,
          partyType: deliveryParties.partyType,
          parcelStatus: deliveryConsignments.parcelStatus,
          moneyStatus: deliveryConsignments.moneyStatus,
          codAmount: deliveryConsignments.codAmount,
          collectedAmount: deliveryConsignments.collectedAmount,
        };
        const [activeCnByWo] = await db
          .select(cnSelect)
          .from(deliveryConsignments)
          .leftJoin(deliveryParties, eq(deliveryConsignments.partyId, deliveryParties.id))
          .where(
            and(
              eq(deliveryConsignments.workOrderId, row.id),
              notInArray(deliveryConsignments.status, ["CANCELLED", "RETURNED"]),
              notInArray(deliveryConsignments.parcelStatus, ["CANCELLED", "RETURNED"]),
              branchFilter != null ? eq(deliveryConsignments.branchId, branchFilter) : sql`1=1`,
            )
          )
          .orderBy(desc(deliveryConsignments.id))
          .limit(1);
        const activeCn =
          activeCnByWo ??
          (row.invoiceId != null
            ? (
                await db
                  .select(cnSelect)
                  .from(deliveryConsignments)
                  .leftJoin(deliveryParties, eq(deliveryConsignments.partyId, deliveryParties.id))
                  .where(
                    and(
                      eq(deliveryConsignments.invoiceId, Number(row.invoiceId)),
                      notInArray(deliveryConsignments.status, ["CANCELLED", "RETURNED"]),
                      notInArray(deliveryConsignments.parcelStatus, ["CANCELLED", "RETURNED"]),
                      branchFilter != null ? eq(deliveryConsignments.branchId, branchFilter) : sql`1=1`,
                    ),
                  )
                  .orderBy(desc(deliveryConsignments.id))
                  .limit(1)
              )[0]
            : undefined);

        let linkedInvoice: {
          id: number;
          invoiceNumber: string;
          total: string;
          paidAmount: string;
          remaining: string;
          isUnsettled: boolean;
          extraTotal: string;
          extraPaid: string;
          extraUnpaid: string;
          extraCharges: InvoiceExtraChargesSummary | null;
        } | null = null;
        let woExtraTotal = "0.00";
        let woExtraPaid = "0.00";
        let woExtraUnpaid = "0.00";
        let woExtraCharges: InvoiceExtraChargesSummary | null = null;
        let woInvRow: {
          customerId?: number | null;
          status: string | null;
          total: string | null;
          returnedTotal?: string | null;
          paidAmount?: string | null;
        } | null = null;

        if (row.invoiceId == null) {
          const preMap = await loadWorkOrderLinkedChargesBeforeInvoice([
            Number(row.id),
          ]);
          const pre = preMap.get(Number(row.id));
          if (pre) {
            woExtraTotal = pre.extraTotal;
            woExtraPaid = pre.extraPaid;
            woExtraUnpaid = pre.extraUnpaid;
            woExtraCharges = pre.extraCharges;
          }
        }

        if (row.invoiceId != null) {
          const [invRow] = await db
            .select({
              id: invoices.id,
              branchId: invoices.branchId,
              customerId: invoices.customerId,
              sourceId: invoices.sourceId,
              correctionOfInvoiceId: invoices.correctionOfInvoiceId,
              invoiceNumber: invoices.invoiceNumber,
              total: invoices.total,
              returnedTotal: invoices.returnedTotal,
              paidAmount: invoices.paidAmount,
              status: invoices.status,
            })
            .from(invoices)
            .where(eq(invoices.id, Number(row.invoiceId)))
            .limit(1);

          if (invRow && !isDeadInvoiceStatus(invRow.status)) {
            woInvRow = invRow;
            const linkedExtra = await loadInvoiceExtraCharges(db, {
              id: Number(invRow.id),
              branchId: Number(invRow.branchId),
              sourceId: invRow.sourceId,
              correctionOfInvoiceId: invRow.correctionOfInvoiceId,
            });
            const extraTotalD = linkedExtra
              ? round2(
                  money(linkedExtra.total).minus(
                    money(linkedExtra.refundedTotal ?? "0"),
                  ),
                )
              : money(0);
            const extraPaidD = linkedExtra
              ? round2(
                  money(
                    linkedExtra.paidAmount ??
                      linkedExtra.payments?.reduce(
                        (s, p) => s.plus(money(p.amount)),
                        money(0),
                      ) ??
                      extraTotalD,
                  ),
                )
              : money(0);
            const extraUnpaidD = linkedExtra
              ? round2(
                  money(
                    linkedExtra.unpaidAmount ??
                      (extraTotalD.minus(extraPaidD).gt(0)
                        ? extraTotalD.minus(extraPaidD)
                        : money(0)),
                  ),
                )
              : money(0);
            woExtraTotal = (extraTotalD.gt(0) ? extraTotalD : money(0)).toFixed(2);
            woExtraPaid = (extraPaidD.gt(0) ? extraPaidD : money(0)).toFixed(2);
            woExtraUnpaid = (extraUnpaidD.gt(0) ? extraUnpaidD : money(0)).toFixed(2);
            const fin = resolveWorkOrderHandoverFinancials(
              { salePrice: invRow.total, deposit: "0", invoiceId: Number(invRow.id) },
              invRow,
              { extraTotal: woExtraTotal, extraPaid: woExtraPaid },
            );
            const rem = round2(money(fin.salePrice).minus(money(fin.deposit ?? "0")));
            linkedInvoice = {
              id: Number(invRow.id),
              invoiceNumber: invRow.invoiceNumber,
              total: fin.salePrice,
              paidAmount: fin.deposit ?? "0.00",
              remaining: (rem.gt(0) ? rem : money(0)).toFixed(2),
              isUnsettled: rem.gt(0),
              extraTotal: woExtraTotal,
              extraPaid: woExtraPaid,
              extraUnpaid: woExtraUnpaid,
              extraCharges: linkedExtra,
            };
            woExtraCharges = linkedExtra;
          }
        }

        const hasWoExtra =
          money(woExtraTotal).gt(0) || money(woExtraPaid).gt(0);
        const woFin = resolveWorkOrderHandoverFinancials(
          {
            salePrice: String(row.salePrice),
            deposit: row.deposit != null ? String(row.deposit) : null,
            invoiceId: row.invoiceId != null ? Number(row.invoiceId) : null,
          },
          woInvRow,
          hasWoExtra ? { extraTotal: woExtraTotal, extraPaid: woExtraPaid } : null,
        );

        const woRemD = round2(money(woFin.salePrice).minus(money(woFin.deposit ?? "0")));
        const woBookedD =
          woInvRow != null && woInvRow.customerId != null && !isDeadInvoiceStatus(woInvRow.status)
            ? round2(
                money(woInvRow.total)
                  .minus(money(woInvRow.returnedTotal ?? "0"))
                  .minus(money(woInvRow.paidAmount ?? "0")),
              )
            : money(0);
        const woCredit = (
          await computeHandoverCreditEligibilities(
            db,
            [
              {
                key: Number(row.id),
                customerId: row.customerId != null ? Number(row.customerId) : null,
                remainingDue: woRemD.gt(0) ? woRemD.toFixed(2) : "0.00",
                alreadyBookedAmount: woBookedD.gt(0) ? woBookedD.toFixed(2) : "0.00",
              },
            ],
            { userId: ctx.user.id, role: ctx.user.role, isOwner: ctx.user.isOwner },
          )
        ).get(Number(row.id));

        return {
          ...row,
          salePrice: woFin.salePrice,
          deposit: woFin.deposit,
          customerCreditPolicy: woCredit?.customerCreditPolicy ?? null,
          creditDirectAllowed: woCredit?.creditDirectAllowed ?? false,
          creditBlockReason: woCredit?.creditBlockReason ?? null,
          extraTotal: woExtraTotal,
          extraPaid: woExtraPaid,
          extraUnpaid: woExtraUnpaid,
          extraCharges: woExtraCharges,
          siblingWorkOrders,
          linkedInvoice,
          qrPayload: workOrderBarcodeSet({
            orderNumber: row.orderNumber,
            createdAt: row.createdAt,
            branchId: Number(row.branchId),
          }).qrPayload,
          kind: "workOrder" as const,
          activeConsignment: activeCn
            ? {
                id: activeCn.id,
                consignmentNumber: activeCn.consignmentNumber,
                partyId: activeCn.partyId,
                partyName: activeCn.partyName,
                partyType: activeCn.partyType,
                parcelStatus: activeCn.parcelStatus,
                moneyStatus: activeCn.moneyStatus,
                codAmount: String(activeCn.codAmount),
                collectedAmount: String(activeCn.collectedAmount),
              }
            : null,
        };
      }

      const [inv] = await db
        .select({
          id: invoices.id,
          sourceId: invoices.sourceId,
          shiftId: invoices.shiftId,
          paymentMode: invoices.paymentMode,
          correctionOfInvoiceId: invoices.correctionOfInvoiceId,
          sourceType: invoices.sourceType,
          orderNumber: invoices.invoiceNumber,
          title: sql<string>`CONCAT('فاتورة بيع #', ${invoices.invoiceNumber})`,
          status: invoices.status,
          salePrice: invoices.total,
          returnedTotal: invoices.returnedTotal,
          deposit: invoices.paidAmount,
          customerId: invoices.customerId,
          customerName: sql<string | null>`COALESCE(${customers.name}, ${invoices.contactName})`,
          customerPhone: sql<string | null>`COALESCE(${customers.phone}, ${customers.whatsapp}, ${invoices.contactPhone})`,
          deliveryAddress: customers.address,
          deliveryPhone: sql<string | null>`COALESCE(${invoices.contactPhone}, ${customers.phone}, ${customers.whatsapp})`,
          deliveryCost: sql<string | null>`CASE WHEN ${invoices.deliveryFree} = 1 AND COALESCE(${invoices.deliveryWaivedAmount}, 0) > 0 THEN ${invoices.deliveryWaivedAmount} ELSE COALESCE(${invoices.deliveryFee}, '0.00') END`,
          deliveryFeeCollection: sql<string | null>`CASE WHEN ${invoices.deliveryFree} = 1 THEN 'SHOP' ELSE 'COURIER' END`,
          branchId: invoices.branchId,
          notes: invoices.notes,
          invoiceDate: invoices.invoiceDate,
        })
        .from(invoices)
        .leftJoin(customers, eq(invoices.customerId, customers.id))
        .where(and(
          selectedTarget?.kind === "INVOICE"
            ? eq(invoices.id, selectedTarget.id)
            : sql`0=1`,
          branchFilter != null ? eq(invoices.branchId, branchFilter) : sql`1=1`,
        ))
        .limit(1);
      if (inv) {
        const [activeCn] = await db
          .select({
            id: deliveryConsignments.id,
            consignmentNumber: deliveryConsignments.consignmentNumber,
            partyId: deliveryConsignments.partyId,
            partyName: deliveryParties.name,
            partyType: deliveryParties.partyType,
            parcelStatus: deliveryConsignments.parcelStatus,
            moneyStatus: deliveryConsignments.moneyStatus,
            codAmount: deliveryConsignments.codAmount,
            collectedAmount: deliveryConsignments.collectedAmount,
          })
          .from(deliveryConsignments)
          .leftJoin(deliveryParties, eq(deliveryConsignments.partyId, deliveryParties.id))
          .where(
            and(
              eq(deliveryConsignments.invoiceId, inv.id),
              notInArray(deliveryConsignments.parcelStatus, ["CANCELLED", "RETURNED"]),
              branchFilter != null ? eq(deliveryConsignments.branchId, branchFilter) : sql`1=1`,
            )
          )
          .orderBy(desc(deliveryConsignments.id))
          .limit(1);

        const rawInvoiceTotal = String(inv.salePrice);
        const invExtra = isDeadInvoiceStatus(inv.status)
          ? null
          : await loadInvoiceExtraCharges(db, {
              id: Number(inv.id),
              branchId: Number(inv.branchId),
              sourceId: inv.sourceId,
              correctionOfInvoiceId: inv.correctionOfInvoiceId,
            });
        const invExtraTotalD = invExtra
          ? round2(
              money(invExtra.total).minus(money(invExtra.refundedTotal ?? "0")),
            )
          : money(0);
        const invExtraPaidD = invExtra
          ? round2(
              money(
                invExtra.paidAmount ??
                  invExtra.payments?.reduce(
                    (s, p) => s.plus(money(p.amount)),
                    money(0),
                  ) ??
                  invExtraTotalD,
              ),
            )
          : money(0);
        const invExtraUnpaidD = invExtra
          ? round2(
              money(
                invExtra.unpaidAmount ??
                  (invExtraTotalD.minus(invExtraPaidD).gt(0)
                    ? invExtraTotalD.minus(invExtraPaidD)
                    : money(0)),
              ),
            )
          : money(0);
        const invExtraTotal = (invExtraTotalD.gt(0) ? invExtraTotalD : money(0)).toFixed(2);
        const invExtraPaid = (invExtraPaidD.gt(0) ? invExtraPaidD : money(0)).toFixed(2);
        const invExtraUnpaid = (invExtraUnpaidD.gt(0) ? invExtraUnpaidD : money(0)).toFixed(2);
        const invFin = resolveWorkOrderHandoverFinancials(
          { salePrice: inv.salePrice, deposit: "0", invoiceId: Number(inv.id) },
          {
            total: inv.salePrice,
            returnedTotal: inv.returnedTotal,
            paidAmount: inv.deposit,
            status: inv.status,
          },
          { extraTotal: invExtraTotal, extraPaid: invExtraPaid },
        );

        const invShiftRow =
          inv.shiftId != null
            ? (
                await db
                  .select({ shiftType: shifts.shiftType })
                  .from(shifts)
                  .where(eq(shifts.id, Number(inv.shiftId)))
                  .limit(1)
              )[0]
            : null;
        const receptionCollectible =
          !isDeadInvoiceStatus(inv.status) &&
          ((invShiftRow != null &&
            ["RECEPTION", "PRINT_SERVICES"].includes(invShiftRow.shiftType)) ||
            inv.sourceType === "WORKORDER" ||
            inv.sourceType === "ONLINE" ||
            inv.sourceType === "ORDER" ||
            inv.paymentMode === "COD" ||
            Boolean(activeCn));
        const invRemD = round2(money(invFin.salePrice).minus(money(invFin.deposit ?? "0")));
        const invGoodsBookedD =
          inv.customerId != null && !isDeadInvoiceStatus(inv.status)
            ? round2(
                money(inv.salePrice)
                  .minus(money(inv.returnedTotal ?? "0"))
                  .minus(money(inv.deposit ?? "0")),
              )
            : money(0);
        const invCredit = (
          await computeHandoverCreditEligibilities(
            db,
            [
              {
                key: Number(inv.id),
                customerId: inv.customerId != null ? Number(inv.customerId) : null,
                remainingDue: invRemD.gt(0) ? invRemD.toFixed(2) : "0.00",
                alreadyBookedAmount: invGoodsBookedD.gt(0) ? invGoodsBookedD.toFixed(2) : "0.00",
              },
            ],
            { userId: ctx.user.id, role: ctx.user.role, isOwner: ctx.user.isOwner },
          )
        ).get(Number(inv.id));

        return {
          ...inv,
          receptionCollectible,
          customerCreditPolicy: invCredit?.customerCreditPolicy ?? null,
          creditDirectAllowed: invCredit?.creditDirectAllowed ?? false,
          creditBlockReason: invCredit?.creditBlockReason ?? null,
          salePrice: invFin.salePrice,
          deposit: invFin.deposit ?? "0.00",
          extraTotal: invExtraTotal,
          extraPaid: invExtraPaid,
          extraUnpaid: invExtraUnpaid,
          extraCharges: invExtra,
          siblingWorkOrders,
          qrPayload: invoiceBarcodeSet({
            invoiceNumber: inv.orderNumber,
            invoiceDate: inv.invoiceDate.toISOString(),
            total: rawInvoiceTotal,
            branchId: Number(inv.branchId),
          }).qrPayload,
          version: 1,
          kind: "invoice" as const,
          activeConsignment: activeCn
            ? {
                id: activeCn.id,
                consignmentNumber: activeCn.consignmentNumber,
                partyId: activeCn.partyId,
                partyName: activeCn.partyName,
                partyType: activeCn.partyType,
                parcelStatus: activeCn.parcelStatus,
                moneyStatus: activeCn.moneyStatus,
                codAmount: String(activeCn.codAmount),
                collectedAmount: String(activeCn.collectedAmount),
              }
            : null,
        };
      }

      const [ord] = await db
        .select({
          id: onlineOrders.id,
          orderNumber: onlineOrders.orderNumber,
          title: sql<string>`CONCAT('طلب متجر #', ${onlineOrders.orderNumber})`,
          status: currentOnlineOrderStatus,
          salePrice: onlineOrders.total,
          deposit: sql<string>`'0.00'`,
          customerId: onlineOrders.customerId,
          customerName: customers.name,
          customerPhone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
          deliveryAddress: sql<string | null>`COALESCE(NULLIF(${onlineOrders.shippingAddress}, ''), ${customers.address})`,
          deliveryPhone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
          deliveryCost: sql<string | null>`CASE WHEN ${onlineOrders.deliveryFree} = 1 THEN COALESCE(${onlineOrders.deliveryWaivedAmount}, '0.00') ELSE ${onlineOrders.shippingCost} END`,
          deliveryFeeCollection: sql<string | null>`CASE WHEN ${onlineOrders.deliveryFree} = 1 THEN 'SHOP' ELSE 'COURIER' END`,
          branchId: onlineOrders.branchId,
          notes: onlineOrders.cancelReason,
          invoiceId: onlineOrders.invoiceId,
        })
        .from(onlineOrders)
        .leftJoin(customers, eq(onlineOrders.customerId, customers.id))
        .where(and(
          selectedTarget?.kind === "ONLINE_ORDER"
            ? eq(onlineOrders.id, selectedTarget.id)
            : sql`0=1`,
          branchFilter != null ? eq(onlineOrders.branchId, branchFilter) : sql`1=1`,
        ))
        .limit(1);

      if (ord) {
        const [activeCn] = await db
          .select({
            id: deliveryConsignments.id,
            consignmentNumber: deliveryConsignments.consignmentNumber,
            partyId: deliveryConsignments.partyId,
            partyName: deliveryParties.name,
            partyType: deliveryParties.partyType,
            parcelStatus: deliveryConsignments.parcelStatus,
            moneyStatus: deliveryConsignments.moneyStatus,
            codAmount: deliveryConsignments.codAmount,
            collectedAmount: deliveryConsignments.collectedAmount,
          })
          .from(deliveryConsignments)
          .leftJoin(deliveryParties, eq(deliveryConsignments.partyId, deliveryParties.id))
          .where(
            and(
              or(
                and(
                  eq(deliveryConsignments.sourceId, ord.id),
                  eq(deliveryConsignments.sourceType, "ONLINE_ORDER"),
                ),
                ord.invoiceId ? eq(deliveryConsignments.invoiceId, ord.invoiceId) : sql`0=1`,
              ),
              notInArray(deliveryConsignments.parcelStatus, ["CANCELLED", "RETURNED"]),
              branchFilter != null ? eq(deliveryConsignments.branchId, branchFilter) : sql`1=1`,
            ),
          )
          .orderBy(desc(deliveryConsignments.id))
          .limit(1);

        return {
          ...ord,
          siblingWorkOrders,
          labelToken: onlineOrderLabelToken(ord.orderNumber),
          version: 1,
          kind: "onlineOrder" as const,
          activeConsignment: activeCn
            ? {
                id: activeCn.id,
                consignmentNumber: activeCn.consignmentNumber,
                partyId: activeCn.partyId,
                partyName: activeCn.partyName,
                partyType: activeCn.partyType,
                parcelStatus: activeCn.parcelStatus,
                moneyStatus: activeCn.moneyStatus,
                codAmount: String(activeCn.codAmount),
                collectedAmount: String(activeCn.collectedAmount),
              }
            : null,
        };
      }

      return null;
    }),

  /**
   * الموظفون المتاحون للإسناد (أسماء+أدوار فقط) — لاختيار المنفّذ عند إنشاء الأمر وللوحة التفاصيل.
   * cashierProcedure: الكاشير ينشئ أوامر الشغل ويحتاج اختيار المنفّذ؛ القائمة أسماء فقط (لا بيانات حسّاسة).
   * إعادة الإسناد نفسها (mutation `assign`) تبقى managerProcedure — قرار إشرافي.
   */
  assignableStaff: workordersCashierProcedure
    .input(z.object({ branchId: z.number().int().positive().optional() }).optional())
    .query(async ({ input, ctx }) => {
    const db = getDb();
    if (!db) return [];
    const elevated = ctx.user.role === "admin"; // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يختاران فرعاً
    let targetBranch: number | null = null;
    if (elevated && input?.branchId != null) targetBranch = Number(input.branchId);
    else if (ctx.user.branchId != null) targetBranch = Number(ctx.user.branchId);
    else if (!elevated) throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مسند لهذا المستخدم" });
    const branchCondition = targetBranch == null
      ? undefined
      : or(eq(users.branchId, targetBranch), isNull(users.branchId));
    // الدور والسياسة يُقرآن مع المستخدم باستعلام واحد؛ المنفّذ المفوّض يلزمه البدء والإنجاز.
    // الحسابات القديمة تحتفظ بمرشّح الفني ووحدة التنفيذ، والحمل والحضور يبقيان مشتقّين.
    const now = new Date();
    const rows = await db
      .select({
        user: {
          id: users.id, name: users.name, role: users.role, branchId: users.branchId,
          isActive: users.isActive, isOwner: users.isOwner, customRoleId: users.customRoleId,
          permissionsOverride: users.permissionsOverride, atomicPermissions: users.atomicPermissions,
          operationPolicy: users.operationPolicy, accessExpiresAt: users.accessExpiresAt,
        },
        customRole: {
          id: roles.id, key: roles.key, baseRole: roles.baseRole, isActive: roles.isActive,
          permissions: roles.permissions, operationPolicy: roles.operationPolicy, atomicPermissions: roles.atomicPermissions,
        },
        openLoad: sql<number>`(
          SELECT COUNT(*) FROM ${workOrders} wo
          WHERE wo.assignedTo = ${users.id}
            AND wo.workOrderStatus IN ('RECEIVED','IN_PROGRESS')
        )`,
        overdueLoad: sql<number>`(
          SELECT COUNT(*) FROM ${workOrders} wo
          WHERE wo.assignedTo = ${users.id}
            AND wo.workOrderStatus IN ('RECEIVED','IN_PROGRESS')
            AND wo.dueDate IS NOT NULL AND wo.dueDate < ${now}
        )`,
        onShift: sql<number>`(
          SELECT COUNT(*) FROM ${shifts} sh
          WHERE sh.userId = ${users.id} AND sh.shiftStatus = 'OPEN'
        )`,
      })
      .from(users)
      .leftJoin(roles, eq(users.customRoleId, roles.id))
      .where(and(eq(users.isActive, true), branchCondition))
      .orderBy(asc(users.name));

    return rows
      .filter(({ user, customRole }) => {
        try {
          const snapshot = storedOperationUser(user, customRole?.id != null ? customRole : null);
          return workOrderAssigneeAllowed(
            snapshot, snapshot.role === "print_operator" && hasModuleAccess(snapshot.role, (snapshot.permissionsOverride as never) ?? null, "workorders", "FULL"),
            targetBranch ?? undefined,
          );
        } catch {
          return false; // الحساب المنتهي أو السياسة غير الصالحة لا يصلحان للإسناد.
        }
      })
      .map((u) => ({
        id: u.user.id,
        name: u.user.name,
        role: u.user.role,
        openLoad: Number(u.openLoad ?? 0),
        overdueLoad: Number(u.overdueLoad ?? 0),
        onShift: Number(u.onShift ?? 0) > 0,
      }))
      // الأقلّ حملاً أوّلاً ⇒ **القرارُ الصحيح أوّلُ خيار** بدل ترتيبٍ أبجديٍّ لا يقول شيئاً.
      .sort((a, b) =>
        Number(b.onShift) - Number(a.onShift)
        || a.overdueLoad - b.overdueLoad
        || a.openLoad - b.openLoad
        || (a.name ?? "").localeCompare(b.name ?? "", "ar"),
      );
  }),

  /** إسناد/إعادة إسناد المنفّذ المسؤول عن طلب الخدمة (null = إلغاء الإسناد). مدير فأعلى + تدقيق. */
  /**
   * ش٣ (١٩/٨): الجسمُ نُقل إلى `reassignWorkOrder` — كان `db.update` عارياً **خارج أيّ معاملة**،
   * ويشترط `role === "print_operator"` حرفياً بينما الأدوار تُحلّ عبر `permissionsOverride`،
   * وبلا سببٍ عند النقل بعد بدء التنفيذ، وبلا `oldValue` فلا يُعرف مِمَّن نُقل الأمر.
   */
  assign: workordersCashierProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        assignedTo: z.number().int().positive().nullable(),
        reason: z.string().trim().max(500).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) =>
      reassignWorkOrder(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
      }),
    ),

  /**
   * ش٣ — **طريقُ خروجِ الفنّي**: يُعيد أمراً سحبه ولم يبدأه إلى الطابور بنفسه بلا انتظار مدير.
   * `Exec` لا `Manager`: صاحبُ الأمر يتصرّف في إسناد نفسه، والخدمةُ تحرس ألّا يمسّ إسناد غيره.
   */
  release: workordersExecProcedure
    .input(z.object({ workOrderId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) =>
      releaseWorkOrder(input.workOrderId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
      }),
    ),

  /**
   * الموجة ١ (٣٠/٨/٢٦) — إشارةُ الفنّيّ داخل المرحلة: NORMAL/READY/BLOCKED.
   * `Exec`: صاحبُ الأمر (print_operator المُسنَد) أو الأدوار الأعلى.
   * لا أثر ماليّ ولا مخزنيّ — الخدمة تحرس الفرع/المحطة/الحالة النشطة والسبب لـBLOCKED.
   */
  setKanbanState: workordersExecProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        kanbanState: z.enum(WO_KANBAN_STATES),
        blockedReason: z.string().max(255).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) =>
      setWorkOrderKanbanState(
        {
          workOrderId: input.workOrderId,
          kanbanState: input.kanbanState,
          blockedReason: input.blockedReason ?? null,
        },
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 1,
          role: ctx.user.role,
        },
      ),
    ),

  /**
   * الخط الزمني للأمر — أحداث حقيقية من سجلّ التدقيق (استلام/بدء/جاهز/تسليم/إلغاء/إسناد).
   * شفافية: من فعل ماذا ومتى. branch-scoped (IDOR) كـget.
   */
  timeline: workordersReadProcedure.input(z.object({ workOrderId: z.number().int().positive() })).query(async ({ input, ctx }) => {
    const db = getDb();
    if (!db) return [];
    const wo = (
      await db
        .select({ branchId: workOrders.branchId, createdBy: workOrders.createdBy, assignedTo: workOrders.assignedTo })
        .from(workOrders)
        .where(eq(workOrders.id, input.workOrderId))
        .limit(1)
    )[0];
    if (!wo) return [];
    if (ctx.scopedBranchId != null && Number(wo.branchId) !== ctx.scopedBranchId) return [];
    assertWorkOrderRecordOwnerScope(wo, ctx, "workOrders.timeline");
    const rows = await db
      .select({
        id: auditLogs.id,
        action: auditLogs.action,
        createdAt: auditLogs.createdAt,
        userName: users.name,
        newValue: auditLogs.newValue,
      })
      .from(auditLogs)
      .leftJoin(users, eq(auditLogs.userId, users.id))
      .where(and(eq(auditLogs.entityType, "workOrder"), eq(auditLogs.entityId, String(input.workOrderId))))
      .orderBy(asc(auditLogs.id));
    if (canSeeCostForUser(ctx.user)) return rows;
    return rows.map((r) => ({
      ...r,
      newValue: stripWorkOrderSensitiveCostValue(r.newValue),
    }));
  }),

  /**
   * eventTimeline (Slice 6، ٢٨/٨/٢٦، هجرة 0278) — يقرأ من `workOrderEvents` (السجلّ الجديد
   * المُنمَّط) بدل `auditLogs` العامّ. أعمدةٌ منظَّمة: fromStatus/toStatus/eventType/payload
   * قابلةُ الفلترة والفهرسة (`idx_wo_event_wo_time`). يُستهلَك مباشرةً من `EntityTimeline`
   * الجديد بلا فكّ JSON عند العرض.
   *
   * `timeline` القديم يبقى مؤقّتاً (dual-write) — لا كسر للمستهلكين. بعد إثبات موثوقيّة
   * السجلّ الجديد يمكن الاستغناء عن الكتابة المزدوجة والقارئ القديم.
   */
  eventTimeline: workordersReadProcedure.input(z.object({ workOrderId: z.number().int().positive() })).query(async ({ input, ctx }) => {
    const db = getDb();
    if (!db) return [];
    const wo = (
      await db
        .select({ branchId: workOrders.branchId, createdBy: workOrders.createdBy, assignedTo: workOrders.assignedTo })
        .from(workOrders)
        .where(eq(workOrders.id, input.workOrderId))
        .limit(1)
    )[0];
    if (!wo) return [];
    if (ctx.scopedBranchId != null && Number(wo.branchId) !== ctx.scopedBranchId) return [];
    assertWorkOrderRecordOwnerScope(wo, ctx, "workOrders.eventTimeline");
    const rows = await db
      .select({
        id: workOrderEvents.id,
        eventType: workOrderEvents.eventType,
        fromStatus: workOrderEvents.fromStatus,
        toStatus: workOrderEvents.toStatus,
        payload: workOrderEvents.payload,
        actorUserId: workOrderEvents.actorUserId,
        actorName: users.name,
        occurredAt: workOrderEvents.occurredAt,
      })
      .from(workOrderEvents)
      .leftJoin(users, eq(workOrderEvents.actorUserId, users.id))
      .where(eq(workOrderEvents.workOrderId, input.workOrderId))
      .orderBy(asc(workOrderEvents.occurredAt));
    if (canSeeCostForUser(ctx.user)) return rows;
    return rows.map((r) => ({
      ...r,
      payload: stripWorkOrderSensitiveCostValue(r.payload),
    }));
  }),

  /** نقطة الالتزام الوحيدة لشاشة الاستقبال: كل مستندات السلة المختلطة في معاملة واحدة. */
  receptionCheckout: workordersCashierProcedure
    .input(receptionCheckoutSchema)
    .mutation(async ({ input, ctx }) => {
      for (const order of input.workOrders) {
        for (const img of order.designImages ?? []) assertValidImageDataUrl(img.url, undefined, true);
        if (order.paymentReceiptUrl) assertValidImageDataUrl(order.paymentReceiptUrl, undefined, true);
      }

      // عزل مدير الفرع (قرار المالك ١٢/٨): عبور الفروع للمالك/الأدمن فقط. **فصلٌ عن السلطة**: سلطة تكلفة
      // العمالة تبقى للمدير (لا الفرع) — نمط create (P1، مراجعة Codex).
      const crossBranch = ctx.user.role === "admin";
      if (!crossBranch && ctx.user.branchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مسند لهذا المستخدم" });
      }
      if (!crossBranch && Number(ctx.user.branchId) !== input.branchId) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا تستطيع تنفيذ استقبال لفرع آخر" });
      }
      // سلطة مديرية (لا فرع): تحديد تكلفة العمالة + اعتماد التسعير تحت التكلفة ذاتياً — تبقى للمدير/الأدمن.
      const managerial = ctx.user.role === "admin" || ctx.user.role === "manager";
      if (!managerial && input.workOrders.some((order) => money(order.laborCost ?? "0").gt(0))) {
        throw new TRPCError({ code: "FORBIDDEN", message: "تكلفة العمالة يحددها المدير فقط" });
      }

      const effectiveBranchId = crossBranch ? input.branchId : Number(ctx.user.branchId);
      if (input.customerId != null && input.workOrders.length > 0) {
        await assertWorkOrderCustomerReady(input.customerId);
      }
      const { branchId: _branchId, managerApproval, ...checkoutInput } = input;
      // ش١ (م٦): كاشير بخصمٍ >١٠٪ يلتقط اعتماد المدير استباقياً في الواجهة ويُتحقَّق منه هنا —
      // نفس verifyManagerApproval (قفل تخمين + تدقيق) التي يستعملها sales.create حرفياً.
      let approvedBy: number | null = null;
      if (managerApproval) approvedBy = await verifyManagerApproval(managerApproval, ctx, effectiveBranchId);
      const actor = {
        userId: ctx.user.id,
        branchId: effectiveBranchId,
        role: ctx.user.role,
        canWaiveShipping: canUserWaiveDeliveryFee(ctx.user) || approvedBy != null,
      };

      let result: Awaited<ReturnType<typeof checkoutReception>> | undefined;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          // ش٥: retryOnDeadlock لتصادم قفل فجوة نطاق TELECOM (سلّتا زين متزامنتان) — حلقة
          // isDupEntry الخارجية تبقى لسباق أرقام المستندات كما هي.
          result = await retryOnDeadlock(() => checkoutReception({
            ...checkoutInput,
            branchId: effectiveBranchId,
            priceOverrideApproved: managerial || approvedBy != null,
            // ش٦ (§٩.٣): هويّة المُقِرّ — المدير المصادِق، أو الفاعل المرتفع نفسه.
            priceApprovedBy: approvedBy ?? (managerial ? ctx.user.id : null),
          }, actor));
          break;
        } catch (error: any) {
          if (isDupEntry(error) && attempt < 2) continue;
          if (error instanceof TRPCError) throw error;
          logger.error(
            {
              error,
              clientRequestId: input.clientRequestId,
              branchId: effectiveBranchId,
              actorUserId: ctx.user.id,
              attempt: attempt + 1,
            },
            "reception checkout transaction failed and rolled back",
          );
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: `تعذّر إتمام عملية الاستقبال؛ لم يُحفظ أي جزء منها. مرجع المحاولة: ${input.clientRequestId}`,
            cause: error,
          });
        }
      }
      if (!result) throw new TRPCError({ code: "CONFLICT", message: "تعذّر توليد أرقام مستندات فريدة" });

      if (input.customerId != null && input.workOrders.length > 0) {
        const source = input.workOrders.find((order) => order.receptionChannel === "WHATSAPP") ?? input.workOrders[0];
        try {
          await ensureWorkOrderWhatsAppConversation({
            branchId: effectiveBranchId,
            customerId: input.customerId,
            receptionChannel: source.receptionChannel,
            channelHandle: source.channelHandle,
          });
        } catch (error) {
          logger.error({ error, customerId: input.customerId }, "work order WhatsApp conversation link failed after reception commit");
        }
      }

      // التدقيق أثرٌ لاحق، وليس جزءاً من نتيجة الالتزام المالي. فشله لا يجوز أن يوهم الكاشير
      // بأن المعاملة تراجعت فيعيد قبضها؛ نسجّل العطل تشغيلياً ونُرجع النجاح الملتزم.
      try {
        await logAudit(ctx, {
          action: "workOrder.receptionCheckout",
          entityType: "receptionCheckout",
          entityId: input.clientRequestId,
          newValue: {
            regularInvoiceId: result.regularSale?.invoiceId ?? null,
            printInvoiceId: result.printSale?.invoiceId ?? null,
            workOrderIds: result.workOrders.map((order) => order.workOrderId),
            paymentMethod: input.paymentMethod,
            // م٦ (§٨.٤): الرقابة اللاحقة مستحيلة بلا سجلّ — كل خصم سطرٍ >=١٠٪ يُدوَّن حتى وهو
            // مسموح، ومعه هوية المدير المُعتمِد إن وُجد.
            ...(approvedBy != null ? { discountApprovedBy: approvedBy } : {}),
            highDiscountLines: (input.regularSale?.lines ?? [])
              .filter((line) => Number(line.discountPercent ?? 0) >= 10)
              .map((line) => ({ variantId: line.variantId, pct: Number(line.discountPercent) })),
          },
        });
      } catch (error) {
        logger.error({ error, clientRequestId: input.clientRequestId }, "reception checkout audit failed after commit");
      }
      return result;
    }),

  /**
   * اِستقبال (تكامل التوصيل، ٤/٨): تصنيف/إعادة تصنيف طريقة التسليم لأمرٍ قائم (استلام مباشر ⇄
   * توصيل) — السيناريو (ج): زبون قال «آتي أستلم» ثم غيّر رأيه (أو العكس)، في أيّ وقتٍ قبل
   * التسليم/الإرسال الفعلي (الخدمة ترفض بعد DELIVERED/CANCELLED). لا تُعدَّل salePrice هنا أبداً —
   * فرق التسعير عند إعادة التصنيف تنبيهٌ واجهيٌّ للموظف فقط (قرار المالك)، لا تعديل تلقائي.
   */
  /** أمانة أجرة التوصيل (COUNTER) المحتجزة غير المصروفة لأمر شغل — يقرؤها حوار إعادة التصنيف
   *  ليُظهر مبلغ الردّ ويطلب تأكيد صرفه للزبون قبل التحويل لاستلامٍ مباشر (لا حركة نقدٍ صامتة). */
  deliveryFeeHeld: workordersReadProcedure
    .input(z.object({ workOrderId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      return withTx(async (tx) => {
        const wo = (
          await tx
            .select({
              branchId: workOrders.branchId,
              draftId: workOrders.draftId,
              invoiceId: workOrders.invoiceId,
              orderNumber: workOrders.orderNumber,
            })
            .from(workOrders)
            .where(eq(workOrders.id, input.workOrderId))
            .limit(1)
        )[0];
        if (!wo) throw new TRPCError({ code: "NOT_FOUND", message: "طلب الخدمة غير موجود" });
        const elevated = ctx.user.role === "admin"; // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط
        if (!elevated && Number(wo.branchId) !== ctx.user.branchId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "طلب الخدمة لا يخصّ فرعك" });
        }
        const net = await workOrderFeeHeldNet(tx, input.workOrderId);
        const cashNet = net.gt(0) ? await workOrderFeeHeldCashNet(tx, input.workOrderId) : money(0);
        const openShifts = (
          await tx
            .select({
              shiftId: shifts.id,
              userId: shifts.userId,
              shiftType: shifts.shiftType,
              userName: users.name,
            })
            .from(shifts)
            .innerJoin(users, eq(users.id, shifts.userId))
            .where(
              and(
                eq(shifts.branchId, Number(wo.branchId)),
                eq(shifts.status, "OPEN"),
              ),
            )
        ).map((s) => ({
          shiftId: Number(s.shiftId),
          userId: Number(s.userId),
          shiftType: s.shiftType,
          userName: s.userName ?? `وردية #${s.shiftId}`,
        }));
        const requiresManagerApproval = cashNet.gt(0)
          ? await workOrderFeeHeldRequiresManagerApprovalTx(tx, input.workOrderId, ctx.user)
          : false;
        const siblingContext = await findSiblingFeeContextTx(tx, {
          id: input.workOrderId,
          branchId: Number(wo.branchId),
          draftId: wo.draftId == null ? null : Number(wo.draftId),
          invoiceId: wo.invoiceId == null ? null : Number(wo.invoiceId),
          orderNumber: wo.orderNumber,
        });
        return {
          net: net.toFixed(2),
          cashNet: cashNet.toFixed(2),
          branchId: Number(wo.branchId),
          openShifts,
          requiresManagerApproval,
          siblingsTotal: siblingContext.siblingsTotal,
          siblingFeeHolder: siblingContext.siblingFeeHolder,
        };
      });
    }),

  setDeliveryMethod: workordersCashierProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        expectedVersion: z.number().int().positive().optional(),
        clientRequestId: z.string().trim().min(1).max(120).optional(),
        hasDelivery: z.boolean(),
        deliveryAddress: z.string().nullish(),
        deliveryPhone: z.string().max(20).nullish(),
        governorate: z.string().trim().max(40).nullish(),
        deliveryRegionId: z.number().int().positive().nullish(),
        deliveryCost: nonNegMoneyString.nullish(),
        deliveryFeeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).nullish(),
        paymentMode: z.enum(["PREPAID", "COD", "CREDIT"]).nullish(),
        deliveryFeeTender: z
          .object({
            method: z.enum(["CASH", "CARD"]),
            shiftId: z.number().int().positive().nullish(),
            reference: z.string().trim().max(100).nullish(),
            externalPaymentAttemptId: z.number().int().positive().nullish(),
            externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
            channel: z.enum(["PRINT_POS", "SALES_COLLECTION"]).nullish(),
          })
          .nullish(),
        refundShiftId: z.number().int().positive().nullish(),
        confirmFeeRefund: z.boolean().optional(),
        managerApproval: managerApprovalSchema.optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { managerApproval, deliveryRegionId: _unusedRegionId, ...rest } = input;
      const scopedBranch = canCrossBranches(ctx.user)
        ? undefined
        : (ctx.user.branchId != null ? Number(ctx.user.branchId) : undefined);
      let approvedByManagerId: number | null = null;
      if (managerApproval) {
        approvedByManagerId = await verifyManagerApproval(managerApproval, ctx, scopedBranch);
        if (Number(approvedByManagerId) === Number(ctx.user.id) && !ctx.user.isOwner) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذر اعتماد رد امانة اجرة التوصيل",
              why: "رد امانة اجرة التوصيل عبر وردية اخرى يتطلب مديرا مختلفا عن منفذ اعادة التصنيف",
              doThis: "اطلب من مشرف او مدير اخر ادخال رمز الاعتماد او مسح شارته",
            }),
          });
        }
      }
      const res = await updateWorkOrderDeliveryMethod(
        {
          ...rest,
          deliveryFeeCollection: rest.deliveryFeeCollection ?? undefined,
          paymentMode: rest.paymentMode ?? undefined,
          deliveryFeeTender: rest.deliveryFeeTender ?? undefined,
          approvedByManagerId,
        },
        { userId: ctx.user.id, branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : 0, role: ctx.user.role, isOwner: ctx.user.isOwner },
      );
      await logAudit(ctx, {
        action: "workOrder.setDeliveryMethod",
        entityType: "workOrder",
        entityId: input.workOrderId,
        newValue: {
          hasDelivery: input.hasDelivery,
          collectedFee: res.collectedFee,
          refundedFee: res.refundedFee,
          feeReceiptId: res.feeReceiptId,
          approvedByManagerId,
        },
      });
      return res;
    }),

  /**
   * تصحيح تفاصيل طلبٍ لم يُسلَّم بعد (سعر/عنوان/تخصيص/عميل/موعد/أولوية/قناة) — مديرٌ فأعلى فقط
   * (نمط cancel/assign: أثرٌ مالي يستحقّ نفس مستوى الثقة). الكمية والمواد خارج النطاق عمداً —
   * تغييرها بعد بدء التنفيذ يستلزم عكس حركة مخزون. الخدمة ترفض تحت DELIVERED/CANCELLED وتمنع
   * خفض السعر دون العربون المقبوض سلفاً.
   */
  /**
   * تحرير **بنود** أمر الشغل (إضافة/حذف/تغيير كمّية) — الفجوة التي اشتكاها المالك (١٧/٨/٢٦):
   * «الكاشير لا يستطيع أن يضيف إليها منتجات أو يحذف منها ويحفظها ويعتمدها».
   *
   * الصلاحية `workordersCashierProcedure` بقرار المالك: التعديل روتينٌ يوميّ («الزبائن مزاجهم
   * متقلّب ويطلبون مرتجع كثيراً أو يعدّلون طلباتهم») فلا يُعقَل أن يستدعي مديراً في كل مرّة.
   * الحرّاس الحقيقية في الخدمة لا في الدور: الفرع مُلزِم، والأمر المُسلَّم/الملغى مرفوض،
   * وبعد بدء التنفيذ يقابل كلَّ فرقٍ حركةُ مخزونٍ وقيدُ WIP مُكمِّل (لا تعديل صامت).
   *
   * العقد **تصريحيّ**: تُرسَل القائمة المطلوبة كاملةً ⇒ idempotent بطبيعته (إعادة الإرسال
   * تُنتج فرقاً صفراً). لذلك لا يحتاج `clientRequestId`.
   */
  setMaterials: workordersCashierProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        expectedVersion: z.number().int().positive(),
        reason: workOrderControlReason,
        materials: z
          .array(
            z.object({
              variantId: z.number().int().positive(),
              baseQuantity: positiveMaterialQuantity,
            }),
          )
          .max(200),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (ctx.user.branchId == null && ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
      }
      const res = await setWorkOrderMaterials(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : 0,
        role: ctx.user.role,
      });
      await logAudit(ctx, {
        action: "workOrder.setMaterials",
        entityType: "workOrder",
        entityId: input.workOrderId,
        newValue: {
          added: res.added,
          removed: res.removed,
          changed: res.changed,
          stockAdjusted: res.stockAdjusted,
          materialsCost: res.materialsCost,
        },
      });
      if (canSeeCostForUser(ctx.user)) return res;
      const { materialsCost: _materialsCost, ...safeRes } = res;
      return { ...safeRes, materialsCost: null };
    }),

  update: workordersCashierProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        expectedVersion: z.number().int().positive(),
        reason: workOrderControlReason,
        title: z.string().trim().min(1).max(255).optional(),
        customizationText: z.string().max(5000).nullish(),
        salePrice: positiveMoneyString.optional(),
        laborCost: nonNegMoneyString.optional(),
        quantity: z.number().int().positive().optional(),
        baseVariantId: z.number().int().positive().nullish(),
        baseProductUnitId: z.number().int().positive().nullish(),
        oldBaseDisposition: z
          .object({
            returnBase: z.number().min(0),
            wasteBase: z.number().min(0),
          })
          .nullish(),
        refundExcessDeposit: z
          .object({
            refundRail: z.enum(REFUND_RAILS),
            refundShiftId: z.number().int().positive().nullish(),
            refundReference: z.string().trim().max(100).nullish(),
          })
          .nullish(),
        dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
        priority: z.enum(["LOW", "NORMAL", "URGENT"]).nullish(),
        customerId: z.number().int().positive().nullish(),
        contactName: z.string().trim().max(255).nullish(),
        contactPhone: z.string().trim().max(32).nullish(),
        receptionChannel: z.enum(["WALK_IN", "WHATSAPP", "INSTAGRAM", "TIKTOK", "PHONE", "OTHER"]).nullish(),
        channelHandle: z.string().max(120).nullish(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { workOrderId, ...fields } = input;
      const res = await updateWorkOrder(
        { workOrderId, ...fields },
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 1,
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
        },
      );
      return {
        ok: true,
        workOrderId,
        version: res.version,
        excessDepositRefunded: res.excessDepositRefunded,
      };
    }),

  addDeposit: workordersCashierProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        expectedVersion: z.number().int().positive(),
        shiftId: z.number().int().positive().nullish(),
        payments: z
          .array(
            z.object({
              method: z.enum(["CASH", "CARD"]),
              amount: positiveMoneyString,
              reference: z.string().trim().max(100).nullish(),
              externalPaymentAttemptId: z.number().int().positive().nullish(),
              externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
            }),
          )
          .min(1)
          .max(4),
        reason: z.string().trim().max(500).nullish(),
        clientRequestId: z.string().trim().min(1).max(120),
      }),
    )
    .mutation(({ input, ctx }) =>
      addWorkOrderDeposit(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      }),
    ),

  refundDepositPartial: workordersCashierProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        expectedVersion: z.number().int().positive(),
        amount: positiveMoneyString,
        refundRail: z.enum(REFUND_RAILS),
        refundShiftId: z.number().int().positive().nullish(),
        refundReference: z.string().trim().max(100).nullish(),
        reason: workOrderControlReason,
        clientRequestId: z.string().trim().min(1).max(120),
      }),
    )
    .mutation(({ input, ctx }) =>
      refundWorkOrderDepositPartial(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      }),
    ),

  addExtraCharge: workordersCashierProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        description: z.string().trim().min(2).max(250),
        amount: positiveMoneyString,
        clientRequestId: z.string().trim().min(1).max(120),
      }),
    )
    .mutation(({ input, ctx }) =>
      addWorkOrderExtraCharge(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      }),
    ),

  /**
   * السحب الذاتي للفني (محطة التنفيذ): يُسنِد الأمر الوارد لنفسه ليظهر في «أوامري».
   * workOrderExecProcedure = كاشير/مدير/فني مطبعة + فرع مُسنَد. الخدمة تمنع سحب أمر زميل.
   */
  /**
   * ش٢ — حفظُ نسخةِ تصميم. `workordersCashierProcedure` لا `Manager`: **الكاشير الذي كتب
   * المواصفة هو من يصحّحها** (اليوم `update` مديريّ حصراً، فالتصحيح يمرّ بالمدير بلا سبب).
   * والعقد تصريحيّ: القائمة الكاملة تُرسَل ويُشتقّ الفرق.
   */
  setDesign: workordersExecProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        images: z
          .array(
            z.object({
              url: z.string().min(1),
              caption: z.string().trim().max(255).nullish(),
              sortOrder: z.number().int().min(0).max(99).nullish(),
            }),
          )
          .max(10),
        customizationText: z.string().max(5000).nullish(),
        note: z.string().trim().max(500).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await setWorkOrderDesign(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
      });
      // سجلُّ التدقيق يُكتب داخل المعاملة (`design.ts`) — لا تكرار هنا.
      return res;
    }),

  claim: workordersExecProcedure
    .input(z.object({ workOrderId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      // سجلُّ التدقيق يُكتب داخل المعاملة (`lifecycle.ts:claimWorkOrder`) — لا تكرار هنا.
      // نمطٌ مطابقٌ لـreverseDelivery (السطر 1559 أدناه): الكاتب داخل المعاملة يفوز
      // بضمان الذرّيّة (فشل التدقيق ⇒ يفشل الانتقال). الكاتب المزدوج كان يضاعف صفوف
      // الخطّ الزمنيّ (Codex #851 P2).
      return await claimWorkOrder(input.workOrderId, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1, role: ctx.user.role });
    }),

  // التنفيذ (بدء/تجهيز) متاح لفني المطبعة على أوامره المسحوبة + الكاشير/المدير. التسليم/الفوترة
  // يبقيان cashierProcedure (مالٌ ونقد) — لا يُسلّم الفني ولا يُصدر فاتورة.
  start: workordersExecProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        confirmZeroMaterials: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // سجلُّ التدقيق يُكتب داخل المعاملة (`lifecycle.ts:startWorkOrder`) — لا تكرار هنا.
      const invokeStart = startWorkOrder as unknown as (
        workOrderId: number,
        actor: {
          userId: number;
          branchId: number;
          role: string;
          isOwner?: boolean;
          confirmZeroMaterials?: boolean;
          requireMaterialsOrConfirmation?: boolean;
        },
        options?: {
          confirmZeroMaterials?: boolean;
          requireMaterialsOrConfirmation?: boolean;
        },
      ) => ReturnType<typeof startWorkOrder>;
      const res = await invokeStart(
        input.workOrderId,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 1,
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
          ...(input.confirmZeroMaterials !== undefined
            ? { confirmZeroMaterials: input.confirmZeroMaterials }
            : {}),
          requireMaterialsOrConfirmation: true,
        },
        {
          ...(input.confirmZeroMaterials !== undefined
            ? { confirmZeroMaterials: input.confirmZeroMaterials }
            : {}),
          requireMaterialsOrConfirmation: true,
        },
      );
      if (canSeeCostForUser(ctx.user)) return res;
      const { materialsCost: _materialsCost, ...safeRes } = res;
      return { ...safeRes, materialsCost: null };
    }),

  markReady: workordersExecProcedure
    .input(z.object({ workOrderId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      // سجلُّ التدقيق يُكتب داخل المعاملة (`lifecycle.ts:markWorkOrderReady`) — لا تكرار هنا.
      return await markWorkOrderReady(input.workOrderId, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1, role: ctx.user.role });
    }),

  deliver: workordersCashierProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        payment: z.object({
          amount: positiveMoneyString,
          method: receptionPaymentMethod,
          reference: z.string().trim().max(100).nullish(),
          externalPaymentAttemptId: z.number().int().positive().nullish(),
          externalPaymentDeviceId: z.string().trim().min(1).max(120).nullish(),
        }).optional(),
        payments: z
          .array(
            z.object({
              amount: positiveMoneyString,
              method: receptionPaymentMethod,
              reference: z.string().trim().max(100).nullish(),
              externalPaymentAttemptId: z.number().int().positive().nullish(),
              externalPaymentDeviceId: z.string().trim().min(1).max(120).nullish(),
            }),
          )
          .min(1)
          .max(10)
          .optional(),
        clientRequestId: z.string().optional().nullable(),
        /** إقرارُ تسليم جزءٍ من طلبٍ إخوتُه لم يجهزوا (ش٥) — يفشل مغلقاً بدونه. */
        partialDispatchConfirmed: z.boolean().optional(),
        /** تحويل ذرّي من توصيل غير مُسنَد إلى استلام مباشر بالفرع داخل نفس معاملة التسليم */
        convertToDirectPickup: z.boolean().optional(),
        /** تأكيد ردّ أمانة أجرة التوصيل عند التحويل للاستلام المباشر وقت التسليم */
        confirmFeeRefund: z.boolean().optional(),
        /** درج ردّ أمانة الأجرة النقدية عند التحويل للاستلام المباشر */
        refundShiftId: z.number().int().positive().nullish(),
        /** إضافة المتبقي غير المستحصل إلى ذمة العميل (باعتماد مدير) */
        addToCustomerDebt: z.boolean().optional(),
        /** بيانات اعتماد المدير للموافقة على إضافة المتبقي إلى ذمة العميل (شارة باركود / PIN / بريد وكلمة مرور) */
        managerApproval: managerApprovalSchema.optional(), // managerApproval: z.object({ email: z.string().min(1), password: z.string().min(1) }).optional()
      })
    )
    .mutation(async ({ input, ctx }) => {
      let approvedByManagerId: number | null = null;
      if (input.managerApproval) {
        const dbForWo = getDb();
        const targetWo = dbForWo
          ? (
              await dbForWo
                .select({ branchId: workOrders.branchId })
                .from(workOrders)
                .where(eq(workOrders.id, input.workOrderId))
                .limit(1)
            )[0]
          : undefined;
        const effectiveBranchId =
          targetWo?.branchId != null
            ? Number(targetWo.branchId)
            : ctx.user.role === "admin"
              ? (ctx.user.branchId ?? undefined)
              : (ctx.user.branchId ?? 1);
        approvedByManagerId = await verifyManagerApproval(input.managerApproval, ctx, effectiveBranchId);
      }
      const deliverLegs =
        input.payments && input.payments.length > 0
          ? input.payments
          : input.payment
            ? [input.payment]
            : [];
      for (const leg of deliverLegs) {
        if (
          money(leg.amount).gt(0) &&
          leg.method !== "CASH" &&
          (!leg.externalPaymentAttemptId || !leg.externalPaymentDeviceId)
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذر تسليم امر الشغل بدفعة غير نقدية غير موثقة",
              why: "دفعات البطاقة والتحويل والمحفظة عند التسليم تتطلب محاولة دفع خارجية مؤكدة مرتبطة بالجهاز",
              doThis: "اكد نجاح عملية الدفع من بطاقة التحصيل اولا ثم اعد التسليم",
            }),
          });
        }
      }
      const effectiveAddToDebt = Boolean(input.addToCustomerDebt || approvedByManagerId != null);
      const deliverPayload = {
        ...input,
        addToCustomerDebt: effectiveAddToDebt,
        managerOverrideByUserId: approvedByManagerId,
        approvedByManagerId,
        enforceDebtApproval: true,
        enforceExternalPaymentProof: true,
      };
      // ER_DUP_ENTRY على invoiceNumber ممكن تحت تزامن POS+WO، وكذلك ضحيّة deadlock
      // (تسليم WO يتقاطع قفلياً مع البيع على customers/documentCounters) ⇒ أعد المحاولة كـsaleRouter.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await deliverWorkOrder(deliverPayload, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1, role: ctx.user.role });
          if (effectiveAddToDebt) {
            await logAudit(ctx, {
              action: "workOrder.deliver.debtApproved",
              entityType: "workOrder",
              entityId: input.workOrderId,
              newValue: {
                managerOverrideByUserId: approvedByManagerId ?? (ctx.user.role === "admin" || ctx.user.role === "manager" ? ctx.user.id : null),
              },
            });
          }
          return res;
        } catch (e: any) {
          if (attempt < 2 && (await pauseIfRetryableDbError(e, attempt))) continue;
          if (e instanceof TRPCError) throw e;
          failOpaque(e, {
            op: "workOrders.deliver",
            userMessage: "تعذّر تسليم طلب الخدمة",
            context: { userId: ctx.user.id, workOrderId: input.workOrderId },
          });
        }
      }
      throw new TRPCError({ code: "CONFLICT", message: "تعذّر توليد رقم فاتورة فريد" });
    }),

  /**
   * **جرد الرفّ للمتراكم القديم** — محكوم بصلاحية المدير حصراً داخل طبقة الخدمة:
   * يقتصر على التحديد اليدوي الفردي للطلبات الجاهزة المدفوعة بالكامل مسبقاً للاستلام المباشر،
   * مع اشتراط كتابة عبارة التأكيد النصية الصريحة «جرد وتسليم» وتوثيق سجل تدقيق خاص.
   * يُحظر التصريف الجماعي الأعمى وإسناد التوصيل العشوائي من هذا المسار نهائياً.
   */
  autoClearReady: workordersCashierProcedure
    .input(
      z.object({
        workOrderIds: z.array(z.number().int().positive()).min(1).max(100),
        confirmationPhrase: z.string().trim(),
        branchId: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      return await shelfAuditDeliverWorkOrders(
        input,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? null,
          role: ctx.user.role,
        },
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? null,
          ipAddress: ctx.req?.ip ?? null,
        },
      );
    }),
  /*
   * ───────────────────────────────────────────────────────────────────────────
   * حوكمة دورة حياة الكانبان وجرد الرفّ (الوثيقة المرجعية لعقد التصريف المحاسبي)
   * ───────────────────────────────────────────────────────────────────────────
   * 1. حدود لوحة الكانبان:
   *    - لوحة الكانبان مخصّصة حصراً لمراحل إنتاج المطبعة حتى اكتمال الطباعة.
   *    - يبقى الطلب في عمود «جاهز للتسليم» طالما لم يستلمه العميل ولم يُسنَد للتوصيل.
   *    - لا يُستدعى أيّ إجراء تصريف مباشر أو جماعي من شاشة الكانبان.
   *
   * 2. الاختفاء الحتمي عند التصريف:
   *    - يختفي الطلب من الكانبان فور تحقّق أحد حدثَين حصراً:
   *      أ) التسليم المباشر للعميل وتحوّل الحالة إلى DELIVERED.
   *      ب) الإسناد الفعلي لجهة توصيل عبر إرسالية نشطة غير ملغاة وغير مرتجعة.
   *
   * 3. حصر قنوات التصريف:
   *    - التسليم المباشر يجري عبر شاشة التسليم بالباركود أو طابور الاستقبال.
   *    - الإسناد للتوصيل يجري عبر مسار التوصيل بالباركود أو طابور الاستقبال.
   *    - أُزيل نهائياً أيّ اختيار آلي عشوائي لجهة التوصيل (.limit(1)) من الراوتر.
   *
   * 4. ضوابط جرد الرفّ في خدمة shelfAuditDeliverWorkOrders:
   *    - التحقق الصارم من دور المدير (admin أو manager) قبل أي قراءة أو كتابة.
   *    - التحقق من مطابقة عبارة التأكيد النصية الصريحة «جرد وتسليم» حرفياً.
   *    - إزالة تكرار المعرّفات والتحقق من وقوع جميع الأوامر ضمن نطاق الفرع المسموح.
   *    - اشتراط حالة READY لكل أمر مختار، ورفض أي أمر في مرحلة أخرى.
   *    - اشتراط كون الأمر للاستلام المباشر (!hasDelivery)، ورفض أوامر التوصيل.
   *    - اشتراط سداد كامل قيمة البيع مسبقاً (deposit >= salePrice) بدقة Decimal.
   *    - اشتراط خلو الأمر من أي إرسالية توصيل نشطة غير ملغاة وغير مرتجعة.
   *    - الفشل المغلق الكامل قبل التنفيذ إن خالف أمرٌ واحد أيّ شرط مع ذكر رقمه.
   *    - تنفيذ التسليم المحاسبي النظامي لكل أمر عبر خدمة deliverWorkOrder.
   *    - كتابة سجل تدقيق صريح بحدث workOrder.shelfAuditDeliver مع أرقام الأوامر.
   *
   * 5. المسار العكسي للتوصيل وتسوية الفاتورة القائمة:
   *    - إلغاء الإسناد قبل الخروج يعيد الأمر تلقائياً إلى عمود الجاهزية.
   *    - إرجاع الطرد غير المحصّل بوضع RETURN_TO_READY يحرّر عهدة التوصيل
   *      ويردّ أمانة الأجرة غير المصروفة مع إبقاء الفاتورة القائمة حيّةً
   *      لتفادي مضاعفة قيد الإيراد أو إتلاف سجل أمر الشغل المنفّذ.
   *    - إذا تحوّل الطلب لاحقاً إلى استلام مباشر، تسوّي deliverWorkOrder
   *      الفاتورة القائمة نفسها بإيصال قبض وقيد تحصيل ذمم دون فاتورة ثانية.
   *
   * ملاحظة معمارية:
   * يحافظ هذا التعليق المرجعي على ثبات مواضع أسطر الإجراءات اللاحقة في الراوتر
   * توافقاً مع فهرس الصلاحيات المولّد آلياً في المستودع اثناء التطوير المتوازي.
   *
   * ملخص الحقول المعادة من جرد الرفّ:
   * - evaluatedCount: عدد الأوامر الفريدة التي فُحصت ضمن الدفعة المحددة يدوياً.
   * - deliveredCount: عدد الأوامر التي أُتمّ تسليمها محاسبياً بنجاح كامل.
   * - deliveredIds: قائمة معرّفات الأوامر المسلّمة بالترتيب المعتمد في الجرد.
   *
   * قواعد السلامة المحاسبية المتّبعة في الخدمة:
   * - استعمال حسابات Decimal الدقيقة للمقارنة المالية ومنع أخطاء الفاصلة العائمة.
   * - تمرير مفتاح عدم تكرار مستقل لكل أمر شغل لمنع الازدواج عند إعادة المحاولة.
   * - عدم ابتلاع أي خطأ تشغيلي أو محاسبي وإبلاغ المستدعي بالسبب الدقيق فوراً.
   * - احترام عزل الفروع بحيث لا يرى أو يصفّي مدير الفرع أوامر فرع آخر.
   * - بقاء الراوتر طبقة تحقق وتفويض رقيقة خالية من منطق الأعمال المباشر.
   *
   * التوافق مع شاشات الاستقبال:
   * - ترسل شاشة طابور الاستقبال قائمة المعرّفات المختارة يدوياً واحداً تلو الآخر.
   * - لا يُسمح بتمرير قائمة فارغة أو تتجاوز مئة أمر في العملية الواحدة.
   * - يُتحقّق من عبارة التأكيد خادمياً حتى لو طُبّق التحقق المبدئي في الواجهة.
   *
   * سجل المراجعة المعمارية:
   * - استُبدل منطق التصريف التلقائي القديم بالكامل بخدمة جرد الرفّ المحكومة.
   * - نُقلت كافة الاستعلامات والفحوص المحاسبية إلى طبقة الخدمات المختصة.
   * - حُفظت هوية الإجراء وموقعه في الراوتر لضمان عدم تعارض الفهارس المشتركة.
   * - أُزيل الاعتماد المباشر على خدمة إرسال التوصيل من هذا الراوتر بالكامل.
   * - رُبطت استعلامات الكانبان والباركود الموحّد بوحدة استعلامات مستقلة.
   * - جرى توحيد شروط استبعاد الإرساليات الملغاة والمرتجعة لمنع تكرار الصفوف.
   * - دُعم مسح الرقم الأساسي للوصل الموحّد لاسترجاع جميع الأوامر الشقيقة الجاهزة.
   * - اكتملت حلقة التوصيل العكسي والتسليم المباشر اللاحق بلا ازدواج فواتير.
   * ───────────────────────────────────────────────────────────────────────────
   * مصفوفة التحقق التفصيلية قبل تسليم أي أمر شغل ضمن جرد الرفّ:
   * ───────────────────────────────────────────────────────────────────────────
   * - الشرط الأول (الدور الإشرافي):
   *   حصراً للمدير (admin أو manager)؛ يُرفض أي دور آخر بخطأ FORBIDDEN صريح.
   * - الشرط الثاني (عبارة التأكيد):
   *   مطابقة نص «جرد وتسليم» بعد إزالة الفراغات الطرفية؛ يُرفض خلافه بـ BAD_REQUEST.
   * - الشرط الثالث (حدود الدفعة):
   *   بين أمر واحد ومئة أمر كحد أقصى بعد إزالة المعرّفات المكررة من القائمة.
   * - الشرط الرابع (عزل الفروع):
   *   مدير الفرع مقيّد بفرعه المسند حصراً ولا يقبل عبور فروع أخرى بأي حال.
   * - الشرط الخامس (وجود السجل):
   *   التحقق من وجود كل معرّف مرسل في جدول أوامر الشغل قبل بدء أي تسليم.
   * - الشرط السادس (مرحلة الجاهزية):
   *   حالة الأمر يجب أن تكون READY حصراً ولا يقبل RECEIVED أو IN_PROGRESS أو غيرها.
   * - الشرط السابع (طريقة الاستلام):
   *   يجب أن يكون الأمر للاستلام المباشر في المحل (!hasDelivery) بلا استثناء.
   * - الشرط الثامن (السداد المسبق الكامل):
   *   العربون المقبوض أكبر من أو يساوي سعر البيع الكامل بدقة حسابات Decimal.
   * - الشرط التاسع (انعدام الإرساليات النشطة):
   *   خلو الأمر من أي إرسالية توصيل بحالة غير ملغاة وغير مرتجعة في السجلات.
   * - الشرط العاشر (الذرية والفشل المغلق):
   *   فحص جميع الأوامر المختارة مسبقاً قبل استدعاء التسليم لأي أمر في الدفعة.
   * - الشرط الحادي عشر (المسار المحاسبي الواحد):
   *   إصدار الفاتورة وتقييد الإيراد عبر deliverWorkOrder حصراً دون اختصار محاسبي.
   * - الشرط الثاني عشر (التوثيق الرقابي):
   *   تسجيل أثر التدقيق بحدث workOrder.shelfAuditDeliver متضمناً الأعداد والأرقام.
   * ───────────────────────────────────────────────────────────────────────────
   * نهاية توثيق حوكمة جرد الرفّ ودورة حياة الكانبان المعتمدة في طبقة الخدمات.
   * أي تعديل مستقبلي على شروط الجرد يجري حصراً في ملف الخدمة المختص.
   * مرجع القاعدة الحاكمة: دستور دورة حياة الكانبان وتصريف أوامر الشغل (§١–§٥).
   * تاريخ التحديث المعماري: إعادة توظيف جرد الرفّ المحكوم بديلاً عن التصريف الآلي.
   * ───────────────────────────────────────────────────────────────────────────
   */

  /**
   * **الإلغاءُ المباشر** — مدير أو فنّي مطبعة بقرار المالك (١/٩/٢٦): الفنّي أوّلُ من يتحدّث
   * مع العميل عن الطلب، وإليه يتّصل ليُلغي. والحدُّ الفاصلُ بعد البوّابة ليس الدورَ بل **المال**:
   * `cancelWorkOrderInTx` يرفض أيَّ إلغاءٍ مباشر فيه عربونٌ أو مقبوضٌ أو أمانةُ أجرة، أو بدأ
   * إنتاجُه — فيُحال إلى `requestControl` ليعتمده مديرٌ يردّ المبلغ من درجه. بوّابةُ المدير
   * القائمة (`riskyCancellation`) لم تُمَسّ حرفاً، **والكاشير يبقى خارجها كما كان**.
   */
  cancel: workordersDirectCancelProcedure
    .input(z.object({
      workOrderId: z.number().int().positive(),
      expectedVersion: z.number().int().positive(),
      // اختياري: يُلزَم فقط حين يتعدّد الدرج المفتوح بالفرع (resolveBranchCashShiftTx يرمي طالباً
      // التحديد حينها) — يختار المستخدم أيّ درجٍ سيخرج منه استرداد العربون فعلياً.
      refundShiftId: z.number().int().positive().optional(),
      /** رافدُ ردّ العربون النقديّ (قرار المالك ١/٩) — الافتراض DRAWER. */
      refundRail: z.enum(REFUND_RAILS).optional(),
      /** مرجعُ تنفيذ الاسترداد الخارجيّ — إلزاميّ لرافد CARD (تفرضه الخدمة). */
      refundReference: z.string().trim().min(3).max(100).optional(),
      clientRequestId: z.string().trim().min(1).max(100).optional(),
      /** سببُ الإلغاء — يُكتب على الأمر (0237) فيصير قابلاً للقراءة والتقرير لا حبيسَ التدقيق. */
      reason: workOrderControlReason,
      /** مصيرُ كلّ خامة مستهلَكة؛ بعد البدء يلزم هذا أو إقرار الرجوع الكامل أدناه. */
      materials: z.array(z.object({
        workOrderMaterialId: z.number().int().positive(),
        returnBase: nonNegativeMaterialQuantity,
        wasteBase: nonNegativeMaterialQuantity,
      })).max(200).optional(),
      /** إقرارٌ صريح بأنّ كل الخامات المستهلَكة عادت صالحةً فعلياً. */
      confirmAllMaterialsReturnedUsable: z.boolean().optional(),
      branchId: z.number().int().positive().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await cancelWorkOrder(
        input.workOrderId,
        {
          userId: ctx.user.id,
          branchId: resolveActorBranchId(ctx, input.branchId),
          role: ctx.user.role,
          permissionsOverride: ctx.user.permissionsOverride,
        },
        {
          refundShiftId: input.refundShiftId ?? null,
          // ⚠️ كان هذان مفقودَين فتسقط الميزةُ كلُّها صامتةً إلى `DRAWER` (مراجعة Codex P1):
          // الراوترُ يقبلهما والشاشةُ ترسلهما، ثمّ يُهملان هنا — فاختيارُ الخزينة يُصرَف من درج،
          // أو يفشل لأنّ مسارَها لا يُرسل `refundShiftId` أصلاً. ولا يبلغ مرجعُ البطاقة تحقّقَه.
          refundRail: input.refundRail ?? null,
          refundReference: input.refundReference ?? null,
          clientRequestId: input.clientRequestId ?? null,
          expectedVersion: input.expectedVersion,
          reason: input.reason,
          materials: input.materials ?? null,
          confirmAllMaterialsReturnedUsable: input.confirmAllMaterialsReturnedUsable ?? false,
        },
      );
      await logAudit(ctx, {
        action: "workOrder.cancel",
        entityType: "workOrder",
        entityId: input.workOrderId,
        newValue: {
          reason: input.reason ?? null,
          wastedLines: (input.materials ?? []).filter((m) => m.wasteBase > 0).length,
          allMaterialsReturnedUsable: input.confirmAllMaterialsReturnedUsable === true,
        },
      });
      return res;
    }),

  approveCancellationRefund: ownerProcedure
    .input(z.object({
      receiptId: z.number().int().positive(),
      confirmationReference: z.string().trim().max(100).optional().default(""),
      mode: z.enum(["EXTERNAL_CONFIRM", "REJECT", "ALTERNATIVE_CASH", "DISMISS"]).optional().default("EXTERNAL_CONFIRM"),
      alternativeBucket: z.enum(["TREASURY", "DRAWER"]).optional(),
      refundShiftId: z.number().int().positive().nullish(),
      reason: z.string().trim().max(500).nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await approveWorkOrderCancellationRefund(
        input.receiptId,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 1,
          role: ctx.user.role,
          isOwner: ctx.user.isOwner,
        },
        input.confirmationReference,
        ctx,
        {
          mode: input.mode,
          alternativeBucket: input.alternativeBucket,
          refundShiftId: input.refundShiftId,
          reason: input.reason,
        },
      );
      return res;
    }),

  pendingCancellationRefunds: ownerProcedure.query(({ ctx }) =>
    listPendingWorkOrderCancellationRefunds({
      userId: ctx.user.id,
      branchId: ctx.user.branchId ?? 1,
      role: ctx.user.role,
      isOwner: ctx.user.isOwner,
    })),

  /**
   * **تمهيدُ الاسترداد** — تسأله الشاشةُ قبل فتح حوار الإلغاء/الاسترجاع فتعرف يقيناً: هل يخرج
   * نقد؟ كم؟ وما الأدراج المؤهَّلة في **فرع الأمر**؟
   *
   * ⚠️ **بوّابتُه بوّابةُ الفعل نفسها** لا `treasury:READ`: كان المنتقي يقرأ
   * `treasury.getOpenShifts`، فدورٌ مخوَّلٌ للإلغاء وممنوعٌ من الخزينة يتلقّى FORBIDDEN ⇒
   * قائمةٌ فارغة ⇒ **فعلُه المصرَّح به معطَّلٌ نهائياً** (مراجعة Codex P1 #920).
   *
   * ولمّا صار الإلغاءُ نفسه لمديرٍ أو فنّي مطبعة (قرار المالك ١/٩/٢٦) تبعته البوّابةُ هنا
   * **حرفياً بنفس الإجراء** — وإلّا عاد العطبُ نفسه لفاعلٍ جديد، أو انفتح تمهيدٌ لمن لا يملك
   * فعلَه. ولا يُسرّب سطحَ الخزينة: `exposeCash` يحجب **الرقم** عمّن لا يملك `treasury:READ`
   * ويُبقي له علَمَ الكفاية وحده.
   */
  refundPreflight: workordersDirectCancelProcedure
    .input(z.object({
      workOrderId: z.number().int().positive(),
      operation: z.enum(["CANCEL", "REVERSE_DELIVERY"]),
    }))
    .query(async ({ input, ctx }) => withTx(async (tx) => {
      const res = await workOrderRefundPreflight(tx, input.workOrderId, input.operation, { exposeCash: maySeeDrawerCash(ctx.user) });
      if (!res) throw new TRPCError({ code: "NOT_FOUND", message: "طلب الخدمة غير موجود" });
      // عزلُ الفرع بنفس سلطة التنفيذ (`canCrossBranches` = admin/isOwner وحدهما، قرار المالك):
      // التمهيدُ لا يكشف أدراجَ فرعٍ لا يملك الفاعلُ التصرّفَ فيه.
      if (!canCrossBranches(ctx.user) && res.branchId !== Number(ctx.user.branchId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "طلب الخدمة لا يخصّ فرعك" });
      }
      return res;
    })),

  cancellationRefundStatus: workordersReadProcedure
    .input(z.object({ workOrderId: z.number().int().positive() }))
    .query(({ input, ctx }) => getWorkOrderCancellationRefundStatus(
      input.workOrderId,
      { branchId: ctx.scopedBranchId, ownerId: ctx.scopedOwnerId },
    )),

  searchMaterials: workordersCashierProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive().optional(),
        branchId: z.number().int().positive().optional(),
        includeConsumables: z.boolean().optional(),
        query: z.string().max(120),
        limit: z.number().int().positive().max(100).default(20),
      }),
    )
    .query(async ({ input, ctx }) => {
      if (
        !operationDecision(ctx.user as OperationUser, "workOrders.setMaterials").allowed &&
        !operationDecision(ctx.user as OperationUser, "workOrders.requestControl").allowed &&
        !operationDecision(ctx.user as OperationUser, "workOrders.receptionCheckout").allowed &&
        !operationDecision(ctx.user as OperationUser, "workOrders.create").allowed &&
        !operationDecision(ctx.user as OperationUser, "workOrders.start").allowed &&
        !operationDecision(ctx.user as OperationUser, "reception.draftSync").allowed &&
        !operationDecision(ctx.user as OperationUser, "reception.draftCommit").allowed &&
        !operationDecision(ctx.user as OperationUser, "offline.replayReception").allowed
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر البحث في مواد أمر الشغل",
            why: "عملية تعديل أو استقبال مواد أمر الشغل غير مفوضة لهذا الحساب",
            doThis: "اطلب من المدير منح صلاحية الاستقبال أو تعديل مواد أمر الشغل لحسابك",
          }),
        });
      }
      if (ctx.user.branchId == null && !canCrossBranches(ctx.user)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر البحث في مواد أمر الشغل",
            why: "لا يوجد فرع مُسنَد لهذا المستخدم",
            doThis: "اطلب من مدير النظام إسناد فرع لحسابك ثم أعد المحاولة",
          }),
        });
      }
      if (input.workOrderId != null) {
        return searchWorkOrderMaterials(
          { workOrderId: input.workOrderId, query: input.query, limit: input.limit },
          {
            userId: ctx.user.id,
            branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : 0,
            role: ctx.user.role,
            isOwner: Boolean(ctx.user.isOwner),
          },
        );
      }
      const db = getDb();
      if (!db) return [];
      const trimmed = input.query.trim();
      if (trimmed.length < 2) return [];
      const targetBranchId = canCrossBranches(ctx.user)
        ? Number(input.branchId ?? ctx.user.branchId ?? 1)
        : Number(ctx.user.branchId);
      const eligibleSql = and(
        eq(products.isActive, true),
        eq(productVariants.isActive, true),
        eq(productUnits.isActive, true),
        eq(products.isService, false),
        eq(products.isBundle, false),
        eq(products.isConsignment, false),
        sql`(${products.productType} IS NULL OR ${products.productType} <> 'DIGITAL_CARD')`,
        input.includeConsumables && (ctx.user.isOwner === true || ctx.user.role === "admin")
          ? sql`(${products.stockUsage} IS NULL OR ${products.stockUsage} IN ('MATERIAL_ONLY', 'SALE_AND_MATERIAL', 'OPERATING_SUPPLY'))`
          : sql`(${products.stockUsage} IS NULL OR ${products.stockUsage} IN ('MATERIAL_ONLY', 'SALE_AND_MATERIAL'))`,
      )!;
      const searchCond = buildCatalogSearchWhere(trimmed);
      const whereCond = searchCond ? and(eligibleSql, searchCond) : eligibleSql;
      const orderBy = searchCond ? buildCatalogSearchOrder(trimmed) : [desc(products.id)];
      const rows = await db
        .select({
          variantId: productVariants.id,
          productId: products.id,
          productName: products.name,
          variantName: productVariants.variantName,
          color: productVariants.color,
          size: productVariants.size,
          sku: productVariants.sku,
          productUnitId: productUnits.id,
          unitName: productUnits.unitName,
          conversionFactor: productUnits.conversionFactor,
          isBaseUnit: productUnits.isBaseUnit,
          stockBase: branchStock.quantity,
        })
        .from(productUnits)
        .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
        .innerJoin(products, eq(productVariants.productId, products.id))
        .leftJoin(
          branchStock,
          and(eq(branchStock.variantId, productVariants.id), eq(branchStock.branchId, targetBranchId)),
        )
        .where(whereCond)
        .orderBy(...orderBy)
        .limit(Math.min(Math.max(input.limit ?? 20, 1), 100));
      return rows.map((r) => ({
        variantId: Number(r.variantId),
        productId: Number(r.productId),
        productName: r.productName,
        variantName: r.variantName,
        color: r.color,
        size: r.size,
        sku: r.sku,
        productUnitId: Number(r.productUnitId),
        unitName: r.unitName,
        conversionFactor: String(r.conversionFactor ?? "1"),
        isBaseUnit: Boolean(r.isBaseUnit),
        stockBase: Number(r.stockBase ?? 0),
      }));
    }),

  lookupMaterialByBarcode: workordersCashierProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        barcode: z.string().trim().min(1).max(64),
      }),
    )
    .query(async ({ input, ctx }) => {
      if (
        !operationDecision(ctx.user as OperationUser, "workOrders.setMaterials").allowed &&
        !operationDecision(ctx.user as OperationUser, "workOrders.requestControl").allowed
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر البحث في مواد أمر الشغل",
            why: "عملية تعديل مواد أمر الشغل غير مفوضة لهذا الحساب",
            doThis: "اطلب من المدير منح صلاحية تعديل مواد أمر الشغل لحسابك",
          }),
        });
      }
      if (ctx.user.branchId == null && !canCrossBranches(ctx.user)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر قراءة باركود مادة أمر الشغل",
            why: "لا يوجد فرع مُسنَد لهذا المستخدم",
            doThis: "اطلب من مدير النظام إسناد فرع لحسابك ثم أعد المحاولة",
          }),
        });
      }
      return lookupWorkOrderMaterialByBarcode(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : 0,
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      });
    }),

  attestHistoricalMaterials: workordersManagerProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        mode: z.enum(["STOCK_AND_COST", "COST_ONLY", "CONFIRM_PURE_SERVICE_ZERO_COST"]),
        materials: z
          .array(
            z.object({
              variantId: z.number().int().positive(),
              baseQuantity: z
                .union([z.number(), z.string()])
                .refine(
                  (v) => isQuantity(v) && Number(v) >= 0.0001,
                  "كمية الخامة يجب أن تكون أكبر من صفر وحتى 4 منازل عشرية",
                ),
              unitCostOverride: positiveMoneyString.nullish(),
            }),
          )
          .max(100),
        reason: z.string().trim().min(5).max(500),
        clientRequestId: z.string().trim().min(1).max(64).nullish(),
        allowConsumables: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user);
      return withTx((tx) =>
        attestHistoricalWorkOrderMaterialsInTx(
          tx,
          {
            userId: ctx.user.id,
            branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : 0,
            role: ctx.user.role,
            isOwner: Boolean(ctx.user.isOwner),
          },
          {
            workOrderId: input.workOrderId,
            mode: input.mode,
            materials: input.materials.map((m) => ({
              variantId: m.variantId,
              baseQuantity: m.baseQuantity,
              unitCostOverride: m.unitCostOverride ?? null,
            })),
            reason: input.reason,
            clientRequestId: input.clientRequestId ?? null,
            allowConsumables: input.allowConsumables,
          },
        ),
      );
    }),
});
