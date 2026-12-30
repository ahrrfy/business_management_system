import { lockEconomicInventoryScope, readEconomicVariant } from "./inventory/economicOwnership";
import { reverseExcessInvoiceBadDebtWriteOffInTx } from "./commissions/badDebtWriteOff";
import {
  releaseRedeemedCouponsForFullReturnTx,
  voidUnusedCouponsIssuedByInvoiceTx,
} from "./couponService";
import { syncInvoiceSadaqahInTx } from "./zakatSadaqah/invoiceHook";
import { effectiveDeliveryLedgerEntrySql } from "./delivery/legacyLedger";
import { reverseAutoOffsetShopDeliveryFeeTx } from "./delivery/shopFeeAutoOffset";
import { deactivateReleasedFulfillmentItemForConsignmentTx } from "./fulfillment/itemLifecycle";
import { ledgerFeeDue } from "./delivery/fees";
import { reverseOnlineOrderLoyaltyPoints } from "./storeAdmin/loyaltyService";
import { TRPCError } from "@trpc/server";
import { assertNoActiveAftercareForInvoiceTx } from "./fulfillment/aftercareSources";
import { componentRightsAdjustments } from "../../drizzle/fulfillmentRightsSchema";
import {
  rightsAbsorbedAmount,
  rightsAdjustedComponentQuantity,
} from "./fulfillment/componentRightsPolicy";
import {
  canonicalOperationAllowed,
  storedCanonicalOperationAllowed,
  storedOperationUser,
} from "./authorization/operationAuthority";
import { appErrorMessage } from "@shared/errors";
import {
  evaluateRefundOperationalDecision,
  OperationalApprovalRequiredError,
} from "@shared/operationalDecision";
import { isDeadInvoice } from "@shared/predicates";
import { refundDueAfterReturn } from "@shared/predicates/invoiceRemaining";
import Decimal from "decimal.js";
import { addQuantities, quantityNumber } from "@shared/quantity";
import { allocatedReturnRounding, financialReturnItems, remainingInvoiceCashRounding } from "./returns/cashRounding";
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import {
  accountingEntries,
  customers,
  deliveryConsignments,
  deliveryLedgerEntries,
  deliveryParties,
  deliveryShipmentMembers,
  digitalSaleDetails,
  invoiceItemBundleComponents,
  invoiceItemServiceMaterials,
  invoiceItems,
  invoices,
  inventoryMovements,
  onlineOrders,
  productVariants,
  products,
  receipts,
  returnRequests,
  roles,
  salesControlRequests,
  shifts,
  users,
  workOrderMaterials,
  workOrders,
} from "../../drizzle/schema";
import { retryOnDeadlock } from "../lib/retryDeadlock";
import {
  applyPermissionOverrides,
  diffFromTemplate,
  moduleAccessAllowed,
  resolvePermissions,
  ROLE_TEMPLATES,
  type PermissionMap,
  type RoleKey,
} from "@shared/permissions";
import {
  resolveAtomicPermissions,
  resolveOperationalCaps,
  type AtomicPermissionsMap,
  type OperationalCaps,
} from "@shared/atomicPermissions";
import { classifyVariants } from "./bundleService";
import { localDayStart } from "./dateRange";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "./idempotency";
import { applyValuedInboundMovement } from "./inventoryService";
import { allocateLineCost } from "./billing";
import {
  adjustCustomerBalance,
  adjustDeliveryBalance,
  adjustSupplierBalance,
  computeInvoiceStatus,
  postEntry,
} from "./ledgerService";
import {
  appendDeliveryEvent,
  appendDeliveryLedgerEntry,
} from "./delivery/lifecycle";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  signedPostingLines,
  type AccountRole,
  type PostingProfile,
} from "./accounting/postingEngine";
import { money, round2, toDbMoney } from "./money";
import {
  openShiftIdTx,
  resolveBranchCashShiftTx,
  resolveNonCashAttributionShiftIdTx,
  shiftIdForCashTx,
} from "./shiftService";
import {
  assertCashOutAvailable,
  assertNonPhysicalOutReceipt,
  assertTreasuryOutException,
  computeDrawerCashBalance,
  lockCashSourceForUpdate,
  MATERIALIZED_RECEIPT_STATUSES,
} from "./cash/cashAvailability";
import { assertNoPendingHeldFeeRefundTx } from "./delivery/feeHeld";
import { refundHeldInvoiceFeeTx } from "./delivery/returns";
import {
  effectiveRefundCap,
  isSurfacedRefundMethod,
  loadRefundCaps,
} from "./returns/refundCaps";
import {
  allocateSplitRefundLegsAcrossGoodsAndExtra,
  lockInvoiceExtraChargesForReversalTx,
  reverseInvoiceExtraChargesInTx,
  type ExtraChargeReturnSelection,
} from "./returns/invoiceExtraChargesReversal";
import { withTx, type Actor } from "./tx";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import { reverseInvoiceSaleInTx } from "./reversal/invoiceReversal"; // ق٧: المرتجعُ الكامل يمرّ بمحرّك العكس
import { reconcileDeliveryOnReturnTx } from "./delivery/returnReconciliation";
import { repairDeliveryCustodyFromRecordedEventsTx } from "./delivery/custody";
import { deliveryCustodyReturnIntent } from "./delivery/posting";
import type { Tx } from "../db";
import { extractInsertId } from "../lib/insertId";
import { logAuditTx } from "./auditService";
import { userNameSnapshot } from "./userSnapshot";
import { classifyGiftPosting } from "./sale/giftPosting";
import { postDamagedReturnReclassificationTx } from "./returns/damagedReturnReclassification";
import { paymentAssetRole } from "./sale/paymentPosting";
import { nextVoucherNumber } from "./voucher/helpers";
import { assertNoActiveInstallmentPlanAfterInvoiceLockTx } from "./installment/guards";
import { assertPeriodOpen } from "./periodLockService";
import { todayUtcDate } from "./businessDay";
import {
  assertLockedInvoiceControlSnapshotTx,
  type InvoiceControlSnapshot,
} from "./sale/controlSnapshot";

type PaymentMethod = "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET";
export type ReturnDisposition = "RESTOCK" | "DAMAGED";
/** Internal adapter only: populated from an independently approved, source-locked settlement. */
export type ComponentRightsReturn = {
  invoiceItemId: number;
  componentVariantId: number;
  baseQuantity: number;
  usableBaseQuantity: number;
  commercialAmount: string;
  originalIssueValue: string;
  restoredValue: string;
  wholeItem?: boolean;
};
export type ComponentRightsRefundLeg = NonNullable<
  ReturnSaleInput["refund"]
> & { pendingExternal?: boolean };
const RETURN_AMOUNT_IDEMPOTENCY_OPERATION = "sale.return.amount";

/** يخزن (القيمة، هل اكتمل المرتجع) بلا إشارة؛ 2×الفلس + 1 للكامل، و+0 للجزئي. */
export function returnResultRefId(amount: Decimal, fullyReturned: boolean): number {
  const minor = round2(amount).times(100);
  const encoded = minor.times(2).plus(fullyReturned ? 1 : 0);
  if (!minor.isInteger() || minor.lt(0) || encoded.gt(Number.MAX_SAFE_INTEGER)) {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قيمة المرتجع خارج نطاق الحفظ الآمن" });
  }
  return encoded.toNumber();
}

export function returnResultFromRefId(refId: number): {
  amount: Decimal;
  fullyReturned: boolean;
} {
  return {
    amount: money(Math.floor(refId / 2)).dividedBy(100),
    fullyReturned: refId % 2 === 1,
  };
}

/**
 * تسوية الزبون العابر: قرارٌ صريح مستقلّ عن `refund` التاريخيّ للعملاء المسجّلين.
 * إبقاء `method` في العقد مقصود: تقبل طبقة النقل الحمولة ثم تعطي الخدمة رسالة العمل
 * التوجيهية عند محاولة CARD/تحويل، بدلاً من خطأ enum تقنيّ لا يشرح المسار المتاح.
 */
export interface WalkInReturnResolution {
  kind: "IMMEDIATE_REFUND";
  method: PaymentMethod;
  amount: string;
  shiftId?: number | null;
  cashBucket?: "DRAWER" | "TREASURY" | null;
  reference?: string | null;
  reason: string;
  disposition: ReturnDisposition;
}

export interface ReturnLineInput {
  invoiceItemId: number;
  baseQuantity: number;
}
export interface ReturnSaleInput {
  invoiceId: number;
  lines: ReturnLineInput[];
  /** بنود الأجور الإضافية المطلوب إرجاعها وعكسها ذرّياً مع الفاتورة. */
  extraChargeLines?: ExtraChargeReturnSelection[];
  /** `reference` = مرجع عملية جهاز الدفع، إلزاميّ للردّ بالبطاقة (إثباتٌ لا إقفال). */
  refund?: {
    amount: string;
    method: PaymentMethod;
    shiftId?: number | null;
    cashBucket?: "DRAWER" | "TREASURY" | null;
    reference?: string | null;
  } | null;
  /** إلزاميّ فقط حين لا تملك الفاتورة customerId؛ النطاق الحالي ردّ CASH فوري كامل. */
  resolution?: WalkInReturnResolution | null;
  restock?: boolean;
  /** استقطاع أجرة التوصيل المجاني من استرداد المرتجع حين سقوط شرط العرض بعد التسليم الفعلي. */
  deductDeliveryFee?: boolean;
  /** Idempotency: نفس المفتاح يُعاد تشغيله بنتيجة المرتجع الأول (لا استرداد/إرجاع مزدوج). */
  clientRequestId?: string | null;
  /** لقطة داخلية من طلب التحكم؛ تُطابَق بعد قفل الفاتورة وقبل أول أثر. */
  controlExpectedSnapshot?: InvoiceControlSnapshot | null;
  /**
   * **تفويضٌ داخليّ حصراً — لا يقبله أيّ راوتر.** عكسُ `correctSale` الكامل قبل إعادة الإصدار.
   * يُعفي من حارس «الزبون العابر يجب أن يُردّ له»: المال هنا لا يُحتجَز بلا طرف، بل يُنقل
   * إلى الفاتورة المصحّحة عبر `preCollected` في نفس المعاملة. بدون هذا الاستثناء كان تصحيح
   * أيّ فاتورةٍ نقديّةٍ لزبونٍ عابر يُرفَض كلّياً.
   */
  internalCorrectionReversal?: boolean;
  /**
   * سببُ المرتجع للعميل **المسجَّل** — يُخزَّن في نصّ قيد RETURN (تصويب مراجعة Codex، P2).
   * `resolution.reason` يخصّ الزبون العابر وحده، فكان سببُ المالك الفوريّ يُتحقَّق منه في
   * الراوتر ثمّ **لا يُخزَّن في أيّ مستندٍ دائم** — يبقى في `logAudit` وحده وهو best-effort.
   */
  operatorReason?: string | null;
}

export type UnremittedDeliverySnapshot = {
  id: number;
  partyId: number;
  branchId: number;
  consignmentNumber: string;
  codAmount: string;
  collectedAmount: string | null;
  counterSettledAmount: string | null;
  status: string;
  parcelStatus: string;
  moneyStatus:
    | "NOT_APPLICABLE"
    | "UNSETTLED"
    | "PARTIAL"
    | "SETTLED"
    | "CANCELLED"
    | "WRITTEN_OFF";
  remittanceId: number | null;
  custodyRecognizedAt?: Date | null;
  deliveryFee?: string | null;
  feeCollection?: string | null;
};

export type RemainingDeliveryCustody = {
  total: Decimal;
  shortfall: Decimal;
};

/** قيمة المرتجع تمتص المتبقي غير المدفوع أولاً؛ وما زاد وحده يمس المال المقبوض. */
export function allocateReturnAgainstInvoice(
  invoice: { total: string; paidAmount: string; returnedTotal?: string | null },
  returnAmount: Decimal,
): { unpaidRelief: Decimal; paidRelief: Decimal } {
  const liveNetBeforeReturn = round2(
    Decimal.max(0, money(invoice.total).minus(money(invoice.returnedTotal ?? "0"))),
  );
  const unpaidBeforeReturn = round2(
    Decimal.max(0, liveNetBeforeReturn.minus(money(invoice.paidAmount))),
  );
  const unpaidRelief = round2(Decimal.min(returnAmount, unpaidBeforeReturn));
  return {
    unpaidRelief,
    paidRelief: round2(Decimal.max(0, returnAmount.minus(unpaidRelief))),
  };
}

/** دفتر التوصيل هو الحقيقة: يفصل النقد الفعلي عن العجز غير النقدي بلا تخمين من `codAmount`. */
export async function remainingUnremittedDeliveryCustody(
  tx: Tx,
  consignmentId: number,
): Promise<RemainingDeliveryCustody> {
  const row = (
    await tx
      .select({
        amount: sql<string>`COALESCE(SUM(CASE
          WHEN ${deliveryLedgerEntries.entryType} IN ('COD_COLLECTED','SHORTFALL_ASSIGNED') THEN ${deliveryLedgerEntries.amount}
          WHEN ${deliveryLedgerEntries.entryType} IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF','SHORTFALL_SETTLED') THEN -${deliveryLedgerEntries.amount}
          ELSE 0 END), 0)`,
        shortfall: sql<string>`COALESCE(SUM(CASE
          WHEN ${deliveryLedgerEntries.entryType} = 'SHORTFALL_ASSIGNED' THEN ${deliveryLedgerEntries.amount}
          WHEN ${deliveryLedgerEntries.entryType} = 'SHORTFALL_SETTLED' THEN -${deliveryLedgerEntries.amount}
          ELSE 0 END), 0)`,
      })
      .from(deliveryLedgerEntries)
      .where(and(eq(deliveryLedgerEntries.consignmentId, consignmentId), effectiveDeliveryLedgerEntrySql()))
  )[0];
  const total = round2(Decimal.max(0, money(row?.amount ?? "0")));
  return {
    total,
    shortfall: round2(Decimal.min(total, Decimal.max(0, money(row?.shortfall ?? "0")))),
  };
}

/**
 * عكس عهدة جهة التوصيل غير المورّدة آلياً عند إرجاع الفاتورة.
 * لا يخرج نقدٌ من درج الكاشير. المرتجع الجزئي يعكس حصته فقط ويبقي الطرد حيّاً؛
 * والمرتجع الكامل يغلق ما تبقّى من العهدة ويحوّل الطرد إلى راجع.
 */
export async function reverseUnremittedDeliveryConsignment(
  tx: Tx,
  cn: UnremittedDeliverySnapshot,
  invoiceId: number,
  customerId: number | null,
  invoiceNumber: string,
  actorUserId: number | null,
  amountToReverse: Decimal,
  unpaidExposureToRelease: Decimal,
  isFullReturn: boolean,
  eventKeySuffix: string,
  reason?: string | null,
): Promise<{ reversedCustody: Decimal }> {
  const available = await remainingUnremittedDeliveryCustody(tx, cn.id);
  const availableCustody = available.total;
  const reversedCustody = round2(
    Decimal.min(availableCustody, Decimal.max(0, amountToReverse)),
  );
  // العجز دينٌ غير نقدي؛ نغلقه أولاً كي لا نسجّل نقداً وهمياً راجعاً من يد المندوب.
  const reversedShortfall = round2(Decimal.min(available.shortfall, reversedCustody));
  const reversedCash = round2(reversedCustody.minus(reversedShortfall));
  const liveExposureBefore = round2(Decimal.max(
    0,
    money(cn.codAmount)
      .minus(money(cn.collectedAmount ?? "0"))
      .minus(money(cn.counterSettledAmount ?? "0")),
  ));
  const releasedExposure = round2(Decimal.min(
    liveExposureBefore,
    Decimal.max(0, unpaidExposureToRelease),
  ));
  const newCounterSettled = round2(
    money(cn.counterSettledAmount ?? "0")
      .plus(reversedCustody)
      .plus(releasedExposure),
  );
  const remainingCustody = round2(availableCustody.minus(reversedCustody));

  if (reversedCustody.gt(0)) {
    await adjustDeliveryBalance(tx, Number(cn.partyId), reversedCustody.neg());

    if (reversedCash.gt(0)) {
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${cn.id}:COD_RETURNED:RETURN:${eventKeySuffix}`,
        partyId: Number(cn.partyId),
        consignmentId: Number(cn.id),
        branchId: Number(cn.branchId),
        entryType: "COD_RETURNED",
        amount: toDbMoney(reversedCash),
        actorUserId,
        notes: `عكس نقد عهدة التوصيل لمرتجع الفاتورة ${invoiceNumber}`,
      });
    }
    if (reversedShortfall.gt(0)) {
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${cn.id}:SHORTFALL_SETTLED:RETURN:${eventKeySuffix}`,
        partyId: Number(cn.partyId),
        consignmentId: Number(cn.id),
        branchId: Number(cn.branchId),
        entryType: "SHORTFALL_SETTLED",
        amount: toDbMoney(reversedShortfall),
        actorUserId,
        notes: `تسوية عجز التوصيل بمرتجع الفاتورة ${invoiceNumber}`,
      });
    }

    const custodyPostingSource = {
      roleDebits: { AR: reversedCustody },
      roleCredits: { DELIVERY_FLOAT: reversedCustody },
    };
    await postEntry(tx, {
      entryType: "DELIVERY_REMIT",
      dedupeKey: `DELIVERY_RETURN:${cn.id}:${eventKeySuffix.slice(0, 32)}`,
      postingIntent: deliveryCustodyReturnIntent(reversedCustody),
      postingSourceComponents: custodyPostingSource,
      branchId: Number(cn.branchId),
      invoiceId,
      customerId,
      deliveryPartyId: Number(cn.partyId),
      amount: reversedCustody,
      createdBy: actorUserId,
      notes: `عكس عهدة التوصيل غير المورّدة لمرتجع الفاتورة ${invoiceNumber}`,
    });
  }

  if (releasedExposure.gt(0)) {
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `CN:${cn.id}:COD_RELEASED:RETURN:${eventKeySuffix}`,
      partyId: Number(cn.partyId),
      consignmentId: Number(cn.id),
      branchId: Number(cn.branchId),
      entryType: "COD_RELEASED",
      amount: toDbMoney(releasedExposure),
      actorUserId,
      notes: `تحرير الجزء غير المدفوع بمرتجع الفاتورة ${invoiceNumber}`,
    });
  }

  const unpaidFeeDue =
    cn.parcelStatus === "DELIVERED" ? await ledgerFeeDue(tx, Number(cn.id)) : money(0);
  const preserveDeliveredOnReturn =
    isFullReturn &&
    cn.parcelStatus === "DELIVERED" &&
    (remainingCustody.gt(0) || unpaidFeeDue.gt(0));
  const targetMoneyStatus = preserveDeliveredOnReturn && remainingCustody.gt(0)
    ? cn.moneyStatus
    : isFullReturn
      ? "CANCELLED"
      : remainingCustody.lte(0)
        ? "SETTLED"
        : cn.moneyStatus;
  if (isFullReturn) {
    if (!preserveDeliveredOnReturn) {
      await reverseAutoOffsetShopDeliveryFeeTx(tx, {
        consignmentId: Number(cn.id),
        actor: {
          userId: actorUserId ?? 0,
          branchId: Number(cn.branchId),
          role: "admin",
        },
        operationKey: `sale.return:${eventKeySuffix}`,
        reason: reason ?? `مرتجع فاتورة ${invoiceNumber}`,
      });
    }
    await deactivateReleasedFulfillmentItemForConsignmentTx(tx, cn);
  }
  await tx
    .update(deliveryConsignments)
    .set(isFullReturn && !preserveDeliveredOnReturn
      ? {
          counterSettledAmount: toDbMoney(newCounterSettled),
          status: "RETURNED",
          parcelStatus: "RETURNED",
          moneyStatus: targetMoneyStatus,
          returnedAt: new Date(),
          notes: sql`CONCAT(COALESCE(${deliveryConsignments.notes}, ''), ' | مرتجع بيع وعكس عهدة')`,
        }
      : {
          counterSettledAmount: toDbMoney(newCounterSettled),
          moneyStatus: targetMoneyStatus,
          ...(isFullReturn
            ? {
                notes: sql`CONCAT(COALESCE(${deliveryConsignments.notes}, ''), ' | مرتجع بيع بعد التسليم')`,
              }
            : {}),
        })
    .where(eq(deliveryConsignments.id, Number(cn.id)));

  await appendDeliveryEvent(tx, {
    eventKey: `CN:${cn.id}:${isFullReturn && !preserveDeliveredOnReturn ? "PARCEL_RETURNED" : "RETURN_SETTLEMENT"}:SALE_RETURN:${eventKeySuffix}`,
    consignmentId: Number(cn.id),
    eventType: isFullReturn && !preserveDeliveredOnReturn ? "PARCEL_RETURNED" : "RETURN_SETTLEMENT",
    fromParcelStatus: cn.parcelStatus,
    toParcelStatus: isFullReturn && !preserveDeliveredOnReturn ? "RETURNED" : cn.parcelStatus,
    fromMoneyStatus: cn.moneyStatus,
    toMoneyStatus: targetMoneyStatus,
    actorUserId,
    payload: {
      reason: reason ?? "مرتجع بيع - عكس عهدة التوصيل",
      invoiceId,
      reversedCustody: reversedCustody.toFixed(2),
      reversedCash: reversedCash.toFixed(2),
      reversedShortfall: reversedShortfall.toFixed(2),
      releasedExposure: releasedExposure.toFixed(2),
      remainingCustody: remainingCustody.toFixed(2),
      isFullReturn,
    },
  });

  return { reversedCustody };
}

/** جسم عكس المرتجع داخل معاملةٍ قائمة — يُعاد استعماله من correctSale (تصحيح الفاتورة)
 *  لعكسٍ كاملٍ ذرّيّ بلا فتح معاملةٍ ثانية. الغلاف العام returnSale يبقى بلا تغيير سلوكيّ. */
export async function returnSaleInTx(
  tx: Tx,
  input: ReturnSaleInput,
  actor: Actor,
  options: {
    requireUnpaidSource?: boolean;
    componentRights?: ComponentRightsReturn;
    componentRefunds?: ComponentRightsRefundLeg[];
    validateComponentRightsTx?: () => Promise<void>;
    splitRefundLegs?: ComponentRightsRefundLeg[];
  } = {},
) {
  // `refund` يبقى عقد العملاء المسجّلين كما هو. أمّا العابر فـresolution هو مصدر الحقيقة
  // ويُحوَّل داخلياً إلى نفس مسار الإيصال/القيد، فلا ننشئ سكّة مالية ثانية.
  const hasExtraChargeLines = Boolean(
    input.extraChargeLines && input.extraChargeLines.length > 0,
  );
  const refund = input.resolution
    ? {
        amount: input.resolution.amount,
        method: input.resolution.method,
        shiftId: input.resolution.shiftId ?? null,
        cashBucket: input.resolution.cashBucket ?? null,
        reference: input.resolution.reference ?? null,
      }
    : input.refund;
  const refundLegs: ComponentRightsRefundLeg[] =
    options.splitRefundLegs ?? options.componentRefunds ?? (refund ? [refund] : []);
  if (
    options.componentRefunds &&
    (!options.componentRights || !options.validateComponentRightsTx)
  )
    throw new Error("Component refund plan requires locked source validation");
  const cashRefund = refundLegs.find(
    (leg) => leg.method === "CASH" && money(leg.amount).gt(0),
  );
  const resolutionReason =
    typeof input.resolution?.reason === "string"
      ? input.resolution.reason.trim().replace(/\s+/g, " ")
      : // العميلُ المسجَّل: يقبل سبباً صريحاً من المُنفِّذ فيُخزَّن في نصّ القيد كما يُخزَّن سببُ العابر.
        typeof input.operatorReason === "string" &&
          input.operatorReason.trim().length >= 3
        ? input.operatorReason.trim().replace(/\s+/g, " ").slice(0, 500)
        : null;
  const resolutionDisposition = input.resolution?.disposition ?? null;
  const requestFingerprint = input.clientRequestId
    ? idempotencyHash(
        options.componentRights
          ? {
              input,
              componentRights: options.componentRights,
              componentRefunds: options.componentRefunds,
            }
          : options.splitRefundLegs
            ? {
                input,
                splitRefundLegs: options.splitRefundLegs,
              }
            : input,
      )
    : null;
  // Idempotency: تكرار الطلب نفسه يُعاد تشغيله بنتيجة المرتجع الأول بلا استرداد مكرّر.
  // قبل أي replay نتحقّق أنّ المفتاح يخصّ نفس الفاتورة والفرع وبنفس بصمة المرتجع
  // (لا يصحّ أن يُرجع مفتاحٌ مُستعمَلٌ لفاتورة مغايرة نجاحاً صامتاً بـreturnedTotal=0).
  if (input.clientRequestId) {
    const existingRefId = await checkIdempotency(
      tx,
      "sale.return",
      input.clientRequestId,
      requestFingerprint,
    );
    if (existingRefId != null) {
      if (Number(existingRefId) !== Number(input.invoiceId)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر تسجيل المرتجع",
            // تعارض idempotency: الرقمان يقولان للموظّف أيّ فاتورةٍ أمامه وأيّها سجّلها المفتاح.
            why: `مفتاح هذا الطلب مستعمَلٌ سلفاً لمرتجعٍ على الفاتورة ${Number(existingRefId)}، وأنت تُرجِع من الفاتورة ${Number(input.invoiceId)} — الصفحة على الأرجح مفتوحةٌ منذ مرتجعٍ سابق`,
            doThis:
              "أغلق الصفحة وافتح المرتجع من الفاتورة التي أمامك من جديد، ثمّ أعِد إدخال الأصناف",
          }),
        });
      }
      const replayInvRows = await tx
        .select()
        .from(invoices)
        .where(eq(invoices.id, input.invoiceId))
        .limit(1);
      const replayInv = replayInvRows[0];
      if (!replayInv) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر إعادة عرض نتيجة المرتجع",
            why: `الفاتورة رقم ${Number(input.invoiceId)} لم تعد موجودة رغم أنّ مفتاح الطلب مسجَّلٌ عليها — حُذفت أو أنّ الرابط يشير إلى قاعدة بيانات أخرى`,
            doThis:
              "ابحث عن الفاتورة برقمها في قائمة المبيعات؛ وإن لم تظهر فأبلِغ مسؤول النظام بالرقم قبل تكرار المحاولة",
          }),
        });
      }
      // بصمة الكمية الإجمالية للأسطر المطلوبة — إن جاء المفتاح نفسه بأسطر مختلفة فالعملية مختلفة.
      const replayItems = await tx
        .select()
        .from(invoiceItems)
        .where(eq(invoiceItems.invoiceId, input.invoiceId));
      const itemByIdReplay = new Map(replayItems.map((i) => [Number(i.id), i]));
      let expectedGrossNet = new Decimal(0);
      for (const l of input.lines) {
        const it = itemByIdReplay.get(l.invoiceItemId);
        if (!it) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر تسجيل المرتجع",
              // تعارض idempotency: نفس المفتاح بأسطرَ مختلفة = عمليةٌ أخرى، لا إعادةَ إرسالٍ للأولى.
              why: `مفتاح هذا الطلب سُجِّل سلفاً بأصنافٍ أخرى: البند ${Number(l.invoiceItemId)} ليس ضمن أصناف الفاتورة ${Number(input.invoiceId)}`,
              doThis:
                "أغلق الصفحة وافتح مرتجعاً جديداً من الفاتورة، ثمّ اختر الأصناف المطلوبة فيه",
            }),
          });
        }
        if (!Number.isInteger(l.baseQuantity) || l.baseQuantity <= 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر تسجيل المرتجع",
              why: `كمية الإرجاع للبند ${Number(l.invoiceItemId)} وصلت «${l.baseQuantity}» — والكمية عددٌ صحيحٌ أكبر من صفر بالوحدة الأساس`,
              doThis:
                "صحّح الكمية في سطر البند إلى عددٍ صحيحٍ موجب، أو احذف السطر إن لم يكن هناك ما يُرجَع منه",
            }),
          });
        }
        const portion = new Decimal(l.baseQuantity).dividedBy(it.baseQuantity);
        expectedGrossNet = expectedGrossNet.plus(
          money(it.total).times(portion),
        );
      }
      const subtotalR = money(replayInv.subtotal);
      const discountAmountR = money(replayInv.discountAmount);
      const taxAmountR = money(replayInv.taxAmount);
      const discountRatioR = subtotalR.gt(0)
        ? discountAmountR.dividedBy(subtotalR)
        : new Decimal(0);
      const taxableR = subtotalR.minus(discountAmountR);
      const taxRateR = taxableR.gt(0)
        ? taxAmountR.dividedBy(taxableR)
        : new Decimal(0);
      const expectedNetRevenue = round2(
        expectedGrossNet.times(new Decimal(1).minus(discountRatioR)),
      );
      const expectedTotal = round2(
        expectedNetRevenue.plus(round2(expectedNetRevenue.times(taxRateR))),
      );
      const fullyReturnedReplayFallback =
        replayInv.status === "RETURNED" ||
        replayItems.every(
          (r) => (r.returnedBaseQuantity ?? 0) >= r.baseQuantity,
        );
      /**
       * مبلغ التسوية قد يكون صفراً لفاتورة COD مرتجعة بقيمة موجبة، لذلك لا يصلح بديلاً
       * عن قيمة المستند. الصفوف القديمة بلا المفتاح المرافق تُعاد من أسطر الطلب نفسها.
       */
      const replayAmountRefId = await checkIdempotency(
        tx,
        RETURN_AMOUNT_IDEMPOTENCY_OPERATION,
        input.clientRequestId,
        requestFingerprint,
      );
      const replayResult = replayAmountRefId == null
        ? null
        : returnResultFromRefId(replayAmountRefId);
      const replayOperationTotal = replayResult?.amount ?? expectedTotal;
      const fullyReturnedReplay = replayResult?.fullyReturned ?? fullyReturnedReplayFallback;
      // يجب أن يكون التراكمي على الفاتورة شاملاً قيمة هذا المرتجع (وإلا فبصمة الكيان مختلفة).
      const cumulativeReturned = money(replayInv.returnedTotal ?? "0");
      if (!hasExtraChargeLines && cumulativeReturned.lt(replayOperationTotal)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر تسجيل المرتجع",
            // تعارض idempotency رقميّ: الرقمان يُظهران أنّ المفتاح لا يخصّ هذه القيمة.
            why: `مفتاح هذا الطلب سُجِّل سلفاً بقيمةٍ أخرى: المُرجَع فعلياً على الفاتورة ${cumulativeReturned.toFixed(2)} د.ع بينما هذا الطلب قيمته ${replayOperationTotal.toFixed(2)} د.ع`,
            doThis:
              "افتح الفاتورة وراجع مرتجعاتها المسجَّلة؛ ثمّ سجّل الفرق في مرتجعٍ جديد من الصفحة بدل إعادة إرسال هذا الطلب",
          }),
        });
      }
      // رافدا الردّ الفوريّ (نقد/بطاقة) لا يُنشئان سنداً معلَّقاً ⇒ لا مرجعَ معلَّقاً يُبحَث عنه.
      // العقد العام يملك رافد رد واحداً (فهرسه صفر)؛ العكس الكامل والصفوف القديمة بلا فهرس.
      const pendingReferences =
        refund && !isSurfacedRefundMethod(refund.method)
          ? [
              `SALE-RETURN-PENDING-${input.invoiceId}-0-${requestFingerprint?.slice(0, 12)}`,
              `SALE-RETURN-PENDING-${input.invoiceId}-${requestFingerprint?.slice(0, 12)}`,
            ]
          : [];
      const replayRefund = pendingReferences.length
        ? (
            await tx
              .select({
                amount: receipts.amount,
                status: receipts.status,
                approvalStatus: receipts.approvalStatus,
                voucherNumber: receipts.voucherNumber,
              })
              .from(receipts)
              .where(
                and(
                  eq(receipts.invoiceId, input.invoiceId),
                  inArray(receipts.referenceNumber, pendingReferences),
                  eq(receipts.direction, "OUT"),
                ),
              )
              .orderBy(sql`${receipts.id} DESC`)
              .limit(1)
          )[0]
        : undefined;
      const replayConsignments = await tx
        .select({ id: deliveryConsignments.id })
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.invoiceId, input.invoiceId));
      for (const consignment of replayConsignments)
        await repairDeliveryCustodyFromRecordedEventsTx(
          tx,
          Number(consignment.id),
        );
      return {
        invoiceId: input.invoiceId,
        returnedTotal: replayOperationTotal.toFixed(2),
        fullyReturned: fullyReturnedReplay,
        pendingRefundAmount:
          replayRefund?.status === "PENDING" &&
          replayRefund.approvalStatus === "PENDING_APPROVAL"
            ? money(replayRefund.amount).toFixed(2)
            : "0.00",
        pendingRefundVoucherNumber: replayRefund?.voucherNumber ?? null,
        idempotentReplay: true as const,
      };
    }
  }

  // CASH refund must lock its drawer before the invoice and any consignment supplier.
  // Voucher approval uses source→party; doing invoice/consignor→source here creates the inverse.
  const invPreview = (
    await tx
      .select({ branchId: invoices.branchId })
      .from(invoices)
      .where(eq(invoices.id, input.invoiceId))
      .limit(1)
  )[0];
  if (!invPreview) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر فتح المرتجع",
        why: `لا فاتورة بالرقم ${Number(input.invoiceId)} في النظام — الرابط قديم أو الرقم المُدخَل ليس رقم الفاتورة`,
        doThis:
          "ابحث عن الفاتورة برقمها المطبوع على الإيصال من قائمة المبيعات، وافتح المرتجع من صفحتها",
      }),
    });
  }
  if (
    actor.role !== "admin" &&
    Number(invPreview.branchId) !== Number(actor.branchId)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تسجيل المرتجع",
        // «الفاتورة لا تخصّ فرعك» وحدَها كانت تقف هنا: صحيحةٌ والزبون واقفٌ ولا بديل.
        why: `الفاتورة صادرة من الفرع ${Number(invPreview.branchId)} وأنت على الفرع ${Number(actor.branchId)} — والمرتجع يُخرِج نقداً من صندوق الفرع الذي باع`,
        doThis:
          "أحِل الزبون إلى الفرع الذي أصدر الفاتورة، أو اطلب من المدير تنفيذ المرتجع فصلاحيتُه تعبر الفروع",
      }),
    });
  }
  let deliveryPreview =
    (
      await tx
        .select({
          id: deliveryConsignments.id,
          partyId: deliveryConsignments.partyId,
          branchId: deliveryConsignments.branchId,
          invoiceId: deliveryConsignments.invoiceId,
          consignmentNumber: deliveryConsignments.consignmentNumber,
          codAmount: deliveryConsignments.codAmount,
          collectedAmount: deliveryConsignments.collectedAmount,
          counterSettledAmount: deliveryConsignments.counterSettledAmount,
          status: deliveryConsignments.status,
          parcelStatus: deliveryConsignments.parcelStatus,
          moneyStatus: deliveryConsignments.moneyStatus,
          remittanceId: deliveryConsignments.remittanceId,
          custodyRecognizedAt: deliveryConsignments.custodyRecognizedAt,
          deliveryFee: deliveryConsignments.deliveryFee,
          feeCollection: deliveryConsignments.feeCollection,
          feeSettledAt: deliveryConsignments.feeSettledAt,
        })
        .from(deliveryConsignments)
        .where(
          and(
            eq(deliveryConsignments.invoiceId, input.invoiceId),
            ne(deliveryConsignments.status, "CANCELLED"),
          ),
        )
        .limit(1)
    )[0] ?? null;

  /**
   * ⭐ **مصدرُ النقد الخارج: درجٌ مفتوح، وإلّا الخزينةُ للإداريّ** (تدقيق ١/٩/٢٦).
   *
   * كان المسار يقفل `DRAWER` **ثابتاً** ويشترط ورديةً مفتوحة، فخارج ساعات الوردية يُحجَب
   * المرتجعُ كلّياً — وهو أكثر أنواعه شيوعاً في مكتبة تجزئة (زبونٌ عابر نقديّ يعود مساءً).
   * فيدفع الموظّف من جيبه ويسجّل غداً، وهو المسار الذي يُنتج النقد اليتيم والعجز في Z-report.
   *
   * نظيرُه `cancelSaleInTx` كان محقّاً: `shiftIdForCashTx` يعطي الدرجَ إن وُجد، وإلّا
   * `TREASURY` للمدير/الأدمن، محروساً بـ`assertTreasuryOutException`. ومفتاحُ المرتجع
   * `SALE_RETURN_COMPENSATION` كان **معرَّفاً في السياسة وبلا مستدعٍ واحد** — مخرجٌ مبنيٌّ
   * وغير موصول. هذا يوصله.
   *
   * **حدودُ التوسيع مقصودة وضيّقة:**
   *  · اختيارٌ صريح للدرج (`refund.shiftId`) ⇒ السلوك القديم حرفياً (يفشل إن أُقفل) — الموظّف
   *    قصد درجاً بعينه فلا نُبدّله من تحته.
   *  · وردياتٌ مفتوحة موجودة ⇒ السلوك القديم حرفياً (واحدة تُختار، وتعدّدُها يطلب تحديداً).
   *  · **صفرُ ورديات + فاعلٌ إداريّ** ⇒ الخزينة. وحدها الحالةُ التي كانت تفشل تغيّرت.
   *  · كاشيرٌ بلا وردية ⇒ يبقى مرفوضاً (حمايةُ النقد اليتيم الحقيقيّ).
   *
   * و`cashBucket = TREASURY` **لا يدخل `computeExpectedCash`** لأيّ وردية ⇒ تسويةُ الدرج تبقى
   * دقيقة، والصرفُ يظهر في تقرير الخزينة الإداريّة بقيدِ `TREASURY_CASH` لا `CASH`.
   */
  let prelockedRefundSource: {
    shiftId: number | null;
    cashBucket: "DRAWER" | "TREASURY";
  } | null = null;
  if (cashRefund) {
    const branchForRefund = Number(invPreview.branchId);
    const isNonManagerCashier =
      actor.role !== "admin" && actor.role !== "manager";
    if (cashRefund.cashBucket === "TREASURY") {
      if (isNonManagerCashier) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر صرف الاسترداد النقدي من خزينة الفرع",
            why: "الصرف المباشر من الخزينة الإدارية محصور بالمدير أو الأدمن",
            doThis: "اختر درج ورديتك المفتوحة أو أرسل طلب المرتجع لاعتماد المدير",
          }),
        });
      }
      assertTreasuryOutException("SALE_RETURN_COMPENSATION");
      prelockedRefundSource = {
        shiftId: null,
        cashBucket: "TREASURY",
      };
    } else {
      let explicitShiftId = cashRefund.shiftId ?? null;
      if (explicitShiftId == null && isNonManagerCashier) {
        const callerOpenShifts = await tx
          .select({ id: shifts.id })
          .from(shifts)
          .where(
            and(
              eq(shifts.branchId, branchForRefund),
              eq(shifts.userId, actor.userId),
              eq(shifts.status, "OPEN"),
            ),
          );
        if (callerOpenShifts.length === 1) {
          explicitShiftId = Number(callerOpenShifts[0].id);
        } else if (callerOpenShifts.length > 1) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعدّد أدراج الكاشير المفتوحة",
              why: `لديك أكثر من وردية مفتوحة في هذا الفرع (${callerOpenShifts.length}) — حدّد درج الوردية المستهدف للاسترداد صراحةً`,
              doThis:
                "اختر الوردية التي سيخرج منها النقد فعلياً قبل تأكيد المرتجع",
            }),
          });
        }
      }
      const openShiftCount =
        explicitShiftId != null
          ? 1
          : (
              await tx
                .select({ id: shifts.id })
                .from(shifts)
                .where(
                  and(
                    eq(shifts.branchId, branchForRefund),
                    eq(shifts.status, "OPEN"),
                  ),
                )
            ).length;
      if (explicitShiftId != null || openShiftCount > 0) {
        const resolved = await resolveBranchCashShiftTx(
          tx,
          branchForRefund,
          explicitShiftId,
        );
        if (isNonManagerCashier && resolved.userId !== actor.userId) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذّر صرف الاسترداد النقدي من درج وردية أخرى",
              why: "كاشير الصرف مقيّد بدرج ورديته المفتوحة ولا يمكنه صرف النقد من درج كاشير آخر",
              doThis:
                "اختر درج ورديتك المفتوحة الخاصة بك لصرف الاسترداد النقدي",
            }),
          });
        }
        prelockedRefundSource = {
          shiftId: resolved.shiftId,
          cashBucket: "DRAWER",
        };
      } else {
        const routed = await shiftIdForCashTx(
          tx,
          {
            userId: actor.userId,
            branchId: branchForRefund,
            role: isNonManagerCashier ? "cashier" : actor.role,
          },
          branchForRefund,
          "استرداد مرتجع البيع نقداً",
        );
        prelockedRefundSource = routed;
      }
    }
    await lockCashSourceForUpdate(tx, {
      branchId: branchForRefund,
      cashBucket: prelockedRefundSource.cashBucket,
      shiftId: prelockedRefundSource.shiftId,
    });
  }
  let prelockedFeeRefundSource: {
    shiftId: number | null;
    cashBucket: "DRAWER" | "TREASURY";
  } | null = prelockedRefundSource;
  let feeRefundPrelockError: TRPCError | null = null;
  if (
    !input.internalCorrectionReversal &&
    (deliveryPreview == null ||
      deliveryPreview.status === "RETURNED" ||
      deliveryPreview.feeSettledAt == null)
  ) {
    const branchForFee = Number(invPreview.branchId);
    const woRowsForFee = await tx
      .select({ id: workOrders.id })
      .from(workOrders)
      .where(eq(workOrders.invoiceId, input.invoiceId))
      .orderBy(asc(workOrders.id));
    const woIdsForFee = woRowsForFee.map((w) => Number(w.id));
    const feeRefs = [
      `DLV-FEE-INV-${input.invoiceId}`,
      ...woIdsForFee.map((id) => `DLV-FEE-WO-${id}`),
    ];
    const preFeeRows = await tx
      .select({
        direction: receipts.direction,
        amount: receipts.amount,
        paymentMethod: receipts.paymentMethod,
      })
      .from(receipts)
      .where(
        and(
          woIdsForFee.length === 0
            ? eq(receipts.invoiceId, input.invoiceId)
            : or(
                eq(receipts.invoiceId, input.invoiceId),
                inArray(receipts.workOrderId, woIdsForFee),
              ),
          or(
            inArray(receipts.referenceNumber, feeRefs),
            sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD')`,
          ),
          inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      );
    let preFeeCashIn = money(0);
    let preFeeCashOut = money(0);
    for (const r of preFeeRows) {
      if (r.paymentMethod !== "CASH") continue;
      if (r.direction === "IN") preFeeCashIn = preFeeCashIn.plus(money(r.amount));
      else preFeeCashOut = preFeeCashOut.plus(money(r.amount));
    }
    const preFeeCashNet = round2(Decimal.max(0, preFeeCashIn.minus(preFeeCashOut)));
    if (preFeeCashNet.gt(0) && prelockedFeeRefundSource == null) {
      const isNonManagerCashier =
        actor.role !== "admin" && actor.role !== "manager";
      try {
        let feeShiftId: number | null =
          cashRefund?.shiftId ??
          (input.refund?.method === "CASH" ? (input.refund.shiftId ?? null) : null);
        if (feeShiftId == null && isNonManagerCashier) {
          const callerShifts = await tx
            .select({ id: shifts.id })
            .from(shifts)
            .where(
              and(
                eq(shifts.branchId, branchForFee),
                eq(shifts.userId, actor.userId),
                eq(shifts.status, "OPEN"),
              ),
            );
          if (callerShifts.length === 1) {
            feeShiftId = Number(callerShifts[0].id);
          } else if (callerShifts.length > 1) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تعدّد أدراج الكاشير المفتوحة",
                why: `لديك أكثر من وردية مفتوحة في هذا الفرع (${callerShifts.length}) — حدّد درج الوردية المستهدف لرد أمانة أجرة التوصيل`,
                doThis: "اختر الوردية المفتوحة التي سيخرج منها النقد قبل تأكيد المرتجع الكامل",
              }),
            });
          }
        }
        const feeRoute =
          feeShiftId != null
            ? {
                ...(await resolveBranchCashShiftTx(tx, branchForFee, feeShiftId)),
                cashBucket: "DRAWER" as const,
              }
            : await shiftIdForCashTx(
                tx,
                {
                  userId: actor.userId,
                  branchId: branchForFee,
                  role: isNonManagerCashier ? "cashier" : actor.role,
                },
                branchForFee,
                "رد أمانة أجرة التوصيل عند المرتجع الكامل",
              );
        prelockedFeeRefundSource = {
          shiftId: feeRoute.shiftId,
          cashBucket: feeRoute.cashBucket ?? "DRAWER",
        };
        await lockCashSourceForUpdate(tx, {
          branchId: branchForFee,
          cashBucket: prelockedFeeRefundSource.cashBucket,
          shiftId: prelockedFeeRefundSource.shiftId,
        });
      } catch (err) {
        if (err instanceof TRPCError) {
          feeRefundPrelockError = err;
        } else {
          throw err;
        }
      }
    }
  }
  // مسارات التوصيل تتشارك ترتيباً واحداً بعد المصدر: party→consignment→invoice.
  // بدونه يمسك التوريد الإرسالية ثم ينتظر الفاتورة بينما المرتجع يمسك الفاتورة ثم ينتظرها.
  if (deliveryPreview) {
    // prettier-ignore
    const party = (await tx.select({ id: deliveryParties.id })
      .from(deliveryParties)
      .where(eq(deliveryParties.id, Number(deliveryPreview.partyId)))
      .for("update")
      .limit(1))[0];
    if (!party) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تسجيل المرتجع",
          why: `الفاتورة مرتبطة بإرسالية توصيلٍ جهتُها (رقم ${Number(deliveryPreview.partyId)}) لم تعد موجودة في سجلّ جهات التوصيل`,
          doThis:
            "افتح صفحة جهات التوصيل وأعِد إنشاء الجهة أو أعِد ربط الإرسالية بجهةٍ قائمة، ثمّ أعِد المرتجع — لا تُترك بضاعةٌ راجعة بلا جهةٍ منسوبةٍ إليها",
        }),
      });
    }
    const lockedDelivery = (
      await tx
        .select({
          id: deliveryConsignments.id,
          partyId: deliveryConsignments.partyId,
          branchId: deliveryConsignments.branchId,
          invoiceId: deliveryConsignments.invoiceId,
          consignmentNumber: deliveryConsignments.consignmentNumber,
          codAmount: deliveryConsignments.codAmount,
          collectedAmount: deliveryConsignments.collectedAmount,
          counterSettledAmount: deliveryConsignments.counterSettledAmount,
          status: deliveryConsignments.status,
          parcelStatus: deliveryConsignments.parcelStatus,
          moneyStatus: deliveryConsignments.moneyStatus,
          remittanceId: deliveryConsignments.remittanceId,
          custodyRecognizedAt: deliveryConsignments.custodyRecognizedAt,
          deliveryFee: deliveryConsignments.deliveryFee,
          feeCollection: deliveryConsignments.feeCollection,
          feeSettledAt: deliveryConsignments.feeSettledAt,
        })
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, Number(deliveryPreview.id)))
        .for("update")
        .limit(1)
    )[0];
    if (
      !lockedDelivery ||
      Number(lockedDelivery.partyId) !== Number(deliveryPreview.partyId) ||
      Number(lockedDelivery.branchId) !== Number(deliveryPreview.branchId) ||
      Number(lockedDelivery.invoiceId) !== Number(input.invoiceId)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تسجيل المرتجع",
          why: "إرسالية التوصيل المرتبطة بالفاتورة تغيّرت في اللحظة نفسها (جهةٌ أو فرعٌ أو فاتورةٌ أخرى) — موظّفٌ آخر يعمل على الطرد الآن",
          doThis:
            "انتظر ثوانيَ ثمّ اضغط «إرجاع» مرّةً أخرى؛ وإن تكرّر الرفض فراجع صفحة التوصيل لتعرف من يعمل على الإرسالية",
        }),
      });
    }
    deliveryPreview = lockedDelivery;
  } else {
    // locking gap/current read يمنع إسناد إرسالية جديدة بين المعاينة وقفل الفاتورة.
    await tx
      .select({ id: deliveryConsignments.id })
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.invoiceId, input.invoiceId))
      .for("update");
  }

  const liveDeliveryCustody =
    deliveryPreview == null
      ? money(0)
      : (
          await remainingUnremittedDeliveryCustody(
            tx,
            Number(deliveryPreview.id),
          )
        ).total;
  const hasPriorDeliveryCustodyReturn =
    deliveryPreview == null
      ? false
      : Boolean(
          (
            await tx
              .select({ id: deliveryLedgerEntries.id })
              .from(deliveryLedgerEntries)
              .where(
                and(
                  eq(
                    deliveryLedgerEntries.consignmentId,
                    Number(deliveryPreview.id),
                  ),
                  inArray(deliveryLedgerEntries.entryType, [
                    "COD_RETURNED",
                    "SHORTFALL_SETTLED",
                  ]),
                ),
              )
              .limit(1)
          )[0],
        );
  const isUnremittedDelivery =
    !input.internalCorrectionReversal &&
    deliveryPreview != null &&
    (["DELIVERED", "PARTIAL"].includes(deliveryPreview.status) ||
      ["DELIVERED", "PARTIAL"].includes(deliveryPreview.parcelStatus)) &&
    (liveDeliveryCustody.gt(0) || hasPriorDeliveryCustodyReturn);

  const invRows = await tx
    .select()
    .from(invoices)
    .where(eq(invoices.id, input.invoiceId))
    .for("update")
    .limit(1);
  const inv = invRows[0];
  if (options.componentRights && !options.validateComponentRightsTx)
    throw new Error("Component rights requires locked validation");
  if (options.validateComponentRightsTx)
    await options.validateComponentRightsTx();
  if (inv && !options.validateComponentRightsTx)
    await assertNoActiveAftercareForInvoiceTx(tx, inv.id);
  if (!inv) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر تسجيل المرتجع",
        why: `الفاتورة ${Number(input.invoiceId)} اختفت بين فتح الشاشة وتنفيذ المرتجع — أُلغيت أو حُذفت في هذه اللحظة`,
        doThis:
          "حدّث قائمة المبيعات وابحث عن الفاتورة برقمها؛ فإن لم تظهر فلا مرتجعَ عليها وأبلِغ المدير بما استلمه الزبون",
      }),
    });
  }
  if (
    inv.sourceType === "WORKORDER" &&
    !options.componentRights &&
    !input.internalCorrectionReversal
  ) {
    const linkedWorkOrder = (
      await tx
        .select({
          id: workOrders.id,
          materialsCost: workOrders.materialsCost,
          laborCost: workOrders.laborCost,
          workStartedAt: workOrders.workStartedAt,
        })
        .from(workOrders)
        .where(eq(workOrders.invoiceId, inv.id))
        .for("share")
        .limit(1)
    )[0];
    const postedCost = money(
      (
        await tx
          .select({
            cost: sql<string>`COALESCE(SUM(${accountingEntries.cost}),0)`,
          })
          .from(accountingEntries)
          .where(
            and(
              eq(accountingEntries.invoiceId, inv.id),
              eq(accountingEntries.entryType, "SALE"),
            ),
          )
      )[0]?.cost ?? "0",
    );
    const materialEvidence = linkedWorkOrder
      ? (
          await tx
            .select({ id: workOrderMaterials.id })
            .from(workOrderMaterials)
            .where(
              and(
                eq(workOrderMaterials.workOrderId, linkedWorkOrder.id),
                sql`${workOrderMaterials.baseQuantity} > 0`,
                sql`${workOrderMaterials.unitCost} > 0`,
              ),
            )
            .for("share")
            .limit(1)
        )[0]
      : null;
    const movementEvidence = linkedWorkOrder
      ? (
          await tx
            .select({ id: inventoryMovements.id })
            .from(inventoryMovements)
            .where(
              and(
                eq(inventoryMovements.referenceType, "WORK_ORDER"),
                eq(inventoryMovements.referenceId, linkedWorkOrder.id),
                eq(inventoryMovements.movementType, "OUT"),
              ),
            )
            .for("share")
            .limit(1)
        )[0]
      : null;
    const executionCost = linkedWorkOrder
      ? round2(
          money(linkedWorkOrder.materialsCost)
            .plus(money(linkedWorkOrder.laborCost))
            .plus(postedCost),
        )
      : null;
    if (
      executionCost == null ||
      executionCost.gt(0) ||
      linkedWorkOrder?.workStartedAt != null ||
      materialEvidence != null ||
      movementEvidence != null
    )
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تنفيذ مرتجع بيع مباشر لأمر الشغل",
          why: executionCost == null
            ? "تعذر إثبات أمر الشغل الأصلي ومصير تكلفته"
            : "أمر الشغل بدأ تنفيذه أو يحمل تكلفة أو خامات أو حركة صرف فعلية؛ مسار مرتجع البيع العام لا يعيد تصنيف تكلفته إلى إعادة عمل أو هدر/خسارة",
          doThis:
            "استعمل عكس التسليم المعتمد أو النقص والمعالجة، وحدد إعادة الإرسال أو إعادة العمل أو الهدر/التلف ثم سوّ حق العميل؛ لا يُعاد ناتج أمر الشغل المخصص إلى مخزون الرف",
        }),
      });
  }
  if (Number(inv.branchId) !== Number(invPreview.branchId)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر تسجيل المرتجع",
        why: `فرع الفاتورة تغيّر أثناء تنفيذ المرتجع: كان ${Number(invPreview.branchId)} وصار ${Number(inv.branchId)} — نُقلت الفاتورة بين الفروع في اللحظة نفسها`,
        doThis:
          "اضغط «إرجاع» مرّةً أخرى ليُعاد الحساب على الفرع الجديد؛ ولا تُكرّر المحاولة أكثر من مرّتين قبل مراجعة المدير",
      }),
    });
  }
  await assertLockedInvoiceControlSnapshotTx(
    tx,
    inv,
    input.controlExpectedSnapshot,
  );
  // تصحيح الفاتورة الداخلي (correctSale) يعيد كتابة حقيقة المستند الأصلي فيُمنع في شهر مقفل،
  // أما المرتجع التجاري الفعلي للعميل فهو واقعة مالية جديدة تُقيّد بتاريخ اليوم في الفترة المفتوحة الحالية.
  if (input.internalCorrectionReversal) {
    await assertPeriodOpen(tx, inv.invoiceDate);
  } else {
    await assertPeriodOpen(tx, new Date());
  }
  // المُستبدَلة كانت محجوبةً **بالمصادفة** لا بالتصميم: التصحيح يعكس كل الأسطر فيصير المتبقّي
  // صفراً، فيسقط الطلب برسالة «كمية الإرجاع تتجاوز المتبقّي للبند ####» — رحلةٌ تنتهي بخطأ
  // تقنيّ غامض بدل توجيهٍ صريح. ولو أُضيف بندٌ بعد التصحيح لتغيّر الحساب وسقط الدفاع.
  const lockedExtraCharges =
    hasExtraChargeLines || inv.status === "RETURNED"
      ? await lockInvoiceExtraChargesForReversalTx(tx, input.invoiceId)
      : null;
  let selectedExtraValue = money(0);
  if (hasExtraChargeLines && lockedExtraCharges) {
    const lineById = new Map(
      lockedExtraCharges.summary.lines.map((l) => [l.chargeId, l]),
    );
    const seenChargeIds = new Set<number>();
    for (const sel of input.extraChargeLines!) {
      if (seenChargeIds.has(Number(sel.chargeId))) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تسجيل المرتجع",
            why: `الأجر الإضافي رقم #${sel.chargeId} مكرّر أكثر من مرّة في طلب المرتجع`,
            doThis: "احذف التكرار ثم أعد المحاولة",
          }),
        });
      }
      seenChargeIds.add(Number(sel.chargeId));
      const line = lineById.get(Number(sel.chargeId));
      if (!line || money(line.remainingAmount).lte(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "بند الأجر الإضافي غير قابل للإرجاع",
            why: `الأجر الإضافي رقم #${sel.chargeId} غير مرتبط بهذه الفاتورة أو سبق إرجاعه بالكامل`,
            doThis: "حدّث بيانات الفاتورة وأعد المحاولة",
          }),
        });
      }
      const maxRem = round2(money(line.remainingAmount));
      const amt = sel.amount != null ? round2(money(sel.amount)) : maxRem;
      if (amt.lte(0) || amt.gt(maxRem)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "مبلغ إرجاع الأجر الإضافي غير صالح",
            why: `المبلغ المطلوب (${amt.toFixed(2)} د.ع) للبند «${line.description}» يتجاوز المتبقي (${maxRem.toFixed(2)} د.ع)`,
            doThis: `أدخل مبلغاً لا يتجاوز ${maxRem.toFixed(2)} د.ع`,
          }),
        });
      }
      selectedExtraValue = round2(selectedExtraValue.plus(amt));
    }
  }
  const allowExtraOnlyOnReturnedInvoice =
    inv.status === "RETURNED" &&
    hasExtraChargeLines &&
    input.lines.length === 0 &&
    Boolean(lockedExtraCharges?.summary.hasRemaining);
  if (isDeadInvoice(inv) && !allowExtraOnlyOnReturnedInvoice) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        inv.status === "SUPERSEDED"
          ? appErrorMessage({
              what: `تعذّر الإرجاع من الفاتورة ${inv.invoiceNumber}`,
              why: "الفاتورة مستبدَلة بفاتورة مصحّحة، وبنودها مُعادةٌ كلّها فيها — فلا متبقّي عليها يُرجَع",
              doThis:
                "افتح الفاتورة المصحّحة (تجدها في سجلّ الفاتورة الأصلية تحت «استُبدلت بـ») وسجّل المرتجع منها",
            })
          : appErrorMessage({
              what: `تعذّر الإرجاع من الفاتورة ${inv.invoiceNumber}`,
              why:
                inv.status === "CANCELLED"
                  ? "الفاتورة ملغاة: البيع عُكس بالكامل سلفاً — إيراداً وبضاعةً وذمّة — فلا شيء عليها يُرجَع"
                  : "الفاتورة مرتجعة بالكامل: كلّ بنودها أُعيدت في مرتجعٍ سابق فلم يبقَ متبقٍّ",
              doThis:
                inv.status === "CANCELLED"
                  ? "راجع سجلّ الفاتورة لتعرف ما استُرِدّ للزبون فعلاً؛ وإن كان بيده بضاعة فسجّل له فاتورةً جديدة ثمّ أرجِع منها"
                  : "راجع مرتجعات الفاتورة في سجلّها للتأكّد ممّا استُرِدّ؛ وإن كان بيد الزبون صنفٌ زائد فأبلِغ المدير",
            }),
    });
  }
  // G8 (١٩/٦/٢٦): فحص ملكية الفرع — managerProcedure يسمح بالمدير والأدمن، لكن مدير فرع لا
  // يجوز له إصدار مرتجع على فاتورة فرع آخر (يخرج نقد من صندوقه لفاتورة لا تخصّه).
  if (
    actor.role !== "admin" &&
    Number(inv.branchId) !== Number(actor.branchId)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: `تعذّر الإرجاع من الفاتورة ${inv.invoiceNumber}`,
        why: `الفاتورة تخصّ الفرع ${Number(inv.branchId)} وأنت على الفرع ${Number(actor.branchId)} — ونقدُ المرتجع يخرج من صندوق الفرع البائع لا من صندوقك`,
        doThis:
          "أحِل الزبون إلى الفرع الذي أصدر الفاتورة، أو اطلب من المدير تنفيذ المرتجع فصلاحيتُه تعبر الفروع",
      }),
    });
  }
  await assertNoActiveInstallmentPlanAfterInvoiceLockTx(tx, {
    invoiceId: input.invoiceId,
    operationLabel: "إرجاع الفاتورة كلياً أو جزئياً",
  });
  // The zero-money delegation exception is proved again after the core source
  // locks. A collection that arrived after the initial decision must not turn
  // an unpaid cancellation into an unreviewed customer credit.
  if (options.requireUnpaidSource) {
    const caps = await loadRefundCaps(tx, input.invoiceId, {
      lock: true,
      includeExtraCharges: hasExtraChargeLines,
    });
    if (Decimal.max(money(inv.paidAmount), caps.pool, caps.unremittedDeliveryCustody).gt(0)) {
      throw new OperationalApprovalRequiredError({
        result: "APPROVAL_REQUIRED",
        reason: "تغيّر المقبوض على الفاتورة؛ أعد تحديد تسوية المرتجع بعد تحديثها",
        approvalOperation: "salesControl.requestReturn",
      });
    }
  }
  const isWalkInReturn =
    inv.customerId == null && !input.internalCorrectionReversal;
  if (isWalkInReturn) {
    let resolution = input.resolution;
    if (!resolution) {
      if (isUnremittedDelivery) {
        resolution = {
          kind: "IMMEDIATE_REFUND",
          method: "CASH",
          amount: "0.00",
          shiftId: null,
          reason: "مرتجع شحنة توصيل ملغاة/معادة",
          disposition: "RESTOCK",
        };
        input.resolution = resolution;
      } else {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تسجيل مرتجع زبونٍ عابر",
            why: "الفاتورة بلا عميلٍ مسجَّل، ولم يصل معها قرارُ التسوية (resolution) الذي يحدّد مبلغ الردّ المستحق فعلاً مع سبب المرتجع ومصير البضاعة",
            doThis:
              "أكمل السبب ومصير البضاعة؛ إن لم تُقبض دفعة يكون مبلغ الرد صفراً، وإن قُبض عربون فلا يُرد إلا الجزء الذي أصبح زائداً بعد المرتجع",
          }),
        });
      }
    }
    if (input.refund != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل مرتجع زبونٍ عابر",
          why: "الردّ وصل مرّتين في الطلب نفسه: في حقل الاسترداد العام وفي تسوية الزبون العابر معاً — وقبولُهما يفتح باب صرفٍ مزدوج من الدرج",
          doThis:
            "أدخِل الردّ النقديّ الكامل في تسوية الزبون العابر وحدها، واترك حقل الاسترداد العام فارغاً",
        }),
      });
    }
    if (
      resolution.kind !== "IMMEDIATE_REFUND" ||
      !isSurfacedRefundMethod(resolution.method)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تسجيل مرتجع زبونٍ عابر",
          why: `طريقة الردّ المطلوبة «${resolution.method}» غير متاحة — رافدا الردّ الفوريّ المعتمدان هما النقد أو البطاقة للمبلغ المستحق فعلاً فقط`,
          doThis:
            "اختر النقد أو البطاقة؛ وعند البطاقة نفّذ الرد على الجهاز وأدخل مرجع العملية",
        }),
      });
    }
    /**
     * الدرجُ صار **اختيارياً** للزبون العابر (تدقيق ١/٩/٢٦): اشتراطُه حرفياً كان يحجب
     * مرتجعَ العابر النقديّ خارج ساعات الوردية حجباً كاملاً — وهو أكثر أنواع المرتجعات
     * شيوعاً في مكتبة تجزئة. حين لا يُحدَّد، يقرّر `shiftIdForCashTx` بالدور: درجٌ مفتوح
     * إن وُجد، وإلّا الخزينةُ للإداريّ، ورفضٌ للكاشير (النقد اليتيم يبقى ممنوعاً).
     * وحين يُحدَّد يبقى الشرطُ الصارم: رقمٌ صحيحٌ موجبٌ لوردية مفتوحة فعلاً.
     */
    if (
      resolution.shiftId != null &&
      (!Number.isInteger(resolution.shiftId) || Number(resolution.shiftId) <= 0)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تسجيل مرتجع زبونٍ عابر",
          why: `رقم الوردية المحدَّد لصرف الردّ «${String(resolution.shiftId)}» ليس عدداً صحيحاً موجباً`,
          doThis:
            "اترك حقل الوردية فارغاً ليختار النظام الدرج المفتوح تلقائياً، أو اختر الوردية من القائمة بدل كتابة رقمها يدوياً",
        }),
      });
    }
    if ((resolution.reason?.trim().length ?? 0) < 3) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل مرتجع زبونٍ عابر",
          why: `سبب المرتجع إلزاميّ ولا يقلّ عن 3 أحرف — الوارد ${resolution.reason?.trim().length ?? 0} حرفاً؛ وهو المستند الوحيد على سبب خروج النقد من الدرج`,
          doThis:
            "اكتب السبب كما قاله الزبون: «مقاس غير مناسب» أو «صنف مختلف عن المطلوب» أو «عيب في المنتج»",
        }),
      });
    }
    if (resolution.reason.trim().length > 500) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل مرتجع زبونٍ عابر",
          why: `سبب المرتجع أطول من الحدّ المسموح: ${resolution.reason.trim().length} حرفاً والحدّ 500`,
          doThis:
            "اختصر السبب في سطرٍ واحد يذكر الصنف والعلّة، وضع التفصيل الطويل في ملاحظات الفاتورة",
        }),
      });
    }
    if (
      resolution.disposition !== "RESTOCK" &&
      resolution.disposition !== "DAMAGED"
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل مرتجع زبونٍ عابر",
          why: `مصير البضاعة المُرسَل «${String(resolution.disposition)}» ليس أحد الخيارين المقبولين: تعود للرفّ أو تالفة`,
          doThis:
            "اختر «تعود للرف» إن كانت البضاعة سليمةً تُباع مرّةً أخرى، أو «تالفة» إن لم تعد صالحة — الخيار يقرّر هل تُعاد للمخزون أم تُسجَّل خسارة",
        }),
      });
    }
    if (
      input.restock != null &&
      input.restock !== (resolution.disposition === "RESTOCK")
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل مرتجع زبونٍ عابر",
          why: `مصير البضاعة وصل بقيمتين متعارضتين: «${input.restock ? "تعود للرف" : "لا تعود للرف"}» في حقل إعادة التخزين، و«${resolution.disposition === "RESTOCK" ? "تعود للرف" : "تالفة"}» في تسوية الزبون العابر`,
          doThis:
            "احذف حقل إعادة التخزين من الطلب واترك القرار في تسوية الزبون العابر وحدها — هي المصدر المعتمَد لمصير بضاعته",
        }),
      });
    }
    if (
      inv.sourceType === "WORKORDER" &&
      resolution.disposition === "RESTOCK"
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل مرتجع طلب الخدمة",
          why: "مُنتَج أمر الشغل مصنوعٌ لهذا الزبون بعينه ولا رصيد له على الرفّ — موادُه استُهلكت عند بدء التنفيذ، فإعادته للمخزون تُنشئ رصيداً وهمياً لصنفٍ مخصَّص",
          doThis:
            "اختر «تالف/لا يعود للمخزون» في مصير البضاعة ثمّ أعِد التسجيل — الردّ الماليّ للزبون يتمّ كاملاً على أيّ حال",
        }),
      });
    }
  } else if (input.resolution && !input.internalCorrectionReversal) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تسجيل المرتجع",
        why: "تسوية الزبون العابر مخصَّصة للفواتير بلا عميل، وهذه الفاتورة مرتبطة بعميلٍ مسجَّل له ذمّةٌ تستوعب المبلغ",
        doThis:
          "استعمل حقل الاسترداد المعتاد لتردّ نقداً أو بطاقة، أو اتركه فارغاً ليُخصَم المبلغ من ذمّة العميل",
      }),
    });
  }

  /**
   * فاتورة أمر الشغل تبيع متغيّراً أساس لم يُضَف للمخزون فعلاً (المواد استُهلكت عند البدء
   * على `workOrderMaterials`)، فإعادة التخزين تخلق مخزوناً وهمياً لمنتج مُخصَّص.
   * افرض `restock=false` لها.
   *
   * ⚠️ **عطبٌ كامنٌ موثَّقٌ عمداً (تدقيق ١/٩/٢٦ — ولا تُصلحه بتقييمٍ سطريّ وحده):**
   * الإجبارُ على مستوى **الفاتورة** لا السطر، فأوّلُ بندٍ مخزنيّ يُضاف إلى فاتورة أمر شغل
   * سيُبتلَع: يُسجَّل مُرجَعاً مالياً ولا يعود للرفّ ولا تُعكَس تكلفتُه.
   *
   * وهو **غير قابلٍ للوقوع اليوم**: مواضعُ `insert(invoiceItems)` لمسار WORKORDER
   * (`workOrder/deliver.ts` و`delivery/dispatch.ts`) تُدرج **بنداً واحداً** هو
   * `wo.baseVariantId` الذي لم يُخصَم من المخزون أصلاً.
   *
   * ⛔ **ولا يكفي جعلُ القرار سطرياً**: جُرّب في هذه الشريحة فكشف قيدَين لا يُتجاوزان بلا
   * قرارٍ محاسبيّ صريح (أمسكهما Codex على PR #932):
   *  ① **لا profile يقبل الحالة**: `RETURN_SALE_FLEX` (المُختار لكلّ فواتير WORKORDER أدناه)
   *    يقبل `SALES_FLEX/DELIVERY_REVENUE/TAX_PAYABLE` مديناً و`AR` دائناً — بلا
   *    `INVENTORY`/`COGS`. و`RETURN_SALE_FLEX_WORKORDER` يقبل `COGS` دائناً لكنّ مدينَه
   *    `WORK_IN_PROGRESS` لا `INVENTORY` (المادّة تعود لقيد التشغيل لا للبضاعة الجاهزة).
   *    ⇒ إعادةُ سطرٍ مخزنيّ على فاتورة أمر شغل تُصدر `INVENTORY/COGS` فيرفضها التحقّق حين
   *    يكون الدفتر المزدوج ACTIVE. الإصلاحُ الصحيح يبدأ من **profile** يمثّل الحالة، لا من
   *    توسيع profile قائمٍ بأدوار مخزون.
   *  ② **إعادةُ استحقاق الأمانة** (`if (!restock)` أدناه) invoice-wide كذلك؛ فسطرُ أمانةٍ
   *    لم يَعُد بينما `restock=true` كان يفقد إعادةَ استحقاقه ⇒ نقصٌ دائمٌ في ذمّة المودِع.
   * ⇒ أيّ إصلاحٍ لاحق يلزمه الثلاثة معاً: profile + إعادة استحقاقٍ لكلّ مودِعٍ على حدة +
   *   تقييمٌ سطريّ. وليس مستعجَلاً ما دامت الحالة غير قابلةٍ للوقوع.
   */
  const requestedRestock = input.resolution
    ? input.resolution.disposition === "RESTOCK"
    : input.restock !== false;
  const restock = inv.sourceType === "WORKORDER" ? false : requestedRestock;
  if (!input.lines.length && !hasExtraChargeLines) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تسجيل المرتجع",
        why: "لم يُحدَّد أيّ صنفٍ للإرجاع — الطلب وصل بقائمة أصنافٍ فارغة",
        doThis:
          "حدّد الأصناف التي يعيدها الزبون وكمّية كلٍّ منها في جدول الفاتورة، ثمّ اضغط «إرجاع»",
      }),
    });
  }

  // RETURN-DEDUP (تدقيق ٢/٧): منع تكرار invoiceItemId في أسطر المرتجع. كان الفحص يقارن كل سطر
  // بـremaining من لقطةٍ ثابتة، فسطران بنفس البند [{6},{6}] يمرّان كلاهما ⇒ إعادة تخزين مضاعفة
  // (applyMovement مرّتين) وقيمة مرتجع تتجاوز الفاتورة (returnedTotal > total) وذمّة/نقد مسرَّبان.
  const seenItemIds = new Set<number>();
  for (const l of input.lines) {
    if (seenItemIds.has(l.invoiceItemId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل المرتجع",
          why: `البند ${Number(l.invoiceItemId)} مذكورٌ أكثر من مرّة في أسطر المرتجع — وتمريرُه مرّتين يُعيد كمّيته للمخزون مرّتين ويصرف قيمتها مرّتين`,
          doThis: "احذف السطر المكرّر واجمع الكمّيتين في سطرٍ واحد لهذا البند",
        }),
      });
    }
    seenItemIds.add(l.invoiceItemId);
  }

  const items = await tx
    .select()
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, input.invoiceId))
    .for("update");
  const savedPhysical = items.length ? await tx.select({ id: invoiceItemBundleComponents.componentVariantId }).from(invoiceItemBundleComponents).where(inArray(invoiceItemBundleComponents.invoiceItemId, items.map(i => Number(i.id)))) : [];
  const savedMaterials = input.internalCorrectionReversal && items.length ? await tx.select({ id: invoiceItemServiceMaterials.materialVariantId }).from(invoiceItemServiceMaterials).where(inArray(invoiceItemServiceMaterials.invoiceItemId, items.map(i => Number(i.id)))) : [];
  const economicScope = await lockEconomicInventoryScope(tx, items.map(i => Number(i.variantId)).concat(savedPhysical.map(p => p.id), savedMaterials.map(p => p.id)));
  const itemById = new Map(items.map((i) => [Number(i.id), i]));
  const rights = await tx
    .select()
    .from(componentRightsAdjustments)
    .where(eq(componentRightsAdjustments.invoiceId, input.invoiceId))
    .for("share");
  if (input.internalCorrectionReversal && rights.length) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر إعادة إصدار بكج سُوّيت بعض مكوّناته",
        why: "إعادة إصدار الكمية الأصلية تعيد بيع المكوّن المسترد مرة ثانية",
        doThis:
          "أكمل مرتجع الأجزاء المتبقية ثم أنشئ فاتورة جديدة للبضاعة الفعلية فقط",
      }),
    });
  }

  // البطاقات الرقمية ش١٢: **حظر المرتجع العام** على أي بندٍ رقميّ. الكرت صدر من جهاز المزوّد
  // وقد يكون استُهلك؛ إعادته ليست إعادةَ بضاعة إلى الرفّ بل عكسٌ ماليّ يحتاج تأكيد المزوّد
  // (أو تحميل الخسارة على المكتبة). المسار الوحيد: digitalCards.reversal بقرارٍ إداريّ.
  const digitalRows = await tx
    .select({ invoiceItemId: digitalSaleDetails.invoiceItemId })
    .from(digitalSaleDetails)
    .where(eq(digitalSaleDetails.invoiceId, input.invoiceId));
  if (digitalRows.length) {
    const digitalItemIds = new Set(
      digitalRows.map((r) => Number(r.invoiceItemId)),
    );
    const blocked = input.lines.filter((l) =>
      digitalItemIds.has(l.invoiceItemId),
    );
    if (blocked.length) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل المرتجع",
          why: `الفاتورة تحوي ${blocked.length} بنداً من الكروت الرقمية، والكرت يصدر من جهاز المزوّد وقد يكون استُهلك — فإعادته عكسٌ ماليّ يحتاج تأكيد المزوّد لا إعادةَ بضاعةٍ إلى الرفّ`,
          doThis:
            "أزِل بنود الكروت من هذا المرتجع وأرجِع بقيّة الأصناف؛ ثمّ افتح شاشة «عكس بيع الكروت» ليقرّرها المدير مع المزوّد",
        }),
      });
    }
  }

  const work = input.lines.map((l) => {
    const item = itemById.get(l.invoiceItemId);
    if (!item) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل المرتجع",
          why: `البند ${Number(l.invoiceItemId)} ليس من بنود الفاتورة ${inv.invoiceNumber} — الصفحة على الأرجح مفتوحةٌ على فاتورةٍ أخرى أو حُذف البند بعد فتحها`,
          doThis:
            "حدّث صفحة الفاتورة واختر الأصناف من جدولها من جديد، ثمّ أعِد تسجيل المرتجع",
        }),
      });
    }
    if (!Number.isInteger(l.baseQuantity) || l.baseQuantity <= 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل المرتجع",
          why: `كمية الإرجاع للبند ${Number(l.invoiceItemId)} وصلت «${l.baseQuantity}» — والكمية عددٌ صحيحٌ أكبر من صفر بالوحدة الأساس (لا كسور ولا صفر)`,
          doThis:
            "صحّح الكمية إلى عددٍ صحيحٍ موجب، أو احذف السطر إن لم يُرجِع الزبون شيئاً من هذا الصنف",
        }),
      });
    }
    const remaining = item.baseQuantity - (item.returnedBaseQuantity ?? 0);
    if (l.baseQuantity > remaining) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        // ⭐ الزبون واقف: الرقمُ الذي يحتاجه الموظّف هو **المتبقّي**، وكان عليه أن يفتح
        //   الفاتورة ومرتجعاتها ليحسبه بنفسه. الفرق واتّجاهه هنا في نصّ الرسالة.
        message: appErrorMessage({
          what: "تعذّر تسجيل المرتجع",
          why: `المطلوب إرجاعه من البند ${Number(l.invoiceItemId)} هو ${l.baseQuantity} والمتبقّي القابل للإرجاع ${remaining} فقط (المُباع ${item.baseQuantity} · المُرجَع سابقاً ${item.returnedBaseQuantity ?? 0}) — زيادة ${l.baseQuantity - remaining}`,
          doThis: `أنقص الكمية إلى ${remaining} أو أقلّ؛ وإن كان بيد الزبون أكثر من ذلك فراجع مرتجعات الفاتورة في سجلّها قبل استلام الزيادة`,
        }),
      });
    }
    return { line: l, item };
  });
  work.sort((a, b) => Number(a.item.variantId) - Number(b.item.variantId));
  const allocatedRounding = digitalRows.length ? await allocatedReturnRounding(tx,inv,input.lines,actor) : money(0);

  /**
   * سقفُ الاسترداد والزبونُ العابر — **الحسابُ موحَّدٌ مع الشاشة حرفياً** في `returns/refundCaps.ts`
   * (مصدر حقيقةٍ واحد). يُستدعى من المسارين (الكامل عبر المحرّك · الجزئيّ اليدويّ) بنصوصٍ واحدة.
   * ⭐ قرار المالك (١٧/٨/٢٦): الاسترداد **النقديّ** متاحٌ من الوعاء كلّه مهما كان رافد القبض،
   * وغيرُ النقد يبقى محدوداً برافده **وبالوعاء معاً** فلا استرداد مزدوج.
   */
  let maxRecoupableDeliveryFee = money(0);
  if (input.deductDeliveryFee === true && !input.internalCorrectionReversal) {
    const [priorFeeDeduct] = await tx
      .select({ id: accountingEntries.id })
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.invoiceId, Number(inv.id)),
          sql`${accountingEntries.dedupeKey} LIKE ${`FULFILLMENT_CHARGE_ACCRUAL:RETURN_FEE_DEDUCT%:INV:${inv.id}`}`,
        ),
      )
      .for("share")
      .limit(1);
    const candidateWaivedFee = round2(
      money(inv.deliveryWaivedAmount ?? "0").gt(0)
        ? money(inv.deliveryWaivedAmount ?? "0")
        : money(deliveryPreview?.deliveryFee ?? inv.deliveryFee ?? "0"),
    );
    const isEligibleFreeShipping =
      deliveryPreview != null &&
      priorFeeDeduct == null &&
      candidateWaivedFee.gt(0) &&
      (Boolean(inv.deliveryFree) ||
        money(inv.deliveryWaivedAmount ?? "0").gt(0) ||
        deliveryPreview.feeCollection === "SHOP") &&
      deliveryPreview.status !== "CANCELLED" &&
      deliveryPreview.parcelStatus !== "CANCELLED" &&
      (["DELIVERED", "PARTIAL"].includes(deliveryPreview.status) ||
        ["DELIVERED", "PARTIAL"].includes(deliveryPreview.parcelStatus));
    if (isEligibleFreeShipping) {
      maxRecoupableDeliveryFee = candidateWaivedFee;
    }
  }

  async function postRecoupedDeliveryFeeTx(
    totalFeeDeduction: Decimal,
    paidConsumedPortion: Decimal,
  ): Promise<void> {
    if (!totalFeeDeduction.gt(0)) return;
    const paidPortion = round2(
      Decimal.min(totalFeeDeduction, Decimal.max(0, paidConsumedPortion)),
    );
    const unpaidPortion = round2(
      Decimal.max(0, totalFeeDeduction.minus(paidPortion)),
    );
    const postLeg = async (legAmount: Decimal, dedupeKey: string) => {
      if (!legAmount.gt(0)) return;
      const sourceComponents = {
        roleDebits: { AR: legAmount },
        roleCredits: { OTHER_REVENUE: legAmount },
      };
      await postEntry(tx, {
        entryType: "ADJUST",
        dedupeKey,
        branchId: Number(inv.branchId),
        invoiceId: Number(inv.id),
        customerId: inv.customerId == null ? null : Number(inv.customerId),
        amount: legAmount,
        revenue: legAmount,
        profit: legAmount,
        notes: `استقطاع أجرة توصيل مجاني عند مرتجع الفاتورة ${inv.invoiceNumber}`,
        createdBy: actor.userId,
        postingIntent: createPostingIntent(
          "FULFILLMENT_CHARGE_ACCRUAL",
          "ADJUST",
          [
            debitLine("AR", legAmount),
            creditLine("OTHER_REVENUE", legAmount),
          ],
          sourceComponents,
        ),
        postingSourceComponents: sourceComponents,
      });
    };
    await postLeg(
      paidPortion,
      `FULFILLMENT_CHARGE_ACCRUAL:RETURN_FEE_DEDUCT_PAID:INV:${inv.id}`,
    );
    await postLeg(
      unpaidPortion,
      `FULFILLMENT_CHARGE_ACCRUAL:RETURN_FEE_DEDUCT:INV:${inv.id}`,
    );
  }

  async function validateRefundAgainstCaps(
    returnedTotalForRefund: Decimal,
  ): Promise<{
    refundCap: Decimal;
    refundRequest: Decimal;
    effectiveFeeDeduction: Decimal;
  }> {
    const requestedRefund = refundLegs.reduce(
      (sum, leg) => sum.plus(leg.amount),
      money(0),
    );
    if (requestedRefund.lt(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل المرتجع",
          why: `مبلغ الاسترداد المُدخَل ${requestedRefund.toFixed(2)} د.ع سالب — والاسترداد مالٌ يخرج للزبون فلا يكون بالسالب`,
          doThis:
            "أدخِل المبلغ موجباً كما ستسلّمه للزبون، أو اتركه صفراً إن لم يُردّ له شيء نقداً في هذه العملية",
        }),
      });
    }
    const refundMethod =
      refund?.method ?? options.splitRefundLegs?.[0]?.method;
    const effectiveFeeDeduction = round2(
      Decimal.min(
        maxRecoupableDeliveryFee,
        Decimal.max(0, returnedTotalForRefund),
      ),
    );
    const combinedReturnDocValue = round2(
      returnedTotalForRefund.plus(selectedExtraValue),
    );
    const netCombinedReturnDocValue = Decimal.max(
      0,
      round2(combinedReturnDocValue.minus(effectiveFeeDeduction)),
    );
    let refundCap = new Decimal(0);
    let refundableStorePool = money(0);
    if (refundMethod) {
      // `lock: true` إلزاميّ هنا: current read بعد قفل المصدر — لا نعتمد لقطةً قد يستهلكها
      // استردادٌ متزامنٌ على الفاتورة نفسها بين القراءة والكتابة.
      const caps = await loadRefundCaps(tx, input.invoiceId, {
        lock: true,
        includeExtraCharges: hasExtraChargeLines,
      });
      refundableStorePool = caps.pool;
      refundCap = effectiveRefundCap(
        caps,
        refundMethod,
        netCombinedReturnDocValue,
      );
      if (options.componentRefunds || options.splitRefundLegs)
        refundCap = Decimal.min(caps.pool, netCombinedReturnDocValue);
      if (options.splitRefundLegs && options.splitRefundLegs.length > 0) {
        const legsSum = round2(
          options.splitRefundLegs.reduce(
            (s, leg) => s.plus(money(leg.amount)),
            money(0),
          ),
        );
        if (!legsSum.eq(requestedRefund) || options.splitRefundLegs.some((leg) => money(leg.amount).lte(0))) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر تسجيل الاسترداد المقسوم",
              why: `مجموع أرجل الاسترداد (${legsSum.toFixed(2)} د.ع) لا يطابق صافي المبلغ المطلوب ردّه (${requestedRefund.toFixed(2)} د.ع) أو يحوي جزءاً غير موجب`,
              doThis: "تأكد من توزيع صافي المرتجع بدقة بين النقد والبطاقة مع كون كل جزء أكبر من صفر",
            }),
          });
        }
        const splitCardSum = round2(
          options.splitRefundLegs
            .filter((leg) => leg.method === "CARD")
            .reduce((s, leg) => s.plus(money(leg.amount)), money(0)),
        );
        const cardCap = caps.netByMethod.get("CARD") ?? money(0);
        if (splitCardSum.gt(cardCap)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "مبلغ الاسترداد للبطاقة يتجاوز صافي المقبوض بالبطاقة",
              why: `حصة البطاقة المطلوبة (${splitCardSum.toFixed(2)} د.ع) أكبر من صافي المقبوض بالبطاقة على هذه الفاتورة (${cardCap.toFixed(2)} د.ع)`,
              doThis: "خفّض حصة البطاقة لتكون ضمن المقبوض بالبطاقة وأكمل الباقي نقداً",
            }),
          });
        }
        for (const leg of options.splitRefundLegs) {
          if (leg.method === "CARD" && !(leg.reference?.trim())) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "تعذّر تسجيل استرداد المرتجع على البطاقة",
                why: "مرجع عملية البطاقة مطلوب لتوثيق حصة البطاقة في الاسترداد المقسوم",
                doThis: "نفّذ ردّ حصة البطاقة على الجهاز وأدخل رقم العملية المطبوع في حقل المرجع",
              }),
            });
          }
        }
      }
      if (
        !options.componentRefunds &&
        !options.splitRefundLegs &&
        inv.paymentMethod === "MIXED" &&
        refundMethod !== "CASH"
      ) {
        refundCap = Decimal.min(
          refundCap,
          caps.netByMethod.get(refundMethod) ?? money(0),
        );
      }
      if (
        !options.componentRefunds &&
        !options.splitRefundLegs &&
        refundMethod === "CARD" &&
        requestedRefund.gt(0) &&
        !(refund?.reference?.trim())
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تسجيل استرداد المرتجع على البطاقة",
            why: `مرجع العملية من جهاز الدفع لم يصل، وهو الأثر الوحيد الذي يربط ${requestedRefund.toFixed(2)} د.ع خرجت من حسابنا البنكيّ بمستندها`,
            doThis:
              "نفّذ الاسترداد على جهاز الدفع أوّلاً، ثمّ أدخِل رقم العملية أو كود الموافقة المطبوع على قسيمة الجهاز في حقل المرجع",
          }),
        });
      }
    }
    const extraStorePoolForWalkIn =
      hasExtraChargeLines && lockedExtraCharges
        ? money(lockedExtraCharges.summary.storePaidRemaining)
        : money(0);
    const goodsStorePoolForWalkIn = Decimal.max(
      0,
      refundableStorePool.minus(extraStorePoolForWalkIn),
    );
    const goodsWalkInRefund = returnedTotalForRefund.gt(0)
      ? refundDueAfterReturn(
          {
            total: inv.total,
            paidAmount: isUnremittedDelivery
              ? goodsStorePoolForWalkIn.toFixed(2)
              : inv.paidAmount,
            returnedTotal: inv.returnedTotal ?? "0",
          },
          returnedTotalForRefund.toString(),
        )
      : money(0);
    let extraWalkInRefund = money(0);
    if (hasExtraChargeLines && lockedExtraCharges && input.extraChargeLines) {
      const extraLineById = new Map(
        lockedExtraCharges.summary.lines.map((l) => [l.chargeId, l]),
      );
      for (const sel of input.extraChargeLines) {
        const line = extraLineById.get(Number(sel.chargeId));
        if (!line) continue;
        const reqAmt =
          sel.amount != null
            ? round2(money(sel.amount))
            : round2(money(line.remainingAmount));
        // Unpaid accrual + unremitted courier custody absorb first on each charge before store cash/card refund
        const nonStoreOnLine = Decimal.max(
          0,
          money(line.remainingAmount).minus(money(line.storePaidRemaining)),
        );
        extraWalkInRefund = extraWalkInRefund.plus(
          Decimal.max(0, reqAmt.minus(nonStoreOnLine)),
        );
      }
    }
    // ⭐ الزبون العابر: الرد يساوي مجموع ما صار زائداً من المال المقبوض فعلاً في المتجر لكل مكوّن
    // (بضاعة الفاتورة + الأجور الإضافية المختارة)، كي لا يُبتلع أجرٌ مدفوعٌ نقداً في بضاعةٍ غير مدفوعة.
    const requiredWalkInRefund = Decimal.max(
      0,
      round2(
        goodsWalkInRefund
          .plus(extraWalkInRefund)
          .minus(effectiveFeeDeduction),
      ),
    );
    if (
      isWalkInReturn &&
      !requestedRefund.eq(requiredWalkInRefund)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل مرتجع زبونٍ عابر",
          why: `المبلغ الواجب ردّه بعد هذا المرتجع هو ${requiredWalkInRefund.toFixed(2)} د.ع، لا ${requestedRefund.toFixed(2)} د.ع — لا يُردّ إلا ما قُبض فعلاً وصار زائداً على صافي الفاتورة`,
          doThis: requiredWalkInRefund.isZero()
            ? "سجّل مبلغ الرد صفراً: لا درج ولا وردية صرف لأن الزبون لم يدفع ما يستوجب الاسترداد"
            : `أدخِل ${requiredWalkInRefund.toFixed(2)} د.ع بالضبط؛ وهو الجزء المستحق من المقبوض، لا كامل قيمة البضاعة المرتجعة`,
        }),
      });
    }
    if (requestedRefund.gt(refundCap)) {
      const poolNote =
        refundMethod === "CASH"
          ? "الأقل من قيمة المرتجع والمتبقّي من المقبوض على الفاتورة بكل الطرق"
          : "الأقل من قيمة المرتجع والمقبوض بهذه الطريقة والمتبقّي من المقبوض إجمالاً";
      const cappedByReturnValue = refundCap.eq(combinedReturnDocValue);
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل استرداد المرتجع",
          why:
            `المطلوب ردّه بـ${refundMethod ?? "—"} هو ${requestedRefund.toFixed(2)} د.ع، وهو يتجاوز المسموح ${refundCap.toFixed(2)} د.ع بزيادة ${requestedRefund.minus(refundCap).toFixed(2)} د.ع — والمسموح هو ${poolNote}` +
            (cappedByReturnValue
              ? `، والحدّ هنا قيمة المرتجع نفسها ${combinedReturnDocValue.toFixed(2)} د.ع`
              : `، والحدّ هنا ما تبقّى من مقبوض الفاتورة لا قيمة المرتجع ${combinedReturnDocValue.toFixed(2)} د.ع`),
          doThis: refundCap.isZero()
            ? "لم يبقَ على الفاتورة مقبوضٌ يُردّ (لم تُدفع بعد أو استُرِدّ مقبوضها كلّه سابقاً): سجّل المرتجع بمبلغ استردادٍ صفر ليسقط المبلغ من ذمّة العميل بدل خروج نقدٍ من الدرج"
            : `أنقص مبلغ الاسترداد إلى ${refundCap.toFixed(2)} د.ع أو أقلّ؛ وما زاد عنه يُسوّى على ذمّة العميل لا نقداً من الدرج`,
        }),
      });
    }
    if (!options.componentRefunds && hasExtraChargeLines && requestedRefund.gt(0)) {
      const payoutSplit = await splitGoodsAndExtraRefundPayoutTx(
        returnedTotalForRefund,
        requestedRefund,
      );
      if (refundMethod === "CHECK" && payoutSplit.extraPayout.gt(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تسجيل استرداد الأجور الإضافية بشيك مؤجّل",
            why: "استرداد الأجور الإضافية يدعم الصرف الفوري نقداً أو بالبطاقة أو التسوية على رصيد العميل، ولا يدعم إصدار شيك مؤجّل",
            doThis:
              "اختر الاسترداد نقداً أو بالبطاقة، أو اترك مبلغ استرداد الأجور صفراً لتسويته في رصيد العميل",
          }),
        });
      }
    }
    const cashRefundAmount = options.splitRefundLegs
      ? round2(
          options.splitRefundLegs
            .filter((leg) => leg.method === "CASH")
            .reduce((sum, leg) => sum.plus(money(leg.amount)), money(0)),
        )
      : refundMethod === "CASH"
        ? requestedRefund
        : money(0);
    if (
      cashRefundAmount.gt(0) &&
      prelockedRefundSource != null
    ) {
      if (prelockedRefundSource.cashBucket === "TREASURY") {
        assertTreasuryOutException("SALE_RETURN_COMPENSATION");
      }
      await assertCashOutAvailable(tx, {
        branchId: Number(inv.branchId),
        cashBucket: prelockedRefundSource.cashBucket,
        shiftId: prelockedRefundSource.shiftId,
        amount: cashRefundAmount,
        operation: "استرداد مرتجع البيع نقداً",
      });
    }
    return {
      refundCap,
      refundRequest: requestedRefund,
      effectiveFeeDeduction,
    };
  }

  async function splitGoodsAndExtraRefundPayoutTx(
    goodsReturnValue: Decimal,
    totalRefundRequest: Decimal,
  ): Promise<{ goodsPayout: Decimal; extraPayout: Decimal }> {
    if (!hasExtraChargeLines || !lockedExtraCharges || !totalRefundRequest.gt(0)) {
      return { goodsPayout: totalRefundRequest, extraPayout: money(0) };
    }
    const goodsOnlyCaps = await loadRefundCaps(tx, input.invoiceId, { lock: true });
    const goodsFeeDeduction = round2(
      Decimal.min(maxRecoupableDeliveryFee, Decimal.max(0, goodsReturnValue)),
    );
    const goodsMax = Decimal.max(
      0,
      round2(
        Decimal.min(goodsReturnValue, goodsOnlyCaps.pool).minus(
          goodsFeeDeduction,
        ),
      ),
    );
    let selectedExtraPayoutCap = money(0);
    const extraLineById = new Map(
      lockedExtraCharges.summary.lines.map((l) => [l.chargeId, l]),
    );
    for (const sel of input.extraChargeLines ?? []) {
      const line = extraLineById.get(Number(sel.chargeId));
      if (!line) continue;
      const reqAmt =
        sel.amount != null
          ? round2(money(sel.amount))
          : round2(money(line.remainingAmount));
      const nonStoreAbsorbedFirst = isUnremittedDelivery
        ? Decimal.max(
            0,
            money(line.remainingAmount).minus(money(line.storePaidRemaining)),
          )
        : money(line.unpaidRemaining);
      const linePayoutCap = Decimal.min(
        money(line.storePaidRemaining),
        Decimal.max(0, reqAmt.minus(nonStoreAbsorbedFirst)),
      );
      selectedExtraPayoutCap = selectedExtraPayoutCap.plus(linePayoutCap);
    }
    const extraMax = round2(selectedExtraPayoutCap);
    const goodsDue = goodsReturnValue.gt(0)
      ? round2(
          Decimal.min(
            goodsMax,
            Decimal.max(
              0,
              refundDueAfterReturn(
                {
                  total: inv.total,
                  paidAmount: isUnremittedDelivery
                    ? goodsOnlyCaps.pool.toFixed(2)
                    : inv.paidAmount,
                  returnedTotal: inv.returnedTotal ?? "0",
                },
                goodsReturnValue.toString(),
              ).minus(goodsFeeDeduction),
            ),
          ),
        )
      : money(0);
    const extraDue = extraMax;

    let extraPayout = round2(Decimal.min(totalRefundRequest, extraDue));
    let goodsPayout = round2(
      Decimal.min(totalRefundRequest.minus(extraPayout), goodsDue),
    );
    let remainder = round2(
      totalRefundRequest.minus(goodsPayout).minus(extraPayout),
    );
    if (remainder.gt(0)) {
      const addExtra = round2(
        Decimal.min(remainder, Decimal.max(0, extraMax.minus(extraPayout))),
      );
      extraPayout = round2(extraPayout.plus(addExtra));
      remainder = round2(remainder.minus(addExtra));
    }
    if (remainder.gt(0)) {
      const addGoods = round2(
        Decimal.min(remainder, Decimal.max(0, goodsMax.minus(goodsPayout))),
      );
      goodsPayout = round2(goodsPayout.plus(addGoods));
      remainder = round2(remainder.minus(addGoods));
    }
    if (remainder.gt(0)) {
      const actualMaxPayout = round2(goodsMax.plus(extraMax));
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ الاسترداد يتجاوز السقف الفعلي القابل للصرف للبنود المختارة",
          why: `طلبت ردّ ${totalRefundRequest.toFixed(2)} د.ع، بينما أقصى مبلغ مدفوع قابل للصرف عن الأصناف والأجور المختارة هو ${actualMaxPayout.toFixed(2)} د.ع`,
          doThis: actualMaxPayout.isZero()
            ? "سجّل المرتجع بدون صرف نقدي (يُسقط الجزء غير المدفوع تلقائياً)"
            : `عدّل مبلغ الاسترداد ليكون ${actualMaxPayout.toFixed(2)} د.ع أو أقل`,
        }),
      });
    }
    return { goodsPayout, extraPayout };
  }

  async function recordCombinedReturnDocumentAuditTx(
    returnEntryId: number | null,
    combinedDocTotal: Decimal,
    totalPayout: Decimal,
    primaryReceiptId: number | null,
  ) {
    if (
      input.internalCorrectionReversal ||
      !hasExtraChargeLines ||
      !selectedExtraValue.gt(0) ||
      !returnEntryId ||
      returnEntryId <= 0
    ) {
      return;
    }
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(inv.branchId) },
      {
        action: "sale.return_combined_doc",
        entityType: "accountingEntry",
        entityId: String(returnEntryId),
        newValue: {
          returnEntryId,
          totalAmount: combinedDocTotal.toFixed(2),
          payoutAmount: totalPayout.toFixed(2),
          receiptId: primaryReceiptId,
          method: refund?.method ?? null,
        },
      },
    );
  }

  // ═══ مسار إرجاع الأجور الإضافية وحدها (مثلاً على فاتورة أُرجعت أصنافها سابقاً وبقيت أجورها معلّقة) ═══
  if (input.lines.length === 0 && hasExtraChargeLines && lockedExtraCharges) {
    const { refundRequest: extraOnlyRefundReq } = await validateRefundAgainstCaps(
      money(0),
    );
    const extraOnlySplit =
      options.splitRefundLegs &&
      options.splitRefundLegs.length > 0 &&
      extraOnlyRefundReq.gt(0)
        ? allocateSplitRefundLegsAcrossGoodsAndExtra(
            options.splitRefundLegs,
            money(0),
            extraOnlyRefundReq,
          ).extraLegs
        : undefined;
    const extraOnlyMethod =
      refund && extraOnlyRefundReq.gt(0) && refund.method !== "CHECK"
        ? refund.method
        : "NONE";
    const extraReversed = await reverseInvoiceExtraChargesInTx(tx, {
      invoiceId: input.invoiceId,
      invoiceNumber: inv.invoiceNumber,
      locked: lockedExtraCharges,
      selections: input.extraChargeLines,
      refundMethod: extraOnlyMethod,
      cashSource: prelockedRefundSource,
      creditRemainderToCustomerId:
        inv.customerId != null ? Number(inv.customerId) : null,
      reference: refund?.reference ?? null,
      maxPayout: extraOnlyRefundReq,
      ...(extraOnlySplit ? { payoutLegs: extraOnlySplit } : {}),
      allowCourierCustodyRelease: isUnremittedDelivery,
      reason:
        resolutionReason ??
        `إرجاع أجور إضافية للفاتورة ${inv.invoiceNumber}`,
      requestKeyPrefix: `RET-EXTRA:${input.invoiceId}:${requestFingerprint?.slice(0, 20) ?? Date.now()}`,
      actor,
    });
    if (
      extraOnlyRefundReq.gt(0) &&
      !extraReversed.refundedPayoutAmount.eq(extraOnlyRefundReq)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر مطابقة مبلغ الاسترداد مع المقبوض الفعلي للأجور المختارة",
          why: `طلبت ردّ ${extraOnlyRefundReq.toFixed(2)} د.ع بينما المتاح للصرف على الأجور المختارة هو ${extraReversed.refundedPayoutAmount.toFixed(2)} د.ع`,
          doThis: `أعد المحاولة بمبلغ استرداد لا يتجاوز ${extraReversed.refundedPayoutAmount.toFixed(2)} د.ع`,
        }),
      });
    }
    const allExtraCoveredNow = selectedExtraValue.gte(
      money(lockedExtraCharges.summary.remainingTotal),
    );
    const allGoodsAlreadyReturned =
      inv.status === "RETURNED" ||
      items.every((it) => (it.returnedBaseQuantity ?? 0) >= it.baseQuantity);
    const extraOnlyCodRelief = round2(
      extraReversed.cancelledUnpaidAmount.plus(
        extraReversed.releasedCourierAmount,
      ),
    );
    const isFullReturnAfterExtraOnly =
      allGoodsAlreadyReturned && allExtraCoveredNow;
    if (
      isUnremittedDelivery &&
      deliveryPreview &&
      (extraReversed.releasedCourierAmount.gt(0) ||
        extraReversed.cancelledUnpaidAmount.gt(0) ||
        isFullReturnAfterExtraOnly)
    ) {
      const deliveryReversal = await reverseUnremittedDeliveryConsignment(
        tx,
        deliveryPreview,
        input.invoiceId,
        inv.customerId == null ? null : Number(inv.customerId),
        inv.invoiceNumber,
        actor.userId,
        extraReversed.releasedCourierAmount,
        extraReversed.cancelledUnpaidAmount,
        isFullReturnAfterExtraOnly,
        requestFingerprint?.slice(0, 20) ?? `extra-only-${input.invoiceId}`,
        resolutionReason,
      );
      if (inv.customerId != null && deliveryReversal.reversedCustody.gt(0)) {
        await adjustCustomerBalance(
          tx,
          Number(inv.customerId),
          deliveryReversal.reversedCustody,
        );
      }
    } else if (
      !input.internalCorrectionReversal &&
      !isUnremittedDelivery &&
      (extraOnlyCodRelief.gt(0) || isFullReturnAfterExtraOnly)
    ) {
      await reconcileDeliveryOnReturnTx(tx, {
        invoiceId: input.invoiceId,
        returnedTotal: extraOnlyCodRelief,
        isFullReturn: isFullReturnAfterExtraOnly,
        actor,
        clientRequestId: input.clientRequestId,
      });
    }
    if (!input.internalCorrectionReversal && isFullReturnAfterExtraOnly) {
      await refundPreDispatchHeldFeeOnFullReturnTx(
        tx,
        {
          invoiceId: Number(inv.id),
          invoiceNumber: inv.invoiceNumber,
          branchId: Number(inv.branchId),
          reason:
            resolutionReason ||
            `رد أمانة أجرة التوصيل — مرتجع كامل للفاتورة ${inv.invoiceNumber}`,
        },
        actor,
        prelockedFeeRefundSource,
        feeRefundPrelockError,
      );
    }
    if (!input.internalCorrectionReversal) {
      let extraOnlyEntryId: number | null = extraReversed.entryIds[0] ?? null;
      if (extraOnlyEntryId == null) {
        const [latestExtraEntry] = await tx
          .select({ id: accountingEntries.id })
          .from(accountingEntries)
          .where(eq(accountingEntries.invoiceId, input.invoiceId))
          .orderBy(sql`${accountingEntries.id} DESC`)
          .limit(1);
        if (latestExtraEntry) extraOnlyEntryId = Number(latestExtraEntry.id);
      }
      const extraReasonText =
        resolutionReason ??
        `إرجاع أجور إضافية للفاتورة ${inv.invoiceNumber}`;
      const srMatch = /\[(SR-[^\]]+)\]/.exec(extraReasonText);
      const extraLineByIdForAudit = new Map(
        lockedExtraCharges.summary.lines.map((l) => [l.chargeId, l]),
      );
      const performerSnapshot = await userNameSnapshot(tx, actor.userId);
      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: Number(inv.branchId) },
        {
          action: "sale.return_extra_charges",
          entityType: "invoice",
          entityId: String(input.invoiceId),
          newValue: {
            invoiceId: input.invoiceId,
            branchId: Number(inv.branchId),
            customerId: inv.customerId != null ? Number(inv.customerId) : null,
            returnNumber: srMatch?.[1] ?? null,
            totalAmount: selectedExtraValue.toFixed(2),
            payoutAmount:
              extraOnlyMethod === "CASH" || extraOnlyMethod === "CARD"
                ? extraReversed.refundedPayoutAmount.toFixed(2)
                : "0.00",
            debtOffsetAmount: extraOnlyCodRelief.toFixed(2),
            storeCreditAmount: extraReversed.storeCreditedAmount.toFixed(2),
            method:
              extraOnlyMethod === "CASH" || extraOnlyMethod === "CARD"
                ? extraOnlyMethod
                : extraReversed.storeCreditedAmount.gt(0)
                  ? "STORE_CREDIT"
                  : "CREDIT_OFFSET",
            disposition: null,
            receiptId: extraReversed.receiptIds[0] ?? null,
            entryId: extraOnlyEntryId,
            reason: extraReasonText,
            performedByName: performerSnapshot,
            items: (input.extraChargeLines ?? []).map((sel) => {
              const line = extraLineByIdForAudit.get(Number(sel.chargeId));
              const amt =
                sel.amount != null
                  ? round2(money(sel.amount)).toFixed(2)
                  : (line?.remainingAmount ?? "0.00");
              return {
                name: line?.description
                  ? `أجر إضافي: ${line.description}`
                  : `أجر إضافي #${sel.chargeId}`,
                quantity: 1,
                unitPrice: amt,
              };
            }),
          },
        },
      );
    }
    if (input.clientRequestId) {
      await recordIdempotencyKey(
        tx,
        RETURN_AMOUNT_IDEMPOTENCY_OPERATION,
        input.clientRequestId,
        returnResultRefId(
          selectedExtraValue,
          allGoodsAlreadyReturned && allExtraCoveredNow,
        ),
        requestFingerprint,
      );
      await recordIdempotencyKey(
        tx,
        "sale.return",
        input.clientRequestId,
        input.invoiceId,
        requestFingerprint,
      );
    }
    return {
      invoiceId: input.invoiceId,
      returnedTotal: selectedExtraValue.toFixed(2),
      fullyReturned: allGoodsAlreadyReturned && allExtraCoveredNow,
      refundReceiptId: extraReversed.receiptIds[0] ?? null,
      refundReceiptIds: extraReversed.receiptIds,
      pendingRefundAmount: "0.00",
      pendingRefundVoucherNumber: null,
    };
  }


  /**
   * ═══ ق٧ — **المرتجعُ الكامل يمرّ بمحرّك العكس** (م٢) ═══
   *
   * حين تُغطّي الأسطرُ المطلوبة كلَّ المتبقّي على كلّ بند، الأثرُ كلُّه (مخزون · أمانة · قيد · هدايا ·
   * تقريب · ردّ مال · ذمّة · كوبون) يُنفَّذ عبر `reverseInvoiceSaleInTx` — **المصدرُ الواحد** الذي
   * يستدعيه إلغاءُ البيع أيضاً، فلا نسختان تنجرفان (كان قيدُ RETURN هنا يحمل الإجماليَّ المقرَّب
   * فيترك فارقَ تقريب IQD في Σ(amount)؛ المحرّك يعكس قيد SALE الخامّ ويعكس التقريب وحده).
   * الحرّاسُ والقفلُ وسقوفُ الردّ تبقى هنا؛ والمرتجعُ الجزئيّ يبقى على مساره اليدويّ أدناه.
   *
   * ⛔ عكسُ التصحيح الداخليّ (`internalCorrectionReversal`) يبقى على المسار اليدويّ: `correctSale`
   * يُكمل حسابَ الذمّة ونقلَ الإيصالات بيده ولا يقرأ سجلَّ الأثر بعد — توصيلُه شريحةُ التصحيح.
   */
  const fullyReturnedNow =
    !options.componentRights &&
    digitalRows.length === 0 &&
    items.every((item) => {
      const requested =
        work.find((w) => Number(w.item.id) === Number(item.id))?.line
          .baseQuantity ?? 0;
      return (item.returnedBaseQuantity ?? 0) + requested >= item.baseQuantity;
    });
  if (
    fullyReturnedNow &&
    !input.internalCorrectionReversal &&
    !rights.length &&
    (!options.splitRefundLegs || options.splitRefundLegs.length <= 1)
  ) {
    const priorFull = (
      await tx
        .select({
          amt: sql<string>`COALESCE(SUM(${accountingEntries.amount}), 0)`,
        })
        .from(accountingEntries)
        .where(
          and(
            eq(accountingEntries.invoiceId, input.invoiceId),
            eq(accountingEntries.entryType, "RETURN"),
          ),
        )
    )[0];
    // قيمةُ المرتجع للزبون (المستنديّة، بتقريب IQD): الإجماليُّ المقرَّب − ما أُرجع سلفاً.
    const returnedTotalFull = round2(
      money(inv.total).minus(money(priorFull?.amt ?? "0").neg()),
    );
    const {
      refundRequest: fullRefundRequest,
      effectiveFeeDeduction: fullFeeDeduction,
    } = await validateRefundAgainstCaps(returnedTotalFull);
    const goodsPoolBeforeFull = fullFeeDeduction.gt(0)
      ? (await loadRefundCaps(tx, input.invoiceId, { lock: true })).pool
      : money(0);
    const {
      goodsPayout: fullGoodsRefundRequest,
      extraPayout: fullExtraRefundRequest,
    } = await splitGoodsAndExtraRefundPayoutTx(
      returnedTotalFull,
      fullRefundRequest,
    );
    const summary = await reverseInvoiceSaleInTx(
      tx,
      {
        invoiceId: input.invoiceId,
        flavor: "RETURN",
        reason: `مرتجع كامل للفاتورة ${inv.invoiceNumber}${resolutionReason ? ` — ${resolutionReason.slice(0, 120)}` : ""}`,
        reasonNote: resolutionReason,
        restock,
        refund:
          refund && fullGoodsRefundRequest.gt(0)
            ? {
                method: refund.method,
                amount: fullGoodsRefundRequest,
                reference: refund.reference ?? null,
                cashSource: prelockedRefundSource,
                requestFingerprint,
                descriptionNote: input.resolution
                  ? input.resolution.reason.trim()
                  : null,
                ...(fullFeeDeduction.gt(0)
                  ? { retainedFeeAmount: fullFeeDeduction }
                  : {}),
              }
            : {
                method: "NONE",
                ...(fullFeeDeduction.gt(0)
                  ? { retainedFeeAmount: fullFeeDeduction }
                  : {}),
              },
      },
      actor,
    );
    const fullExtraReversed =
      hasExtraChargeLines && lockedExtraCharges
        ? await reverseInvoiceExtraChargesInTx(tx, {
            invoiceId: input.invoiceId,
            invoiceNumber: inv.invoiceNumber,
            locked: lockedExtraCharges,
            selections: input.extraChargeLines,
            refundMethod:
              refund && fullExtraRefundRequest.gt(0) && refund.method !== "CHECK"
                ? refund.method
                : "NONE",
            cashSource: prelockedRefundSource,
            creditRemainderToCustomerId:
              inv.customerId != null ? Number(inv.customerId) : null,
            reference: refund?.reference ?? null,
            maxPayout: fullExtraRefundRequest,
            allowCourierCustodyRelease: isUnremittedDelivery,
            reason:
              resolutionReason ??
              `مرتجع كامل للفاتورة ${inv.invoiceNumber}`,
            requestKeyPrefix: `RET-FULL-EXTRA:${input.invoiceId}:${requestFingerprint?.slice(0, 20) ?? Date.now()}`,
            actor,
          })
        : null;
    const allExtraCoveredOnFull =
      !lockedExtraCharges?.summary.hasRemaining ||
      (hasExtraChargeLines &&
        selectedExtraValue.gte(money(lockedExtraCharges.summary.remainingTotal)));
    const combinedFullReturnedDocTotal = round2(
      returnedTotalFull.plus(selectedExtraValue),
    );
    let fullReversedDeliveryCustody = money(0);
    let goodsReversedDeliveryCustody = money(0);
    if (isUnremittedDelivery && deliveryPreview) {
      const fullAllocation = allocateReturnAgainstInvoice(inv, returnedTotalFull);
      const goodsCustodyToReverse = Decimal.max(
        0,
        fullAllocation.paidRelief
          .minus(fullGoodsRefundRequest)
          .minus(fullFeeDeduction),
      );
      const extraCustodyToReverse =
        fullExtraReversed?.releasedCourierAmount ?? money(0);
      const extraUnpaidToRelease =
        fullExtraReversed?.cancelledUnpaidAmount ?? money(0);
      const deliveryReversal = await reverseUnremittedDeliveryConsignment(
        tx,
        deliveryPreview,
        input.invoiceId,
        inv.customerId == null ? null : Number(inv.customerId),
        inv.invoiceNumber,
        actor.userId,
        round2(goodsCustodyToReverse.plus(extraCustodyToReverse)),
        round2(fullAllocation.unpaidRelief.plus(extraUnpaidToRelease)),
        allExtraCoveredOnFull,
        requestFingerprint?.slice(0, 20) ?? `full-${input.invoiceId}-${deliveryPreview.counterSettledAmount ?? "0"}`,
        resolutionReason,
      );
      fullReversedDeliveryCustody = deliveryReversal.reversedCustody;
      goodsReversedDeliveryCustody = Decimal.min(
        goodsCustodyToReverse,
        fullReversedDeliveryCustody,
      );
      if (inv.customerId != null && deliveryReversal.reversedCustody.gt(0)) {
        await adjustCustomerBalance(
          tx,
          Number(inv.customerId),
          deliveryReversal.reversedCustody,
        );
      }
    }
    await tx
      .update(invoices)
      .set({
        returnedTotal: toDbMoney(
          money(inv.returnedTotal ?? "0").plus(returnedTotalFull),
        ),
        status: "RETURNED",
        ...(isUnremittedDelivery
          ? {
              paidAmount: toDbMoney(
                Decimal.max(
                  0,
                  money(inv.paidAmount)
                    .minus(summary.refundAmount)
                    .minus(goodsReversedDeliveryCustody)
                    .minus(fullFeeDeduction),
                ),
              ),
            }
          : {}),
      })
      .where(eq(invoices.id, input.invoiceId));
    if (fullFeeDeduction.gt(0)) {
      const retainedFromStorePool = Decimal.min(
        fullFeeDeduction,
        Decimal.max(0, goodsPoolBeforeFull.minus(fullGoodsRefundRequest)),
      );
      const paidReducedByFeeFull = isUnremittedDelivery
        ? Decimal.min(
            fullFeeDeduction,
            Decimal.max(
              0,
              money(inv.paidAmount)
                .minus(summary.refundAmount)
                .minus(goodsReversedDeliveryCustody),
            ),
          )
        : retainedFromStorePool;
      await postRecoupedDeliveryFeeTx(fullFeeDeduction, paidReducedByFeeFull);
      if (inv.customerId != null) {
        const arAddition = round2(
          Decimal.max(0, fullFeeDeduction.minus(retainedFromStorePool)),
        );
        if (arAddition.gt(0)) {
          await adjustCustomerBalance(tx, Number(inv.customerId), arAddition);
        }
      }
    }
    if (!input.internalCorrectionReversal) {
      await voidUnusedCouponsIssuedByInvoiceTx(tx, input.invoiceId);
    }
    let fullReturnLinkedOrderIds: number[] = [];
    if (inv.sourceType === "ONLINE") {
      const linkedOrders = await tx
        .select({ id: onlineOrders.id, orderNumber: onlineOrders.orderNumber })
        .from(onlineOrders)
        .where(eq(onlineOrders.invoiceId, input.invoiceId))
        .for("update");
      fullReturnLinkedOrderIds = linkedOrders.map((o) => Number(o.id));
      await tx
        .update(onlineOrders)
        .set({
          status: "CANCELLED",
          cancelReason:
            resolutionReason ||
            (typeof input.operatorReason === "string"
              ? input.operatorReason.trim()
              : null) ||
            "مرتجع فاتورة كامل",
        })
        .where(
          and(
            eq(onlineOrders.invoiceId, input.invoiceId),
            sql`${onlineOrders.status} != 'CANCELLED'`,
          ),
        );
      for (const ord of linkedOrders) {
        await reverseOnlineOrderLoyaltyPoints(tx, {
          onlineOrderId: Number(ord.id),
          remainingNetMerchandiseIqd: "0.00",
          idempotencyKey: `rev:order:${ord.id}:retfull:${input.invoiceId}`,
          reasonLabel: `استرداد نقاط مرتجع كامل للطلب ${ord.orderNumber}`,
        });
      }
    }
    if (!input.internalCorrectionReversal) {
      await releaseRedeemedCouponsForFullReturnTx(tx, {
        invoiceId: input.invoiceId,
        onlineOrderIds: fullReturnLinkedOrderIds,
        reason:
          resolutionReason ||
          (typeof input.operatorReason === "string"
            ? input.operatorReason.trim()
            : null) ||
          "مرتجع فاتورة كامل",
      });
    }
    if (!input.internalCorrectionReversal && !isUnremittedDelivery) {
      const fullExtraCodRelief = round2(
        (fullExtraReversed?.cancelledUnpaidAmount ?? money(0)).plus(
          fullExtraReversed?.releasedCourierAmount ?? money(0),
        ),
      );
      await reconcileDeliveryOnReturnTx(tx, {
        invoiceId: input.invoiceId,
        returnedTotal: round2(returnedTotalFull.plus(fullExtraCodRelief)),
        isFullReturn: allExtraCoveredOnFull,
        actor,
        clientRequestId: input.clientRequestId,
      });
    }
    if (!input.internalCorrectionReversal && allExtraCoveredOnFull) {
      await refundPreDispatchHeldFeeOnFullReturnTx(
        tx,
        {
          invoiceId: Number(inv.id),
          invoiceNumber: inv.invoiceNumber,
          branchId: Number(inv.branchId),
          reason:
            resolutionReason ||
            `رد أمانة أجرة التوصيل — مرتجع كامل للفاتورة ${inv.invoiceNumber}`,
        },
        actor,
        prelockedFeeRefundSource,
        feeRefundPrelockError,
      );
    }
    if (!input.internalCorrectionReversal && hasExtraChargeLines && selectedExtraValue.gt(0)) {
      const [fullGoodsReturnEntry] = await tx
        .select({ id: accountingEntries.id })
        .from(accountingEntries)
        .where(
          and(
            eq(accountingEntries.invoiceId, input.invoiceId),
            eq(accountingEntries.entryType, "RETURN"),
            sql`${accountingEntries.supplierId} IS NULL`,
          ),
        )
        .orderBy(sql`${accountingEntries.id} DESC`)
        .limit(1);
      await recordCombinedReturnDocumentAuditTx(
        fullGoodsReturnEntry ? Number(fullGoodsReturnEntry.id) : null,
        combinedFullReturnedDocTotal,
        round2(
          summary.refundAmount.plus(
            fullExtraReversed?.refundedPayoutAmount ?? money(0),
          ),
        ),
        summary.refundReceiptId ?? fullExtraReversed?.receiptIds[0] ?? null,
      );
    }
    if (input.clientRequestId) {
      await recordIdempotencyKey(
        tx,
        RETURN_AMOUNT_IDEMPOTENCY_OPERATION,
        input.clientRequestId,
        returnResultRefId(combinedFullReturnedDocTotal, allExtraCoveredOnFull),
        requestFingerprint,
      );
      await recordIdempotencyKey(
        tx,
        "sale.return",
        input.clientRequestId,
        input.invoiceId,
        requestFingerprint,
      );
    }
    return {
      invoiceId: input.invoiceId,
      returnedTotal: combinedFullReturnedDocTotal.toFixed(2),
      fullyReturned: allExtraCoveredOnFull,
      refundReceiptId:
        summary.refundReceiptId ?? fullExtraReversed?.receiptIds[0] ?? null,
      pendingRefundAmount: summary.pendingRefundAmount.toFixed(2),
      pendingRefundVoucherNumber: summary.pendingRefundVoucherNumber,
    };
  }

  // Proportional allocation of revenue/tax against the invoice totals.
  const subtotal = money(inv.subtotal);
  const discountAmount = money(inv.discountAmount);
  const taxAmount = money(inv.taxAmount);
  const discountRatio = subtotal.gt(0)
    ? discountAmount.dividedBy(subtotal)
    : new Decimal(0);
  const taxable = subtotal.minus(discountAmount);
  const taxRate = taxable.gt(0) ? taxAmount.dividedBy(taxable) : new Decimal(0);

  let returnedGrossNet = new Decimal(0);
  const absorbedComponentRevenueByItem = new Map<number, Decimal>();
  let returnedCost = new Decimal(0);
  // هدايا الفاتورة (0149): تكلفة البنود المُهداة المُرجَعة تُجمَع **منفصلةً**. تكلفتها لم تدخل قيد
  // SALE أصلاً (دخلت قيد GIFT_OUT)، فعكسُها داخل قيد RETURN يُلغي تكلفةً لم تُسجَّل هناك قطّ ⇒
  // ربحٌ منفوخ من العدم. تُعكَس في قيد GIFT_OUT سالبٍ أدناه — كلٌّ يُعكَس في وعائه.
  let returnedGiftCost = new Decimal(0);

  // bundles (٧/٧/٢٦): إن كان أحد البنود المُرجَعة بكجاً، لا نطبّق applyMovement على البكج نفسه
  // (لا branchStock له) — نُوسّع مكوّناته من الوصفة الحالية ونعيدها للمخزون. تجميع لكل المتغيّرات
  // (بمن فيهم مكوّنات البكج + السلع العادية) قبل التطبيق كي يحافظ على ترتيب القفل الحتميّ.
  // ⚠️ ملاحظة توثيقية: التوسيع يستعمل **الوصفة الحالية** للبكج (قد تختلف عن وصفة يوم البيع إن عُدّلت).
  // gstack B6 (٧/٧/٢٦): نستعمل **لقطة المكوّنات** (`invoiceItemBundleComponents`) المحفوظة لحظة
  // البيع بدل `bundleComponents` الحيّة — تعديل الوصفة بين البيع والإرجاع لا يُلوّث المرتجع.
  // اللقطة موجودة لكل invoiceItem بكج (يفرضه sale/create.ts). للفواتير القديمة (قبل هجرة 0060)
  // اللقطة غائبة ⇒ نرفض المرتجع الآلي برسالة صريحة (لا نسقط بصمت للوصفة الحيّة، دفاع صريح).
  const returnedVariantIds = Array.from(
    new Set(items.map((item) => Number(item.variantId))),
  );
  const kindByVariant = new Map<number, "STOCKED" | "BUNDLE" | "SERVICE">();
  for (const id of returnedVariantIds) {
    const current = await readEconomicVariant(tx, economicScope, id);
    kindByVariant.set(id, current.product.isService ? "SERVICE" : current.product.isBundle ? "BUNDLE" : "STOCKED");
  }
  // خريطة (invoiceItemId ⇒ صفوف المكوّنات المحفوظة) — قراءة واحدة بلا N+1.
  const bundleItemIds = work
    .filter((w) => kindByVariant.get(Number(w.item.variantId)) === "BUNDLE")
    .map((w) => Number(w.item.id));
  const snapshotByItem = new Map<
    number,
    Array<{
      id: number;
      componentVariantId: number;
      componentBaseQuantity: number;
      issueUnitCost: string | null;
    }>
  >();
  const rightsComponentVariants = new Map<number, number>();
  if (bundleItemIds.length) {
    const rows = await tx
      .select({
        id: invoiceItemBundleComponents.id,
        invoiceItemId: invoiceItemBundleComponents.invoiceItemId,
        componentVariantId: invoiceItemBundleComponents.componentVariantId,
        issueUnitCost: invoiceItemBundleComponents.issueUnitCost,
        componentBaseQuantity:
          invoiceItemBundleComponents.componentBaseQuantity,
      })
      .from(invoiceItemBundleComponents)
      .where(inArray(invoiceItemBundleComponents.invoiceItemId, bundleItemIds));
    for (const r of rows) {
      rightsComponentVariants.set(r.id, r.componentVariantId);
      const iid = Number(r.invoiceItemId);
      const list = snapshotByItem.get(iid) ?? [];
      list.push({
        id: r.id,
        componentVariantId: Number(r.componentVariantId),
        componentBaseQuantity: Number(r.componentBaseQuantity),
        issueUnitCost: r.issueUnitCost,
      });
      snapshotByItem.set(iid, list);
    }
  }

  interface StockOp {
    variantId: number;
    baseQuantity: number;
    historicalValue: Decimal;
  }
  const stockOps: StockOp[] = [];
  const restoredServiceItemIds = new Set<number>();

  // تصحيح الفاتورة ليس مرتجع عميل: قبل إعادة الإصدار يجب ردّ مواد وصفة الخدمة التي خرجت
  // فعلاً مع الأصل، ثم سيستهلكها `createSaleInTx` وفق الفاتورة المصحّحة. المصدر الحاكم هو
  // لقطة invoiceItemServiceMaterials البنيوية؛ لا الوصفة الحيّة ولا notes الحر.
  // يبقى مرتجع العميل العادي بلا أي ردّ لمواد خدمة منفّذة.
  if (input.internalCorrectionReversal && restock) {
    const serviceWork = work.filter(
      ({ item }) => kindByVariant.get(Number(item.variantId)) === "SERVICE",
    );
    for (const { item } of serviceWork) {
      if (item.serviceMaterialsSnapshotted !== true) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تصحيح فاتورة خدمة تاريخية آلياً",
            why: `البند ${Number(item.id)} لا يحمل لقطة مواد موثوقة وقت البيع؛ الاعتماد على الوصفة الحالية أو نص الحركة قد يضاعف الاستهلاك`,
            doThis: "راجِع الحركات مع مسؤول المخزون وسجّل التسوية يدوياً قبل إعادة الإصدار",
          }),
        });
      }
    }
    const serviceItemIds = serviceWork.map(({ item }) => Number(item.id));
    const snapshots = serviceItemIds.length
      ? await tx
      .select({
        invoiceItemId: invoiceItemServiceMaterials.invoiceItemId,
        materialVariantId: invoiceItemServiceMaterials.materialVariantId,
        baseQuantity: invoiceItemServiceMaterials.baseQuantity,
        lineCost: invoiceItemServiceMaterials.lineCost,
      })
      .from(invoiceItemServiceMaterials)
      .where(inArray(invoiceItemServiceMaterials.invoiceItemId, serviceItemIds))
      : [];
    const snapshotsByItem = new Map<number, typeof snapshots>();
    for (const snapshot of snapshots) {
      const itemId = Number(snapshot.invoiceItemId);
      const list = snapshotsByItem.get(itemId) ?? [];
      list.push(snapshot);
      snapshotsByItem.set(itemId, list);
    }
    for (const { line, item } of serviceWork) {
      const itemSnapshots = snapshotsByItem.get(Number(item.id)) ?? [];
      const returnedLineCost = allocateLineCost(
        item.lineCost,
        Number(item.baseQuantity),
        Number(item.returnedBaseQuantity ?? 0),
        line.baseQuantity,
      );
      if (returnedLineCost.gt(0) && !itemSnapshots.length) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر إعادة مواد الخدمة قبل التصحيح",
            why: `البند ${Number(item.id)} يحمل كلفة ${returnedLineCost.toFixed(2)} بلا صفوف لقطة مواد`,
            doThis: "أوقف التصحيح وراجِع تكامل لقطة الفاتورة مع مسؤول النظام",
          }),
        });
      }
      for (const snapshot of itemSnapshots) {
        const quantity = money(snapshot.baseQuantity)
          .times(line.baseQuantity)
          .div(Number(item.baseQuantity));
        let restoredQuantity: number;
        try {
          restoredQuantity = quantityNumber(quantity);
        } catch {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر توزيع مادة الخدمة على كمية التصحيح",
              why: `لقطة المادة #${Number(snapshot.materialVariantId)} تنتج كمية ${quantity.toString()} لا تقبل دقة المخزون ذات الأربع منازل`,
              doThis:
                "صحّح كامل السطر دفعة واحدة أو نفّذ تسوية مخزون يدوية موثقة",
            }),
          });
        }
        if (quantity.gt(0)) {
          stockOps.push({
            variantId: Number(snapshot.materialVariantId),
            baseQuantity: restoredQuantity,
            historicalValue: allocateLineCost(
              snapshot.lineCost,
              Number(item.baseQuantity),
              Number(item.returnedBaseQuantity ?? 0),
              line.baseQuantity,
            ),
          });
        }
      }
      restoredServiceItemIds.add(Number(item.id));
    }
  }

  for (const { line, item } of work) {
    if (options.componentRights) {
      const right = options.componentRights;
      if (Number(item.id) !== right.invoiceItemId || work.length !== 1)
        throw new Error("Component rights source mismatch");
      returnedGrossNet = money(right.commercialAmount)
        .div(new Decimal(1).plus(taxRate))
        .div(new Decimal(1).minus(discountRatio));
      returnedCost = money(right.restoredValue);
      if (right.usableBaseQuantity > 0)
        stockOps.push({
          variantId: right.componentVariantId,
          baseQuantity: right.usableBaseQuantity,
          historicalValue: money(right.restoredValue),
        });
      if (right.wholeItem)
        await tx
          .update(invoiceItems)
          .set({
            returnedBaseQuantity:
              (item.returnedBaseQuantity ?? 0) + right.baseQuantity,
            returnedRestockedBaseQuantity:
              (item.returnedRestockedBaseQuantity ?? 0) +
              right.usableBaseQuantity,
          })
          .where(eq(invoiceItems.id, item.id));
      continue;
    }
    const portion = new Decimal(line.baseQuantity).dividedBy(item.baseQuantity);
    const itemRights = rights.filter(
      (right) =>
        right.invoiceItemId === Number(item.id) &&
        right.originalBundleComponentId != null,
    );
    const absorbedCommercial = itemRights.reduce(
      (sum, right) =>
        sum.plus(
          rightsAbsorbedAmount(
            right.commercialAmount,
            item.baseQuantity,
            right.normalReturnedBaseQuantity,
            item.returnedBaseQuantity ?? 0,
            line.baseQuantity,
          ),
        ),
      money(0),
    );
    const netPriceRatio = new Decimal(1).minus(discountRatio);
    const absorbedGross =
      absorbedCommercial.isZero() || netPriceRatio.isZero()
        ? money(0)
        : absorbedCommercial
            .div(new Decimal(1).plus(taxRate))
            .div(netPriceRatio);
    // Keep the prior component credit on its source item's sector, excluding tax.
    absorbedComponentRevenueByItem.set(
      Number(item.id),
      absorbedCommercial.div(new Decimal(1).plus(taxRate)),
    );
    returnedGrossNet = returnedGrossNet.plus(
      Decimal.max(0, money(item.total).times(portion).minus(absorbedGross)),
    );
    // سطر الهدية: `item.total` صفر ⇒ لا إيراد يُعكَس (لا استرداد نقديّ — لم يُدفع شيء)، وتكلفته
    // تذهب لوعاء الهدايا لا لوعاء COGS.
    const originalLineCost = allocateLineCost(
      item.lineCost,
      Number(item.baseQuantity),
      Number(item.returnedBaseQuantity ?? 0),
      line.baseQuantity,
    );
    const rightsCost = itemRights.reduce(
      (sum, right) =>
        sum.plus(
          rightsAbsorbedAmount(
            right.originalIssueValue,
            item.baseQuantity,
            right.normalReturnedBaseQuantity,
            item.returnedBaseQuantity ?? 0,
            line.baseQuantity,
          ),
        ),
      money(0),
    );
    let lineCost = Decimal.max(0, originalLineCost.minus(rightsCost));
    if (
      itemRights.length &&
      restock &&
      kindByVariant.get(Number(item.variantId)) === "BUNDLE"
    ) {
      lineCost = money(0);
      for (const component of snapshotByItem.get(Number(item.id)) ?? []) {
        const quantity = rightsAdjustedComponentQuantity(
          component.componentBaseQuantity,
          item.baseQuantity,
          item.returnedBaseQuantity ?? 0,
          line.baseQuantity,
          itemRights
            .filter((right) => right.originalBundleComponentId === component.id)
            .reduce((sum, right) => sum + right.baseQuantity, 0),
        );
        if (quantity > 0 && component.issueUnitCost == null)
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "بانتظار دليل تكلفة المكونات المتبقية",
              why: "لا تحمل لقطة البيع التاريخية تكلفة صرف كل مكوّن، فلا يمكن تقييم المرتجع المتبقي بسعر اليوم",
              doThis:
                "سوّ المكونات المتبقية من محطة النقص والتعويض بمستند التكلفة التاريخي واعتماد مستقل ثم أكمل المرتجع",
            }),
          });
        if (quantity > 0)
          lineCost = lineCost.plus(
            money(component.issueUnitCost!).times(quantity),
          );
      }
    }
    if (item.isGift) returnedGiftCost = returnedGiftCost.plus(lineCost);
    else returnedCost = returnedCost.plus(lineCost);
    const projection = rights
      .filter((right) => right.invoiceItemId === Number(item.id))
      .sort((a, b) => a.id - b.id)[0];
    if (projection && restock)
      await tx
        .update(componentRightsAdjustments)
        .set({
          subsequentRestoredValue: toDbMoney(
            money(projection.subsequentRestoredValue).plus(lineCost),
          ),
        })
        .where(eq(componentRightsAdjustments.id, projection.id));

    const itemVariantId = Number(item.variantId);
    const kind = kindByVariant.get(itemVariantId) ?? "STOCKED";
    if (restock) {
      if (kind === "BUNDLE") {
        // gstack B6: نقرأ اللقطة المحفوظة على invoiceItem بدل الوصفة الحيّة.
        const def = snapshotByItem.get(Number(item.id)) ?? [];
        if (!def.length) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر إرجاع البكج إلى المخزون",
              why: `البند ${Number(item.id)} بكجٌ بِيع قبل 7/7/2026 ولا لقطة محفوظة لمكوّناته وقتَها — وإعادتُه بوصفة اليوم قد تُعيد للمخزون غير ما خرج منه`,
              doThis:
                "ألغِ هذا السطر من المرتجع، وأرجِع مكوّنات البكج فرادى بأصنافها وكمّياتها كما استلمتها من الزبون",
            }),
          });
        }
        for (const c of def) {
          const settledQuantity = itemRights
            .filter((right) => right.originalBundleComponentId != null)
            .filter((right) => right.originalMovementId != null)
            .filter((right) => {
              // Each component snapshot is unique per item/variant in the original bundle recipe.
              return (
                rightsComponentVariants.get(
                  right.originalBundleComponentId!,
                ) === c.componentVariantId
              );
            })
            .reduce((sum, right) => sum + right.baseQuantity, 0);
          const returnQuantity = rightsAdjustedComponentQuantity(
            c.componentBaseQuantity,
            item.baseQuantity,
            item.returnedBaseQuantity ?? 0,
            line.baseQuantity,
            settledQuantity,
          );
          if (!returnQuantity) continue;
          if (c.issueUnitCost == null) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "تعذّر تقييم مكوّن البكج العائد",
                why: `لقطة البند ${Number(item.id)} لا تحمل تكلفة الصرف التاريخية للمكوّن #${c.componentVariantId}، واستعمال تكلفة اليوم سيغيّر قيمة المخزون`,
                doThis:
                  "أوقف المرتجع وافتح مهمة مراجعة تكلفة للمستند الأصلي؛ بعد توثيق تكلفة الصرف التاريخية أعد تنفيذ المرتجع",
              }),
            });
          }
          stockOps.push({
            variantId: c.componentVariantId,
            baseQuantity: returnQuantity,
            historicalValue: round2(
              money(c.issueUnitCost).times(returnQuantity),
            ),
          });
        }
      } else if (kind === "SERVICE") {
        // ١٨/٨: **الخدمة لا تعود للمخزون** — لا رصيد لها أصلاً (طباعة، تجليد، تصميم). كانت
        // تُكتب لها حركة RETURN ورصيدٌ في `branchStock` من العدم: مخزونٌ وهميّ يتضخّم مع كل
        // مرتجع فاتورة طباعة، ويسمّم WAVG وتقارير المخزون. لا شيء يُضاف لـstockOps.
        // (الإيراد والذمّة والقيد تُعكَس كالمعتاد — العكس ماليٌّ لا مخزنيّ.)
      } else {
        stockOps.push({
          variantId: itemVariantId,
          baseQuantity: line.baseQuantity,
          historicalValue: lineCost,
        });
      }
    }
    await tx
      .update(invoiceItems)
      .set({
        returnedBaseQuantity:
          (item.returnedBaseQuantity ?? 0) + line.baseQuantity,
        // returnedRestockedBaseQuantity يزيد فقط حين عادت البضاعة للرفّ (restock) — يُميّز المُعاد
        // للمخزون عن التالف كي تطرح تقارير COGS التحليلية تكلفة المُعاد فقط (مطابِقةً للدفتر).
        ...(restock && kind !== "SERVICE"
          ? {
              returnedRestockedBaseQuantity:
                (item.returnedRestockedBaseQuantity ?? 0) + line.baseQuantity,
            }
          : {}),
      })
      .where(eq(invoiceItems.id, Number(item.id)));
  }

  // تجميع + تطبيق بترتيب variantId التصاعدي — نفس نمط sale/create.ts (خطوة 10).
  if (restock) {
    const aggregated = new Map<
      number,
      {
        quantity: number;
        historicalValue: Decimal;
      }
    >();
    for (const op of stockOps) {
      const current = aggregated.get(op.variantId) ?? {
        quantity: 0,
        historicalValue: money(0),
      };
      current.quantity = addQuantities(current.quantity, op.baseQuantity);
      current.historicalValue = current.historicalValue.plus(
        op.historicalValue,
      );
      aggregated.set(op.variantId, current);
    }
    const sortedVariantIds = Array.from(aggregated.keys()).sort(
      (a, b) => a - b,
    );
    for (const vid of sortedVariantIds) {
      const operation = aggregated.get(vid)!;
      if (operation.quantity > 0) {
        await applyValuedInboundMovement(tx, {
          variantId: vid,
          branchId: Number(inv.branchId),
          baseQuantity: operation.quantity,
          historicalValue: operation.historicalValue,
          movementType: "RETURN",
          referenceType: "RETURN",
          referenceId: input.invoiceId,
          documentNumber: inv.invoiceNumber,
          createdBy: actor.userId,
        });
      }
      // ق٧: لا تسجيلَ ظلّيّ هنا — المرتجعُ الجزئيّ يبقى يدوياً ويُصالحه مُجسِّد محرّك العكس
      // (server/services/reversal/materialize/invoice.ts) بالفرق عند أوّل عكسٍ كامل أو إلغاء.
    }
  }

  // Completion is known now (returnedBaseQuantity was updated in the loop).
  const refreshed = await financialReturnItems(tx,input.invoiceId);
  const fullyReturned =
    (!options.componentRights || options.componentRights.wholeItem === true) &&
    refreshed.every((r) => (r.returnedBaseQuantity ?? 0) >= r.baseQuantity);

  // Prior RETURN entries (stored negative) → positive cumulative totals.
  const priorRows = await tx
    .select({
      rev: accountingEntries.revenue,
      tax: accountingEntries.taxAmount,
      amt: accountingEntries.amount,
    })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.invoiceId, input.invoiceId),
        eq(accountingEntries.entryType, "RETURN"),
      ),
    ).for("share");
  const priorRevenue = priorRows.reduce((sum, row) => sum.plus(row.rev ?? "0"), money(0)).neg();
  const priorTax = priorRows.reduce((sum, row) => sum.plus(row.tax ?? "0"), money(0)).neg();

  let returnedRevenue: Decimal;
  let returnedTax: Decimal;
  let returnedTotal: Decimal;
  if (fullyReturned) {
    // Last-installment remainder: cumulative returns equal the original exactly.
    // إيراد الفاتورة الأصلي = (المجموع الفرعي − الخصم) + أجرة الشحن — مطابقٌ تماماً لقيد SALE
    // (create.ts: revenue = subtotal − discount + deliveryFee). عكسُ الشحن على الإرجاع الكامل فقط
    // (لا الجزئي: الشحن يُستحقّ حتى لو أُرجِع بعض البنود) ⇒ يبقى Σ(revenue)=Σ(profit)=0 عند الإرجاع
    // الكامل، وصفراً للفواتير بلا شحن (deliveryFee=0) فلا تغيّر سلوكيّ (مراجعة عدائية ١٢/٧).
    const invoiceRevenue = money(inv.subtotal)
      .minus(money(inv.discountAmount))
      .plus(money(inv.deliveryFee ?? "0"));
    returnedRevenue = round2(invoiceRevenue.minus(priorRevenue));
    returnedTax = round2(money(inv.taxAmount).minus(priorTax));
    returnedTotal = round2(money(inv.total).minus(money(inv.returnedTotal ?? "0")));
  } else {
    returnedRevenue = round2(
      returnedGrossNet.times(new Decimal(1).minus(discountRatio)),
    );
    returnedTax = round2(returnedRevenue.times(taxRate));
    returnedTotal = round2(returnedRevenue.plus(returnedTax));
  }
  if (options.componentRights) {
    returnedTotal = money(options.componentRights.commercialAmount);
    if (!(options.componentRights.wholeItem && fullyReturned)) {
      returnedRevenue = round2(returnedTotal.div(new Decimal(1).plus(taxRate)));
      returnedTax = returnedTotal.minus(returnedRevenue);
    }
  }
  const roundingLeft = await remainingInvoiceCashRounding(tx, input.invoiceId, inv.cashRoundingAdjustment);
  const cashRoundOriginal = digitalRows.length ? allocatedRounding : fullyReturned ? roundingLeft : money(0);
  if (!fullyReturned && digitalRows.length) returnedTotal = returnedTotal.plus(cashRoundOriginal);
  returnedCost = round2(returnedCost);
  // عند restock=false (تالف/أمر شغل) البضاعة لا تعود للمخزون ⇒ تكلفتها خسارة فعلية،
  // فلا يصحّ عكس COGS (وإلا تبخّرت التكلفة من الدفتر = ربح مُبالَغ + نقص أصل بلا مصروف
  // مقابل، مناقضةً لسياسة «التلف مصروفٌ بالكلفة»). نعكس التكلفة فقط حين تعود البضاعة للرفّ
  // (restock=true) فيتعادل ازديادُ المخزون مع نقصان COGS. أمّا الإيراد/الضريبة/الذمة فتُعكَس
  // في الحالتين (العميل أُسترِدّ/أُسقطت ذمّته بصرف النظر عن مصير البضاعة المُعادة).
  const reversedCost = restock ? returnedCost : new Decimal(0);
  // هدايا الفاتورة (0149): مرآةُ القاعدة نفسها على وعاء الهدايا — الهديةُ العائدة إلى الرفّ
  // (restock=true) يُعكَس مصروفها، والتالفةُ/غير العائدة تبقى مصروفاً (البضاعة ذهبت فعلاً).
  returnedGiftCost = round2(returnedGiftCost);
  const reversedGiftCost = restock ? returnedGiftCost : new Decimal(0);

  // RETURN ledger entry: negative values + منفّذ مستقلّ عن بائع الفاتورة.
  const consignByVariant = new Map<number, number>();
  const digitalVariants = new Set<number>();
  const returnVariantIds = Array.from(
    new Set(work.map((w) => Number(w.item.variantId))),
  );
  if (returnVariantIds.length) {
    for (const id of returnVariantIds) {
      const { product } = await readEconomicVariant(tx, economicScope, id);
      if (product.isConsignment && product.consignorId != null) {
        // حارس الفواتير التاريخية في خدمات الطباعة: لا يُخصم 2632 إلا إذا ثُبّت قيد CONSIG عند البيع.
        const [consigEntry] = await tx
          .select({ id: accountingEntries.id })
          .from(accountingEntries)
          .where(
            and(
              eq(accountingEntries.invoiceId, Number(inv.id)),
              eq(accountingEntries.entryType, "PURCHASE"),
              sql`${accountingEntries.dedupeKey} LIKE ${`CONSIG:${Number(inv.id)}:${Number(product.consignorId)}`}`,
            ),
          )
          .limit(1);
        if (consigEntry) {
          consignByVariant.set(id, product.consignorId);
        }
      }
      if (product.productType === "DIGITAL_CARD")
        digitalVariants.add(id);
    }
  }
  const byConsignor = new Map<number, { paid: Decimal; gift: Decimal }>();
  let nonRestoredServicePaidCost = new Decimal(0);
  let nonRestoredServiceGiftCost = new Decimal(0);
  let ownedDamagedCost = new Decimal(0);
  for (const { line, item } of work) {
    const share = allocateLineCost(
      item.lineCost,
      Number(item.baseQuantity),
      Number(item.returnedBaseQuantity ?? 0),
      line.baseQuantity,
    );
    const cId = consignByVariant.get(Number(item.variantId));
    if (cId != null) {
      const current = byConsignor.get(cId) ?? {
        paid: new Decimal(0),
        gift: new Decimal(0),
      };
      if (item.isGift) current.gift = current.gift.plus(share);
      else current.paid = current.paid.plus(share);
      byConsignor.set(cId, current);
    } else if (
      kindByVariant.get(Number(item.variantId)) === "SERVICE" &&
      !restoredServiceItemIds.has(Number(item.id))
    ) {
      if (item.isGift)
        nonRestoredServiceGiftCost = nonRestoredServiceGiftCost.plus(share);
      else nonRestoredServicePaidCost = nonRestoredServicePaidCost.plus(share);
    } else if (
      !restock &&
      inv.sourceType !== "WORKORDER" &&
      !options.componentRights &&
      !item.isGift &&
      !digitalVariants.has(Number(item.variantId))
    ) {
      // الصنف العادي والبكج كلاهما يحملان lineCost التاريخية المتراكمة. مكوّنات
      // البكج محكومة بأنها مملوكة ومخزنية، فلا نقرأ تكلفة اليوم ولا نخمّن قيمة.
      ownedDamagedCost = ownedDamagedCost.plus(share);
    }
  }
  const consignmentPaidShare = round2(
    Array.from(byConsignor.values()).reduce(
      (sum, split) => sum.plus(split.paid),
      new Decimal(0),
    ),
  );
  const consignmentGiftShare = round2(
    Array.from(byConsignor.values()).reduce(
      (sum, split) => sum.plus(split.gift),
      new Decimal(0),
    ),
  );
  // مواد الخدمة لا تعود في مرتجع العميل، فتظل كلفتها COGS. الاستثناء الوحيد هو عكس
  // التصحيح الداخلي أعلاه: المواد الأصلية عادت فعلاً وستُستهلك مرةً أخرى عند إعادة الإصدار،
  // لذلك نعكس لقطة COGS/GIFT_OUT الأصلية كي لا تتضاعف الكلفة.
  nonRestoredServicePaidCost = round2(nonRestoredServicePaidCost);
  nonRestoredServiceGiftCost = round2(nonRestoredServiceGiftCost);
  ownedDamagedCost = round2(ownedDamagedCost);
  const ownedReversedCost = restock
    ? round2(
        Decimal.max(
          new Decimal(0),
          reversedCost
            .minus(consignmentPaidShare)
            .minus(nonRestoredServicePaidCost),
        ),
      )
    : new Decimal(0);
  const ownedReversedGiftCost = restock
    ? round2(
        Decimal.max(
          new Decimal(0),
          reversedGiftCost
            .minus(consignmentGiftShare)
            .minus(nonRestoredServiceGiftCost),
        ),
      )
    : new Decimal(0);
  // الخدمة لا تعود مخزوناً في المرتجع العادي؛ لا نعكس هديتها لأن موادها لم تعد للرف.
  // عكس التصحيح الداخلي أعاد المواد أعلاه، ولذلك يعكس مصروف الهدية أيضاً.
  const financiallyReversedGiftCost = restock
    ? round2(
        Decimal.max(
          new Decimal(0),
          reversedGiftCost.minus(nonRestoredServiceGiftCost),
        ),
      )
    : new Decimal(0);

  // RETURN ledger entry: negative values + منفّذ مستقلّ عن بائع الفاتورة.
  const returnOperatorName = await userNameSnapshot(tx, actor.userId);
  const deliveryRevenueReversal = fullyReturned
    ? round2(money(inv.deliveryFee ?? "0"))
    : new Decimal(0);
  const sectorRevenueReversal = round2(
    returnedRevenue.minus(deliveryRevenueReversal),
  );
  const returnAccountingAmount = round2(returnedRevenue.plus(returnedTax));
  const invoiceMerchandiseRevenue = round2(
    money(inv.subtotal).minus(money(inv.discountAmount)),
  );
  const revenueItems = items
    .filter((item) => !item.isGift && money(item.total).gt(0))
    .sort((a, b) => Number(a.id) - Number(b.id));
  const itemRevenueBasis = revenueItems.reduce(
    (sum, item) => sum.plus(money(item.total)),
    money(0),
  );
  const netRevenueByItem = new Map<number, Decimal>();
  let allocatedInvoiceRevenue = money(0);
  for (let index = 0; index < revenueItems.length; index++) {
    const item = revenueItems[index]!;
    const lineRevenue =
      index === revenueItems.length - 1
        ? round2(invoiceMerchandiseRevenue.minus(allocatedInvoiceRevenue))
        : round2(
            invoiceMerchandiseRevenue
              .times(money(item.total))
              .div(itemRevenueBasis),
          );
    allocatedInvoiceRevenue = allocatedInvoiceRevenue.plus(lineRevenue);
    netRevenueByItem.set(Number(item.id), lineRevenue);
  }

  const returnRevenueByRole = new Map<AccountRole, Decimal>();
  const returnClasses = new Set<
    "DIGITAL" | "SERVICE" | "CONSIGNMENT" | "INVENTORY"
  >();
  let allocatedReturnRevenue = money(0);
  let balancingRole: AccountRole | null = null;
  for (const { line, item } of work) {
    const lineRevenue = netRevenueByItem.get(Number(item.id)) ?? money(0);
    if (lineRevenue.isZero()) continue;
    const kind = kindByVariant.get(Number(item.variantId)) ?? "STOCKED";
    const returnClass = digitalVariants.has(Number(item.variantId))
      ? "DIGITAL"
      : kind === "SERVICE"
        ? "SERVICE"
        : consignByVariant.has(Number(item.variantId))
          ? "CONSIGNMENT"
          : "INVENTORY";
    returnClasses.add(returnClass);
    const role: AccountRole =
      inv.sourceType === "WORKORDER"
        ? "SALES_FLEX"
        : digitalVariants.has(Number(item.variantId))
          ? "OTHER_REVENUE"
          : kind === "SERVICE"
            ? "SALES_PRINT"
            : "SALES_STATIONERY";
    const beforeQuantity = item.returnedBaseQuantity ?? 0;
    const afterQuantity = beforeQuantity + line.baseQuantity;
    const cumulativeRevenue = (quantity: number) =>
      quantity >= item.baseQuantity
        ? lineRevenue
        : round2(lineRevenue.times(quantity).div(item.baseQuantity));
    const currentRevenue = round2(
      Decimal.max(
        0,
        cumulativeRevenue(afterQuantity)
          .minus(cumulativeRevenue(beforeQuantity))
          .minus(absorbedComponentRevenueByItem.get(Number(item.id)) ?? money(0)),
      ),
    );
    allocatedReturnRevenue = allocatedReturnRevenue.plus(currentRevenue);
    returnRevenueByRole.set(
      role,
      round2((returnRevenueByRole.get(role) ?? money(0)).plus(currentRevenue)),
    );
    balancingRole = role;
  }
  const sectorDelta = round2(
    sectorRevenueReversal.minus(allocatedReturnRevenue),
  );
  if (!sectorDelta.isZero() && balancingRole) {
    returnRevenueByRole.set(
      balancingRole,
      round2(
        (returnRevenueByRole.get(balancingRole) ?? money(0)).plus(sectorDelta),
      ),
    );
  }
  const returnProfile: PostingProfile =
    inv.sourceType === "WORKORDER"
      ? "RETURN_SALE_FLEX"
      : returnClasses.size > 1 ||
          (input.internalCorrectionReversal &&
            returnClasses.has("SERVICE") &&
            ownedReversedCost.gt(0))
        ? "RETURN_SALE_MIXED"
        : returnClasses.has("DIGITAL")
          ? "RETURN_SALE_DIGITAL"
          : returnClasses.has("SERVICE")
            ? "RETURN_SALE_SERVICE"
            : returnClasses.has("CONSIGNMENT")
              ? "RETURN_SALE_CONSIGNMENT"
              : "RETURN_SALE_INVENTORY";
  const returnPostingLines = [
    ...Array.from(returnRevenueByRole.entries())
      .filter(([, amount]) => !amount.isZero())
      .map(([role, amount]) => debitLine(role, amount)),
    ...(deliveryRevenueReversal.isZero()
      ? []
      : [debitLine("DELIVERY_REVENUE", deliveryRevenueReversal)]),
    ...(returnedTax.isZero() ? [] : [debitLine("TAX_PAYABLE", returnedTax)]),
    ...(returnAccountingAmount.isZero()
      ? []
      : [creditLine("AR", returnAccountingAmount)]),
    ...(ownedReversedCost.isZero()
      ? []
      : [
          debitLine("INVENTORY", ownedReversedCost),
          creditLine("COGS", ownedReversedCost),
        ]),
  ];
  const returnPostingSource = {
    roleDebits: {
      SALES_STATIONERY: returnRevenueByRole.get("SALES_STATIONERY") ?? money(0),
      SALES_PRINT: returnRevenueByRole.get("SALES_PRINT") ?? money(0),
      SALES_FLEX: returnRevenueByRole.get("SALES_FLEX") ?? money(0),
      OTHER_REVENUE: returnRevenueByRole.get("OTHER_REVENUE") ?? money(0),
      DELIVERY_REVENUE: deliveryRevenueReversal,
      TAX_PAYABLE: returnedTax,
      INVENTORY: ownedReversedCost,
    },
    roleCredits: { AR: returnAccountingAmount, COGS: ownedReversedCost },
  };
  const returnPostingIntent = returnPostingLines.length
    ? createPostingIntent(
        returnProfile,
        "RETURN",
        returnPostingLines,
        returnPostingSource,
      )
    : null;
  // مرتجع هدية صِرفة لا يعكس SALE/AR؛ أثره المالي الوحيد عكس GIFT_OUT عند عودتها.
  let createdReturnEntryId: number | null = null;
  if (returnPostingIntent) {
    const returnEntryId = await postEntry(tx, {
      entryType: "RETURN",
      branchId: Number(inv.branchId),
      invoiceId: input.invoiceId,
      customerId: inv.customerId,
      revenue: returnedRevenue.neg(),
      // Source cost is the exact owned COGS reversal. Service materials were consumed and
      // consignment is not our inventory; neither may be manufactured into an INVENTORY return.
      cost: ownedReversedCost.neg(),
      profit: returnedRevenue.minus(ownedReversedCost).neg(),
      taxAmount: returnedTax.neg(),
      amount: returnedTotal.neg(),
      createdBy: actor.userId,
      createdByNameSnapshot: returnOperatorName,
      notes:
        `عكس كلفة تحليلية=${toDbMoney(reversedCost)}؛ عكس COGS مملوك=${toDbMoney(ownedReversedCost)}؛ ` +
        `خدمة غير معادة=${toDbMoney(nonRestoredServicePaidCost)}؛ أمانة مستقلة=${toDbMoney(consignmentPaidShare)}` +
        (resolutionReason
          ? `؛ سبب المرتجع=${resolutionReason}؛ مصير البضاعة=${
              (resolutionDisposition ?? (restock ? "RESTOCK" : "DAMAGED")) ===
              "RESTOCK"
                ? "إعادة للرف"
                : "تالف"
            }`
          : ""),
      postingIntent: returnPostingIntent,
      postingSourceComponents: returnPostingSource,
    });
    createdReturnEntryId = returnEntryId;
    await postDamagedReturnReclassificationTx(tx, {
      branchId: Number(inv.branchId),
      invoiceId: input.invoiceId,
      sourceReturnEntryId: returnEntryId,
      historicalCost: ownedDamagedCost,
      createdBy: actor.userId,
      createdByNameSnapshot: returnOperatorName,
    });
  }

  // هدايا الفاتورة (0149): عكسُ مصروف الهدية بقيد GIFT_OUT سالبٍ (تكلفة سالبة ⇒ ربحٌ موجب يُلغي
  // الخصمَ الأصليّ) — نظير عكس النثرية/التلف في `expenseService.cancelExpense`. بلا `dedupeKey`:
  // المرتجعات الجزئية المتعدّدة على الفاتورة نفسها مشروعة، وكلٌّ يعكس حصّته.
  if (financiallyReversedGiftCost.gt(0)) {
    const giftPosting = classifyGiftPosting(
      financiallyReversedGiftCost,
      ownedReversedGiftCost,
      -1,
    );
    await postEntry(tx, {
      entryType: "GIFT_OUT",
      branchId: Number(inv.branchId),
      invoiceId: input.invoiceId,
      customerId: inv.customerId,
      revenue: new Decimal(0),
      cost: financiallyReversedGiftCost.neg(),
      profit: financiallyReversedGiftCost,
      amount: financiallyReversedGiftCost.neg(),
      createdBy: actor.userId,
      createdByNameSnapshot: returnOperatorName,
      notes: `عكس هدايا ضمن مرتجع بيع؛ consignmentRemainder=${toDbMoney(giftPosting.consignmentRemainder)}`,
      postingIntent: giftPosting.intent,
      postingSourceComponents: giftPosting.sourceComponents,
    });
  }

  // بضاعة الأمانة (ش٣): عكس التزام المودِع — **دائماً** (restock أو تالف)، بقيدٍ PURCHASE سالب بنفس
  // invoiceId ⇒ يدخل فلتر خصم العمولة فيستردّ حصّة البائع (صافي وعائه = 0). §٥ حاصرة ١.
  // إن كان تالفاً (restock=false): إعادة استحقاق يتيمة (بلا invoiceId) ⇒ AP صافٍ = 0 (يبقى مستحقاً)
  // والمكتبة تتحمّل الخسارة (COGS غير معكوس). القيد اليتيم خارج فلتر العمولة (لا يمسّ البائع).
  {
    if (consignByVariant.size) {
      for (const cId of Array.from(byConsignor.keys()).sort((a, b) => a - b)) {
        const split = byConsignor.get(cId)!;
        const paidShare = round2(split.paid);
        const giftShare = round2(split.gift);
        const share = round2(paidShare.plus(giftShare));
        if (share.lte(0)) continue;
        // عكس دائماً (بنفس invoiceId — يدخل فلتر العمولة).
        await postEntry(tx, {
          entryType: "PURCHASE",
          supplierId: cId,
          invoiceId: input.invoiceId,
          branchId: Number(inv.branchId),
          amount: share.neg(),
          cost: paidShare.neg(),
          profit: paidShare,
          notes: `عكس استحقاق أمانة — مرتجع؛ COGS مبسّط=${toDbMoney(paidShare.neg())}`,
          postingIntent: createPostingIntent(
            "PURCHASE_CONSIGNMENT",
            "PURCHASE",
            [
              ...signedPostingLines(
                "COGS",
                "CONSIGNMENT_PAYABLE",
                paidShare.neg(),
              ),
              ...signedPostingLines(
                "GIFTS_PROMO",
                "CONSIGNMENT_PAYABLE",
                giftShare.neg(),
              ),
            ],
            {
              roleDebits: { CONSIGNMENT_PAYABLE: share },
              roleCredits: { COGS: paidShare, GIFTS_PROMO: giftShare },
            },
          ),
          postingSourceComponents: {
            roleDebits: { CONSIGNMENT_PAYABLE: share },
            roleCredits: { COGS: paidShare, GIFTS_PROMO: giftShare },
          },
        });
        await adjustSupplierBalance(tx, cId, share.neg());
        if (!restock) {
          // تالف: إعادة استحقاق يتيمة (بلا invoiceId) ⇒ الالتزام يبقى، والبائع لا يتأثّر.
          await postEntry(tx, {
            entryType: "PURCHASE",
            supplierId: cId,
            invoiceId: null,
            branchId: Number(inv.branchId),
            amount: share,
            cost: paidShare,
            profit: paidShare.neg(),
            notes: `استحقاق تلف مرتجع أمانة؛ COGS مبسّط=${toDbMoney(paidShare)}`,
            postingIntent: createPostingIntent(
              "PURCHASE_CONSIGNMENT",
              "PURCHASE",
              [
                ...signedPostingLines("COGS", "CONSIGNMENT_PAYABLE", paidShare),
                ...signedPostingLines(
                  "GIFTS_PROMO",
                  "CONSIGNMENT_PAYABLE",
                  giftShare,
                ),
              ],
              {
                roleDebits: { COGS: paidShare, GIFTS_PROMO: giftShare },
                roleCredits: { CONSIGNMENT_PAYABLE: share },
              },
            ),
            postingSourceComponents: {
              roleDebits: { COGS: paidShare, GIFTS_PROMO: giftShare },
              roleCredits: { CONSIGNMENT_PAYABLE: share },
            },
          });
          await adjustSupplierBalance(tx, cId, share);
        }
      }
    }
  }

  // G10 (١٩/٦/٢٦): عكس تقريب النقد العراقي (cashRoundingAdjustment) عند المرتجع الكامل
  // — المرتجع الجزئي يترك التقريب على الفاتورة ويُصفّى عند المرتجع المُكمِل. كان عدم عكسه
  // يخلّف بقايا صامتة في الدفتر (دنانير قليلة لكنها تتراكم عبر آلاف الفواتير).
  if (!cashRoundOriginal.isZero()) {
    await postEntry(tx, {
      entryType: "ADJUST",
      dedupeKey: fullyReturned ? `ADJUST:IQD:RETURN:${input.invoiceId}` : `ADJUST:IQD:GOODS_RETURN:${input.invoiceId}:${priorRows.length}`,
      branchId: Number(inv.branchId),
      invoiceId: input.invoiceId,
      customerId: inv.customerId,
      revenue: cashRoundOriginal.neg(),
      profit: cashRoundOriginal.neg(),
      amount: cashRoundOriginal.neg(),
      notes: "عكس حصة التقريب النقدي IQD من المرتجع",
      postingIntent: createPostingIntent(
        "ADJUST_ROUNDING",
        "ADJUST",
        signedPostingLines("AR", "ROUNDING_DIFF", cashRoundOriginal.neg()),
      ),
    });
  }

  // سقفُ الاسترداد والزبونُ العابر — الدالّةُ المشتركة أعلاه (نصوصٌ واحدة للمسارين).
  const {
    refundCap,
    refundRequest: totalPartialRefundRequest,
    effectiveFeeDeduction: partialFeeDeduction,
  } = await validateRefundAgainstCaps(returnedTotal);
  void refundCap;
  const {
    goodsPayout: partialGoodsRefundRequest,
    extraPayout: partialExtraRefundRequest,
  } = await splitGoodsAndExtraRefundPayoutTx(
    returnedTotal,
    totalPartialRefundRequest,
  );
  const splitAllocated =
    hasExtraChargeLines &&
    options.splitRefundLegs &&
    options.splitRefundLegs.length > 0
      ? allocateSplitRefundLegsAcrossGoodsAndExtra(
          options.splitRefundLegs,
          partialGoodsRefundRequest,
          partialExtraRefundRequest,
        )
      : null;
  const goodsRefundLegs: ComponentRightsRefundLeg[] = splitAllocated
    ? splitAllocated.goodsLegs
    : hasExtraChargeLines && !options.componentRefunds && refund
      ? partialGoodsRefundRequest.gt(0)
        ? [{ ...refund, amount: partialGoodsRefundRequest.toFixed(2) }]
        : []
      : refundLegs;
  const refundMethod = refund?.method;
  const requestedRefund = partialGoodsRefundRequest;
  const isImmediateRefundRail = goodsRefundLegs.every(
    (leg) => isSurfacedRefundMethod(leg.method) && leg.pendingExternal !== true,
  );
  const materializedRefund = goodsRefundLegs.reduce(
    (sum, leg) =>
      sum.plus(
        isSurfacedRefundMethod(leg.method) && leg.pendingExternal !== true
          ? leg.amount
          : "0",
      ),
    money(0),
  );
  let firstPendingRefundVoucherNumber: string | null = null;
  let createdRefundReceiptId: number | null = null;
  const createdRefundReceiptIds: number[] = [];
  for (const [refundIndex, refund] of Array.from(goodsRefundLegs.entries())) {
    let pendingRefundVoucherNumber: string | null = null;
    const refundRequest = money(refund.amount);
    if (!refundRequest.gt(0)) continue;
    const isImmediateRefundRail =
      isSurfacedRefundMethod(refund.method) && refund.pendingExternal !== true;
    const refundReference = refund.reference?.trim() || null;
    const materializedRefund = isImmediateRefundRail ? refundRequest : money(0);
    const requestedRefund = refundRequest;
    // انسب الاسترداد إلى وردية الدرج الذي خرج منه النقد فعلياً — لا وردية الفاعل بالضرورة.
    // المرتجعات salesManagerProcedure ⇒ مُنفِّذ الاسترداد غالباً مديرٌ قد يختلف عن الكاشير الذي
    // يُشغّل الدرج الحقيقيّ؛ ربطه بوردية الفاعل (لو خلَت، G9 ١٩/٦/٢٦) كان يُخفي الاسترداد عن
    // Z-report صاحب الدرج فيظهر له عجزٌ لا يفهم سببه عند الإغلاق. resolveBranchCashShiftTx يبحث
    // في ورديات الفرع المفتوحة كلّها (لا الفاعل فقط)، ويتطلّب اختياراً صريحاً (refund.shiftId)
    // حين يتعدّد الدرج المفتوح. غير النقد لا يمسّ صندوقاً فيبقى على النمط القديم (معلوماتيّ بحت).
    let shiftId: number | null = null;
    /** دلو النقد الخارج — DRAWER أو TREASURY، ويبقى NULL لغير النقد (لا يمسّ صندوقاً). */
    let refundCashBucket: "DRAWER" | "TREASURY" | null = null;
    if (refund!.method === "CASH") {
      const resolved = prelockedRefundSource;
      if (!resolved) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: appErrorMessage({
            what: "تعذّر صرف استرداد المرتجع نقداً",
            why: "لم يُحجَز مصدر النقد (درجٌ أو خزينة) في بداية العملية رغم أنّ الردّ نقديّ — خللٌ داخليّ في تسلسل التنفيذ لا في مدخلاتك",
            doThis:
              "لم يخرج أيّ مبلغ ولم تتغيّر الفاتورة؛ أعِد المحاولة مرّةً واحدة، وإن تكرّر فأبلِغ مسؤول النظام برقم الفاتورة ولا تُسلّم الزبون نقداً خارج النظام",
          }),
        });
      }
      shiftId = resolved.shiftId;
      refundCashBucket = resolved.cashBucket;
      // وسمٌ تدقيقيّ fail-closed: الصرفُ من الخزينة استثناءٌ مصنَّفٌ في سياسةٍ مغلقة، لا مساراً عاماً.
      if (refundCashBucket === "TREASURY")
        assertTreasuryOutException("SALE_RETURN_COMPENSATION");
      // حدّ الدرج (نمط cashDropService — لا يُسحَب أكثر من النقد الحاليّ فيه): سقف الفاتورة
      // (refundCap أعلاه) وحده لا يكفي — يضمن فقط أن المسترَد ≤ ما دُفع بهذه الطريقة على هذه
      // الفاتورة، لا أنّ الدرج المستهدَف يحمل هذا المبلغ *الآن* (سحبٌ نقديّ أو مصروفٌ سابقٌ في
      // نفس الوردية قد يكون أنقص الدرج فعلياً). بلا هذا الحدّ يُطلَب من الكاشير تسليم نقدٍ لا يملكه
      // فعلياً في درجه أثناء العمل، لا أن يُكتشَف الخلل لاحقاً عند الإغلاق فقط.
      await assertCashOutAvailable(tx, {
        branchId: Number(inv.branchId),
        cashBucket: refundCashBucket,
        shiftId,
        amount: materializedRefund,
        operation: "استرداد مرتجع البيع نقداً",
      });
    } else if (isImmediateRefundRail) {
      // الردّ بالبطاقة: **إثباتٌ لا إقفال**. المرجع (رقم عملية/كود موافقة الجهاز) إلزاميّ —
      // هو الأثر الوحيد الذي يربط ديناراً خرج من حسابنا البنكيّ بمستنده، مطابقةً للمبدأ
      // المالي الحاكم (خمسة: إيصال + قيدٌ مصنَّف + أثر تسوية + طرفٌ منسوب + تقريرٌ يُظهره).
      // لا يشترط عميلاً مسجَّلاً: البطاقة نفسها هي الطرف (زبونٌ عابر يستردّ على بطاقته).
      if (!refundReference) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تسجيل استرداد المرتجع على البطاقة",
            why: `مرجع العملية من جهاز الدفع لم يصل، وهو الأثر الوحيد الذي يربط ${requestedRefund.toFixed(2)} د.ع خرجت من حسابنا البنكيّ بمستندها`,
            doThis:
              "نفّذ الاسترداد على جهاز الدفع أوّلاً، ثمّ أدخِل رقم العملية أو كود الموافقة المطبوع على قسيمة الجهاز في حقل المرجع",
          }),
        });
      }
      // لا يمسّ درجاً (cashBucket=NULL) ⇒ لا أثر على expectedCash ولا على Z-report النقديّ.
      assertNonPhysicalOutReceipt({
        classification: "NON_CASH_METHOD",
        paymentMethod: refund!.method,
        cashBucket: null,
        approvalStatus: "APPROVED",
        operation: "استرداد مرتجع بيع على البطاقة",
      });
      shiftId = await resolveNonCashAttributionShiftIdTx(tx, {
        userId: actor.userId,
        branchId: Number(inv.branchId),
        explicitShiftId: refund!.shiftId ?? null,
        invoiceShiftId: inv.shiftId != null ? Number(inv.shiftId) : null,
      });
    } else {
      if (
        inv.customerId == null &&
        !(
          options.componentRights &&
          refund.pendingExternal === true &&
          refund.method === "CARD"
        )
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تسجيل استرداد المرتجع",
            why: `الردّ بـ${refund!.method} لا يخرج فوراً بل يمرّ بسند صرفٍ يعتمده المالك، والسند يلزمه طرفٌ يُنسَب إليه — وهذه الفاتورة بلا عميلٍ مسجَّل`,
            doThis:
              "ردّ للزبون نقداً أو على بطاقته (رافدا الردّ الفوريّان)، أو سجّله عميلاً على الفاتورة ثمّ أعِد المرتجع بهذه الطريقة",
          }),
        });
      }
      assertNonPhysicalOutReceipt({
        classification: "DEFERRED_APPROVAL",
        paymentMethod: refund!.method,
        cashBucket: null,
        approvalStatus: "PENDING_APPROVAL",
        operation: "طلب استرداد مرتجع بيع غير نقدي",
      });
      pendingRefundVoucherNumber = await nextVoucherNumber(
        tx,
        "PAYMENT",
        Number(inv.branchId),
      );
    }
    const rRes = await tx.insert(receipts).values({
      invoiceId: input.invoiceId,
      branchId: Number(inv.branchId),
      shiftId,
      // cashBucket=DRAWER للنقد (يَخرج من الدُرج بمرتجع نقدي ويظهر في Z-report).
      // البطاقة وغيرها ⇒ NULL (لا يَمسّ صندوقاً). مرآة لنمط saleService/voucherService.
      cashBucket: refundCashBucket,
      direction: "OUT",
      amount: toDbMoney(refundRequest),
      paymentMethod: refund!.method,
      status: isImmediateRefundRail ? "COMPLETED" : "PENDING",
      approvalStatus: isImmediateRefundRail ? "APPROVED" : "PENDING_APPROVAL",
      referenceNumber:
        refund!.method === "CASH"
          ? null
          : isImmediateRefundRail
            ? refundReference
            : `SALE-RETURN-PENDING-${input.invoiceId}-${refundIndex}-${requestFingerprint?.slice(0, 12) ?? "LEGACY"}`,
      description:
        refund!.method === "CASH"
          ? `استرداد مرتجع فاتورة ${inv.invoiceNumber}${input.resolution ? ` — ${input.resolution.reason.trim()}` : ""}`
          : isImmediateRefundRail
            ? `استرداد مرتجع فاتورة ${inv.invoiceNumber} على البطاقة — مرجع الجهاز ${refundReference}`
            : `طلب استرداد غير نقدي معلّق لفاتورة ${inv.invoiceNumber} — بلا أثر حتى الاعتماد والتنفيذ`,
      voucherNumber: pendingRefundVoucherNumber,
      partyType: inv.customerId ? "CUSTOMER" : "OTHER",
      partyId: inv.customerId ?? null,
      internalNote:
        options.componentRights && !isImmediateRefundRail
          ? `COMPONENT_REFUND_PENDING:${input.invoiceId}`
          : pendingRefundVoucherNumber
            ? `SALE_CUSTOMER_REFUND:RETURN:${input.invoiceId}`
            : null,
      createdBy: actor.userId,
    });
    const receiptId = extractInsertId(rRes);
    createdRefundReceiptId ??= receiptId;
    createdRefundReceiptIds.push(receiptId);
    firstPendingRefundVoucherNumber ??= pendingRefundVoucherNumber;
    if (materializedRefund.gt(0)) {
      // الدلو يُمرَّر بحسب الرافد فعلاً: النقد من الدرج (CASH)، والبطاقة من الحساب البنكيّ
      // (CARD_BANK) — تمرير "DRAWER" ثابتاً كان يُرحّل ردّ البطاقة على حساب النقد.
      // الدلوُ الفعليّ يقرّر الحساب: درجٌ ⇒ CASH · خزينةٌ ⇒ TREASURY_CASH · بطاقةٌ ⇒ CARD_BANK.
      const refundAssetRole = paymentAssetRole(
        refund!.method,
        refundCashBucket,
        "OUT",
      );
      const refundPostingSource = {
        roleDebits: { AR: materializedRefund },
        roleCredits: { [refundAssetRole]: materializedRefund },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId: Number(inv.branchId),
        invoiceId: input.invoiceId,
        receiptId,
        customerId: inv.customerId,
        amount: materializedRefund,
        postingIntent: createPostingIntent(
          "PAYMENT_OUT_CUSTOMER_REFUND",
          "PAYMENT_OUT",
          [
            debitLine("AR", materializedRefund),
            creditLine(refundAssetRole, materializedRefund),
          ],
          refundPostingSource,
        ),
        postingSourceComponents: refundPostingSource,
      });
    }
  }

  // paidAmount tracks Σ(IN) − Σ(OUT); recompute status.
  // returnedTotal تراكمي عبر مرتجعات جزئية ⇒ يمنع انحراف AR في reconcile/aging.
  // G7 (١٩/٦/٢٦): clamp ≥ 0 — refundCap نظرياً يضمن `cashRefund ≤ paidAmount`، لكن لو
  // انحرف الحساب لأي سبب (مرتجع قديم مُسجَّل بطريقة مختلفة، حالة حدّية) نمنع paidAmount السالب.
  const partialExtraReversed =
    hasExtraChargeLines && lockedExtraCharges
      ? await reverseInvoiceExtraChargesInTx(tx, {
          invoiceId: input.invoiceId,
          invoiceNumber: inv.invoiceNumber,
          locked: lockedExtraCharges,
          selections: input.extraChargeLines,
          refundMethod:
            refund && partialExtraRefundRequest.gt(0) && refund.method !== "CHECK"
              ? refund.method
              : "NONE",
          cashSource: prelockedRefundSource,
          creditRemainderToCustomerId:
            inv.customerId != null ? Number(inv.customerId) : null,
          reference: refund?.reference ?? null,
          maxPayout: partialExtraRefundRequest,
          ...(splitAllocated ? { payoutLegs: splitAllocated.extraLegs } : {}),
          allowCourierCustodyRelease: isUnremittedDelivery,
          reason:
            resolutionReason ??
            `مرتجع جزئي للفاتورة ${inv.invoiceNumber}`,
          requestKeyPrefix: `RET-PARTIAL-EXTRA:${input.invoiceId}:${requestFingerprint?.slice(0, 20) ?? Date.now()}`,
          actor,
        })
      : null;
  if (partialExtraReversed && partialExtraReversed.receiptIds.length > 0) {
    createdRefundReceiptId ??= partialExtraReversed.receiptIds[0]!;
    createdRefundReceiptIds.push(...partialExtraReversed.receiptIds);
  }
  const allExtraCoveredPartial =
    !lockedExtraCharges?.summary.hasRemaining ||
    (hasExtraChargeLines &&
      selectedExtraValue.gte(money(lockedExtraCharges.summary.remainingTotal)));
  const combinedPartialReturnedDocTotal = round2(
    returnedTotal.plus(selectedExtraValue),
  );

  let reversedDeliveryCustody = money(0);
  if (isUnremittedDelivery && deliveryPreview) {
    const returnAllocation = allocateReturnAgainstInvoice(inv, returnedTotal);
    const goodsCustodyPortion = Decimal.max(
      0,
      returnAllocation.paidRelief
        .minus(materializedRefund)
        .minus(partialFeeDeduction),
    );
    const extraCustodyPortion =
      partialExtraReversed?.releasedCourierAmount ?? money(0);
    const extraUnpaidPortion =
      partialExtraReversed?.cancelledUnpaidAmount ?? money(0);
    const deliveryReversal = await reverseUnremittedDeliveryConsignment(
      tx,
      deliveryPreview,
      input.invoiceId,
      inv.customerId == null ? null : Number(inv.customerId),
      inv.invoiceNumber,
      actor.userId,
      round2(goodsCustodyPortion.plus(extraCustodyPortion)),
      round2(returnAllocation.unpaidRelief.plus(extraUnpaidPortion)),
      fullyReturned && allExtraCoveredPartial,
      requestFingerprint?.slice(0, 20) ?? `partial-${input.invoiceId}-${deliveryPreview.counterSettledAmount ?? "0"}`,
      resolutionReason,
    );
    reversedDeliveryCustody = Decimal.min(
      goodsCustodyPortion,
      deliveryReversal.reversedCustody,
    );
    const extraCustodyReversedActual = Decimal.max(
      0,
      deliveryReversal.reversedCustody.minus(reversedDeliveryCustody),
    );
    if (inv.customerId != null && extraCustodyReversedActual.gt(0)) {
      await adjustCustomerBalance(
        tx,
        Number(inv.customerId),
        extraCustodyReversedActual,
      );
    }
  }
  const newReturnedTotal = money(inv.returnedTotal ?? "0").plus(returnedTotal);
  const remainingGoodsAfterPartial = Decimal.max(
    0,
    money(inv.total).minus(newReturnedTotal),
  );
  const rawPaidMinusReturn = money(inv.paidAmount)
    .minus(materializedRefund)
    .minus(reversedDeliveryCustody);
  const paidConsumedByFee = partialFeeDeduction.gt(0)
    ? Decimal.min(
        partialFeeDeduction,
        Decimal.max(0, rawPaidMinusReturn.minus(remainingGoodsAfterPartial)),
      )
    : money(0);
  const paidMinusReturnSettlements = rawPaidMinusReturn.minus(paidConsumedByFee);
  const newPaid = paidMinusReturnSettlements.lt(0)
    ? money(0)
    : paidMinusReturnSettlements;
  // INVOICE-STATUS (تدقيق ٢/٧): الحالة على الصافي بعد المرتجعات ⇒ فاتورة مُرتجَعة جزئياً وسُدّد
  // صافيها تصبح PAID لا PARTIALLY_PAID الأبدية.
  const status = fullyReturned
    ? "RETURNED"
    : computeInvoiceStatus(
        inv.total,
        toDbMoney(newPaid),
        toDbMoney(newReturnedTotal),
      );
  await tx
    .update(invoices)
    .set({
      paidAmount: toDbMoney(newPaid),
      returnedTotal: toDbMoney(newReturnedTotal),
      status,
    })
    .where(eq(invoices.id, input.invoiceId));

  if (!input.internalCorrectionReversal) {
    let cumulativeFullReturnOrderIds: number[] = [];
    if (fullyReturned && inv.sourceType === "ONLINE") {
      await tx
        .update(onlineOrders)
        .set({
          status: "CANCELLED",
          cancelReason:
            resolutionReason ||
            (typeof input.operatorReason === "string"
              ? input.operatorReason.trim()
              : null) ||
            "مرتجع فاتورة كامل",
        })
        .where(
          and(
            eq(onlineOrders.invoiceId, input.invoiceId),
            sql`${onlineOrders.status} != 'CANCELLED'`,
          ),
        );
      const linkedForCoupon = await tx
        .select({ id: onlineOrders.id })
        .from(onlineOrders)
        .where(eq(onlineOrders.invoiceId, input.invoiceId))
        .for("update");
      cumulativeFullReturnOrderIds = linkedForCoupon.map((o) => Number(o.id));
    }
    if (fullyReturned) {
      await voidUnusedCouponsIssuedByInvoiceTx(tx, input.invoiceId);
      await releaseRedeemedCouponsForFullReturnTx(tx, {
        invoiceId: input.invoiceId,
        onlineOrderIds: cumulativeFullReturnOrderIds,
        reason:
          resolutionReason ||
          (typeof input.operatorReason === "string"
            ? input.operatorReason.trim()
            : null) ||
          "مرتجع فاتورة كامل",
      });
    }
  }

  if (inv.sourceType === "ONLINE" && !input.internalCorrectionReversal) {
    const linkedOrders = await tx
      .select({ id: onlineOrders.id, orderNumber: onlineOrders.orderNumber })
      .from(onlineOrders)
      .where(eq(onlineOrders.invoiceId, input.invoiceId))
      .for("update");
    if (linkedOrders.length > 0) {
      const remainingNetMerchandise = Decimal.max(
        0,
        money(inv.total)
          .minus(newReturnedTotal)
          .minus(money(inv.deliveryFee ?? "0")),
      );
      for (const ord of linkedOrders) {
        const reversalKey =
          createdReturnEntryId != null
            ? `rev:order:${ord.id}:ret:${createdReturnEntryId}`
            : `rev:order:${ord.id}:retamt:${toDbMoney(newReturnedTotal)}`;
        await reverseOnlineOrderLoyaltyPoints(tx, {
          onlineOrderId: Number(ord.id),
          remainingNetMerchandiseIqd: remainingNetMerchandise,
          idempotencyKey: reversalKey,
          reasonLabel: fullyReturned
            ? `استرداد نقاط مرتجع كامل للطلب ${ord.orderNumber}`
            : `استرداد نقاط مرتجع جزئي للطلب ${ord.orderNumber}`,
        });
      }
    }
  }

  // AR: the portion not refunded in cash is dropped from the customer's balance.
  if (inv.customerId) {
    const balanceRelief = Decimal.max(
      0,
      returnedTotal.minus(materializedRefund).minus(reversedDeliveryCustody),
    );
    await adjustCustomerBalance(
      tx,
      Number(inv.customerId),
      balanceRelief.neg(),
    );
    const maxRetainedWriteOff =
      input.internalCorrectionReversal || fullyReturned
        ? money(0)
        : Decimal.max(0, money(inv.total).minus(newReturnedTotal).minus(newPaid));
    await reverseExcessInvoiceBadDebtWriteOffInTx(tx, {
      invoiceId: Number(inv.id),
      invoiceNumber: inv.invoiceNumber,
      branchId: Number(inv.branchId),
      customerId: Number(inv.customerId),
      maxRetainedWriteOff,
      reason: input.internalCorrectionReversal
        ? "استبدال الفاتورة بتصحيح"
        : fullyReturned
          ? "مرتجع/إلغاء كامل للفاتورة"
          : "مرتجع جزئي تجاوز الرصيد غير المشطوب",
      dedupeSuffix:
        createdReturnEntryId != null
          ? `RET:${createdReturnEntryId}`
          : `RETAMT:${toDbMoney(newReturnedTotal)}`,
      actorUserId: actor.userId,
    });
  }
  if (partialFeeDeduction.gt(0)) {
    await postRecoupedDeliveryFeeTx(partialFeeDeduction, paidConsumedByFee);
    if (inv.customerId) {
      await adjustCustomerBalance(
        tx,
        Number(inv.customerId),
        partialFeeDeduction,
      );
    }
  }

  // تسوية إرسالية التوصيل النشطة إن وُجدت (R1 & R2).
  if (!input.internalCorrectionReversal && !isUnremittedDelivery) {
    const partialExtraCodRelief = round2(
      (partialExtraReversed?.cancelledUnpaidAmount ?? money(0)).plus(
        partialExtraReversed?.releasedCourierAmount ?? money(0),
      ),
    );
    await reconcileDeliveryOnReturnTx(tx, {
      invoiceId: input.invoiceId,
      returnedTotal: round2(returnedTotal.plus(partialExtraCodRelief)),
      isFullReturn: fullyReturned && allExtraCoveredPartial,
      actor,
      clientRequestId: input.clientRequestId,
    });
  }
  if (!input.internalCorrectionReversal && fullyReturned && allExtraCoveredPartial) {
    await refundPreDispatchHeldFeeOnFullReturnTx(
      tx,
      {
        invoiceId: Number(inv.id),
        invoiceNumber: inv.invoiceNumber,
        branchId: Number(inv.branchId),
        reason:
          resolutionReason ||
          `رد أمانة أجرة التوصيل — مرتجع كامل للفاتورة ${inv.invoiceNumber}`,
      },
      actor,
      prelockedFeeRefundSource,
      feeRefundPrelockError,
    );
  }

  await syncInvoiceSadaqahInTx(tx, input.invoiceId, actor.userId);

  await recordCombinedReturnDocumentAuditTx(
    createdReturnEntryId,
    combinedPartialReturnedDocTotal,
    round2(
      materializedRefund.plus(
        partialExtraReversed?.refundedPayoutAmount ?? money(0),
      ),
    ),
    createdRefundReceiptId ?? null,
  );

  // Idempotency: سجّل المفتاح بعد نجاح الكتابة (refId = الفاتورة).
  if (input.clientRequestId) {
    await recordIdempotencyKey(
      tx,
      RETURN_AMOUNT_IDEMPOTENCY_OPERATION,
      input.clientRequestId,
      returnResultRefId(
        combinedPartialReturnedDocTotal,
        fullyReturned && allExtraCoveredPartial,
      ),
      requestFingerprint,
    );
    await recordIdempotencyKey(
      tx,
      "sale.return",
      input.clientRequestId,
      input.invoiceId,
      requestFingerprint,
    );
  }

  return {
    invoiceId: input.invoiceId,
    returnedTotal: combinedPartialReturnedDocTotal.toFixed(2),
    fullyReturned: fullyReturned && allExtraCoveredPartial,
    refundReceiptId: createdRefundReceiptId,
    refundReceiptIds: createdRefundReceiptIds,
    // «معلَّق» = ما لم يخرج فعلاً بعد. رافدا الردّ الفوريّ (نقد/بطاقة) خرجا حقيقةً ⇒ صفر معلَّق.
    pendingRefundAmount: isImmediateRefundRail
      ? "0.00"
      : requestedRefund.minus(materializedRefund).toFixed(2),
    pendingRefundVoucherNumber: firstPendingRefundVoucherNumber,
  };
}

export async function returnSale(input: ReturnSaleInput, actor: Actor) {
  return withTx((tx) => returnSaleInTx(tx, input, actor));
}

/**
 * ⭐ **مسارُ المالك الفوريّ** (قرار المالك ١/٩/٢٦ — تدقيق «المرتجع وهميّ»).
 *
 * حوكمةُ طلب/اعتماد تفترض وجودَ مراجعٍ مستقلّ. وفي مكتبةٍ يديرها صاحبُها، المالكُ هو البائعُ
 * والمديرُ معاً ⇒ كلّ مرتجعٍ يحتاج شخصاً ثانياً لا وجود له، فيُسلَّم النقدُ والبضاعةُ خارج
 * النظام. المالكُ هو **مالكُ المخاطرة** لا موظّفٌ يُراقَب، ولهذا يُنفّذ مرتجعَه مباشرةً.
 *
 * ثلاثةُ حرّاسٍ تُبقيه محكوماً لا مفتوحاً:
 *  ① **إعادةُ قراءة `isOwner`/`isActive` داخل المعاملة نفسها** — راية الجلسة قد تشيخ؛ نفس
 *    اشتراط `assertTreasuryOutException` (cash/cashAvailability.ts). قفلُ `.for("share")`
 *    يمنع سحبَ الصفة بين الفحص والتنفيذ.
 *  ② **سببٌ إلزاميّ** (٣ أحرف فأكثر) يُخزَّن في `notes` القيد — لا تنفيذ صامت.
 *  ③ الأثرُ يمرّ بـ`returnSaleInTx` نفسها: نفس القيود والإيصالات وحرّاس الدرج والسقوف.
 *    **لا نسخةَ منطقٍ ماليّ ثانية** — الاختصارُ في الحوكمة لا في المحاسبة.
 */
export async function returnSaleAsOwner(
  input: ReturnSaleInput & { ownerReason: string },
  actor: Actor,
) {
  const reason = input.ownerReason.trim().replace(/\s+/g, " ");
  if (reason.length < 3 || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تنفيذ المرتجع الفوريّ",
        why: `سبب المرتجع إلزاميّ للمالك ويقع بين 3 و500 محرف — الوارد ${reason.length} محرفاً؛ وهو ما يقوم مقام اعتماد الشخص الثاني في هذا المسار`,
        doThis:
          "اكتب السبب في سطرٍ واحد يذكر الصنف والعلّة (مثل «عيب طباعة في 20 دفتر»)، أو مرّر المرتجع بمسار الطلب والاعتماد المعتاد",
      }),
    });
  }
  const { ownerReason: _, ...restInput } = input;
  const coreInput: ReturnSaleInput = {
    ...restInput,
    operatorReason: reason,
  };
  return withTx(async (tx) => {
    const [owner] = await tx
      .select({
        id: users.id,
        isActive: users.isActive,
        isOwner: users.isOwner,
      })
      .from(users)
      .where(eq(users.id, actor.userId))
      .for("share")
      .limit(1);
    if (!owner?.isActive || !owner.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر تنفيذ المرتجع الفوريّ",
          why: !owner
            ? "المرتجع الفوريّ محصورٌ بحساب مالكٍ نشط، وحسابك لم يعد موجوداً في سجلّ المستخدمين"
            : !owner.isActive
              ? "المرتجع الفوريّ محصورٌ بحساب مالكٍ نشط، وحسابك موقوف الآن"
              : "المرتجع الفوريّ محصورٌ بحساب مالكٍ نشط، وحسابك ليس عليه صفة المالك — وهي التي تُغني عن اعتماد الشخص الثاني",
          doThis:
            "سجّل المرتجع من شاشة المرتجعات بمسار الطلب والاعتماد ليعتمده المالك؛ وإن كنت المالك فراجع صفحة المستخدمين للتأكّد من تفعيل حسابك وصفته",
        }),
      });
    }

    // Idempotency: إعادة تشغيل مرتجع مُلتزم سابقاً لا تتعطّل بالطلبات المعلّقة
    if (coreInput.clientRequestId) {
      const { directExecution: _de, ...coreWithoutDirect } =
        coreInput as ReturnSaleInput & { directExecution?: boolean };
      const replayCandidates: ReturnSaleInput[] = [
        coreInput,
        { ...coreWithoutDirect, directExecution: true } as ReturnSaleInput,
        coreWithoutDirect,
      ];
      let lastConflict: unknown = null;
      for (const candidate of replayCandidates) {
        try {
          const existingRefId = await checkIdempotency(
            tx,
            "sale.return",
            candidate.clientRequestId,
            idempotencyHash(candidate),
          );
          if (existingRefId == null) {
            lastConflict = null;
            break;
          }
          return await returnSaleInTx(tx, candidate, actor);
        } catch (err) {
          if (err instanceof TRPCError && err.code === "CONFLICT") {
            lastConflict = err;
            continue;
          }
          throw err;
        }
      }
      if (lastConflict) throw lastConflict;
    }

    const [pendingControl] = await tx
      .select({ id: salesControlRequests.id })
      .from(salesControlRequests)
      .where(
        and(
          eq(salesControlRequests.invoiceId, coreInput.invoiceId),
          eq(salesControlRequests.status, "PENDING"),
        ),
      )
      .for("update")
      .limit(1);
    const [pendingLegacy] = await tx
      .select({ id: returnRequests.id })
      .from(returnRequests)
      .where(
        and(
          eq(returnRequests.invoiceId, coreInput.invoiceId),
          eq(returnRequests.status, "PENDING_APPROVAL"),
        ),
      )
      .for("update")
      .limit(1);

    if (pendingControl || pendingLegacy) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "توجد معاملة رقابية معلّقة على هذه الفاتورة",
          why: "لا يمكن تنفيذ مرتجع مباشر لفاتورة تخضع لطلب معلّق ينتظر الاعتماد أو المراجعة",
          doThis:
            "احسم الطلب المعلّق أولاً بالاعتماد أو الرفض أو السحب قبل محاولة التنفيذ المباشر",
        }),
      });
    }

    return returnSaleInTx(tx, coreInput, actor);
  });
}

/**
 * ⭐ **مسارُ التنفيذ المباشر الذريّ** (مالك، إداريّ، أو كاشير بوردية مفتوحة).
 *
 *  ① يُحقّق من الفاعل وصلاحيته وحالته النشطة في سجلّ المستخدمين داخل المعاملة.
 *  ② سببٌ إلزاميّ (٣ أحرف فأكثر) يُخزَّن في `notes` القيد الرقابي للتوثيق المالي.
 *  ③ يُنفّذ الأثر فوراً عبر `returnSaleInTx`: عودة البضاعة، تسوية الدرج/الخزينة، عكس القيود والذمم.
 */
export async function returnSaleDirect(
  input: ReturnSaleInput & { operatorReason: string },
  actor: Actor & { role?: string; isOwner?: boolean },
) {
  const reason = input.operatorReason.trim().replace(/\s+/g, " ");
  if (reason.length < 3 || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تنفيذ المرتجع المباشر",
        why: `سبب المرتجع إلزاميّ ويقع بين 3 و500 محرف — الوارد ${reason.length} محرفاً؛ وهو ما يقوم مقام التوثيق الرقابي للتنفيذ المباشر`,
        doThis:
          "اكتب السبب في سطرٍ واحد يذكر الصنف والعلّة (مثل «عيب مصنعي في الغلاف»)",
      }),
    });
  }

  const coreInput: ReturnSaleInput = {
    ...input,
    operatorReason: reason,
  };

  return retryOnDeadlock(() =>
    withTx(async (tx) => {
      // 1. استكشاف المعرّف المخصّص دون قفل لتحديد ترتيب القفل المتّسق (roles -> users) ومنع الجمود مع updateRole
      const [probe] = await tx
        .select({ customRoleId: users.customRoleId })
        .from(users)
        .where(eq(users.id, actor.userId))
        .limit(1);

      // 2. قفل جدول الأدوار أولاً (إن وجد دور مخصّص) بحماية FOR SHARE
      let customRoleRow: {
        key: string;
        baseRole: string;
        isActive: boolean;
        permissions: unknown;
        atomicPermissions: unknown;
        operationalCaps: unknown;
        operationPolicy: unknown;
      } | null = null;
      if (probe?.customRoleId != null) {
        const [rRow] = await tx
          .select({
            key: roles.key,
            baseRole: roles.baseRole,
            isActive: roles.isActive,
            permissions: roles.permissions,
            atomicPermissions: roles.atomicPermissions,
            operationalCaps: roles.operationalCaps,
            operationPolicy: roles.operationPolicy,
          })
          .from(roles)
          .where(eq(roles.id, probe.customRoleId))
          .for("share")
          .limit(1);
        if (rRow) {
          customRoleRow = {
            key: rRow.key,
            baseRole: rRow.baseRole,
            isActive: Boolean(rRow.isActive),
            permissions: rRow.permissions,
            atomicPermissions: rRow.atomicPermissions,
            operationalCaps: rRow.operationalCaps,
            operationPolicy: rRow.operationPolicy,
          };
        }
      }

      // 3. قفل جدول المستخدمين ثانياً بحماية FOR SHARE
      const [userRow] = await tx
        .select({
          id: users.id,
          isActive: users.isActive,
          isOwner: users.isOwner,
          role: users.role,
          customRoleId: users.customRoleId,
          permissionsOverride: users.permissionsOverride,
          atomicPermissions: users.atomicPermissions,
          operationalCaps: users.operationalCaps,
          operationPolicy: users.operationPolicy,
          accessExpiresAt: users.accessExpiresAt,
          branchId: users.branchId,
        })
        .from(users)
        .where(eq(users.id, actor.userId))
        .for("share")
        .limit(1);

      if (!userRow || !userRow.isActive) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تنفيذ المرتجع المباشر",
            why: !userRow
              ? "المستخدم غير موجود في سجلّ المستخدمين"
              : "حساب المستخدم معطّل حالياً",
            doThis: "تأكد من تفعيل الحساب لدى مسؤول النظام",
          }),
        });
      }

      // تغيّر الإسناد يستدعي إعادة الطلب؛ قفل دور جديد بعد المستخدم يعكس ترتيب roles -> users.
      if (userRow.customRoleId !== probe?.customRoleId) {
        throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
          what: "تغيّر دور الحساب أثناء تنفيذ المرتجع",
          why: "الإدارة حدّثت إسناد الدور قبل تثبيت صلاحية العملية",
          doThis: "حدّث الصفحة وأعد تنفيذ المرتجع بصلاحيات الدور الجديد",
        }) });
      }

      let effectiveRole = userRow.role;
      const basePermissions =
        ROLE_TEMPLATES[effectiveRole as RoleKey] ?? ROLE_TEMPLATES.user;
      let effectivePermissions = applyPermissionOverrides(
        basePermissions,
        userRow.permissionsOverride as PermissionMap | null,
      );

      if (userRow.customRoleId != null && customRoleRow) {
        if (customRoleRow.isActive) {
          effectiveRole = customRoleRow.baseRole as RoleKey;
          const roleBasePermissions =
            ROLE_TEMPLATES[effectiveRole as RoleKey] ?? ROLE_TEMPLATES.user;
          const rolePermissions = applyPermissionOverrides(
            roleBasePermissions,
            customRoleRow.permissions as PermissionMap | null,
          );
          effectivePermissions = applyPermissionOverrides(
            rolePermissions,
            userRow.permissionsOverride as PermissionMap | null,
          );
        } else {
          effectiveRole = "user";
          effectivePermissions = ROLE_TEMPLATES.user;
        }
      }

      const resolvedAtomic = resolveAtomicPermissions(
        effectiveRole as RoleKey,
        (customRoleRow?.atomicPermissions as AtomicPermissionsMap | null) ?? null,
        (userRow.atomicPermissions as AtomicPermissionsMap | null) ?? null,
      );
      const userOverride = userRow.permissionsOverride as PermissionMap | null;
      const fallbackCapRole =
        effectivePermissions.workorders === "FULL" &&
        effectivePermissions.sales !== "FULL" &&
        (effectiveRole === "cashier" ||
          effectiveRole === "print_operator" ||
          effectiveRole === "user")
          ? "reception_clerk"
          : effectiveRole === "print_operator" || effectiveRole === "user"
            ? effectivePermissions.pos === "FULL" ||
                effectivePermissions.sales === "FULL"
              ? "cashier"
              : effectiveRole
            : effectiveRole;
      const currentAuthority = await loadCurrentOperationalAuthorityTx(
        tx,
        actor.userId,
      );
      const resolvedCaps = currentAuthority.isOwner
        ? currentAuthority.caps
        : fallbackCapRole !== effectiveRole && userRow.customRoleId == null
          ? resolveOperationalCaps(
              fallbackCapRole,
              null,
              (userRow.operationalCaps as OperationalCaps | null) ?? null,
              fallbackCapRole,
            )
          : currentAuthority.caps;

      const isOwner = Boolean(userRow.isOwner);
      const isAdmin = effectiveRole === "admin";
      const hasSalesFull = effectivePermissions.sales === "FULL";

      const explicitAtomicGrant =
        (userRow.atomicPermissions as AtomicPermissionsMap | null)?.[
          "pos.return.create"
        ] === true ||
        (userRow.atomicPermissions as AtomicPermissionsMap | null)?.[
          "pos.return.approve"
        ] === true ||
        (customRoleRow?.atomicPermissions as AtomicPermissionsMap | null)?.[
          "pos.return.create"
        ] === true ||
        (customRoleRow?.atomicPermissions as AtomicPermissionsMap | null)?.[
          "pos.return.approve"
        ] === true;

      const explicitAtomicRevoke =
        (userRow.atomicPermissions as AtomicPermissionsMap | null)?.[
          "pos.return.create"
        ] === false ||
        (customRoleRow?.atomicPermissions as AtomicPermissionsMap | null)?.[
          "pos.return.create"
        ] === false;

      const isCashierRole = [
        "manager",
        "cashier",
        "retail_cashier",
        "print_cashier",
        "reception_clerk",
        "sales_rep",
      ].includes(effectiveRole);

      const roleOverride =
        (customRoleRow?.permissions as PermissionMap | null) ?? null;
      const explicitUserSalesDenied =
        userOverride?.sales === "NONE" &&
        userOverride?.workorders !== "FULL" &&
        userOverride?.pos !== "FULL";
      const explicitRoleSalesDenied =
        roleOverride?.sales === "NONE" &&
        roleOverride?.workorders !== "FULL" &&
        roleOverride?.pos !== "FULL" &&
        userOverride?.workorders !== "FULL" &&
        userOverride?.pos !== "FULL";
      const hasReceptionFull =
        !explicitUserSalesDenied &&
        !explicitRoleSalesDenied &&
        (effectiveRole === "print_operator" ||
          effectiveRole === "user" ||
          effectiveRole === "cashier" ||
          customRoleRow?.key === "reception_clerk") &&
        effectivePermissions.workorders === "FULL";
      const hasExplicitPrintPosFull =
        !explicitUserSalesDenied &&
        !explicitRoleSalesDenied &&
        (effectiveRole === "print_operator" ||
          effectiveRole === "user" ||
          effectiveRole === "cashier" ||
          customRoleRow?.key === "print_cashier") &&
        effectivePermissions.pos === "FULL";

      const legacyAuthorized =
        isOwner ||
        isAdmin ||
        (!explicitAtomicRevoke &&
          (explicitAtomicGrant ||
            hasReceptionFull ||
            hasExplicitPrintPosFull ||
            (effectivePermissions.sales !== "NONE" &&
              isCashierRole &&
              hasSalesFull)));

      const currentOperationUser = storedOperationUser(userRow, customRoleRow);
      const canonicalAuthorized = canonicalOperationAllowed(
        currentOperationUser, "returns.create",
      );
      // The canonical grant is the exact operation authority. This matters for
      // reception/print presets whose broad sales module intentionally remains
      // hidden. A direct user-level sales denial remains authoritative unless
      // the user is explicitly granted reception or POS FULL in overrides.
      const isAuthorized =
        !isOwner && !isAdmin && explicitUserSalesDenied
          ? false
          : canonicalAuthorized ?? legacyAuthorized;

      if (
        !isOwner &&
        !isAdmin &&
        Number(actor.branchId) !== Number(userRow.branchId)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تغيّر فرع الحساب أثناء تنفيذ المرتجع",
            why: "فرع الطلب المفتوح يختلف عن الفرع المسند حالياً للحساب",
            doThis: "حدّث الصفحة وأعد تنفيذ المرتجع من فرعك الحالي",
          }),
        });
      }

      if (!isAuthorized) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تنفيذ المرتجع المباشر",
            why: `دورك الحالي (${effectiveRole}) أو صلاحياتك الفعّالة لا تملك صلاحية تنفيذ المرتجع المباشر`,
            doThis:
              "يجب أن تكون مالكاً، أو تملك صلاحية المبيعات الكاملة (sales: FULL)، أو صلاحية المرتجع المباشر (pos.return.create) لتنفيذ المرتجع",
          }),
        });
      }

      // Every non-privileged delegate is subject to the same transaction
      // limits. A sparse canonical grant must never turn a sales representative
      // or another custom delegate into an unlimited direct-refund actor.
      const currentApprovalAllowed = isOwner || (
        storedCanonicalOperationAllowed(currentOperationUser, "salesControl.approve") ??
        moduleAccessAllowed(
          currentOperationUser.role,
          currentOperationUser.permissionsOverride as PermissionMap | null,
          "sales",
          "FULL",
          ["manager", "admin"],
        )
      );
      const requiresOperationalLimits = !currentApprovalAllowed;
      const effectiveReturnActorRole = requiresOperationalLimits
        ? "cashier"
        : effectiveRole;

      // Idempotency: إعادة تشغيل مرتجع مُلتزم سابقاً لا تشترط بقاء الوردية مفتوحة
      if (coreInput.clientRequestId) {
        const fingerprint = idempotencyHash(coreInput);
        const existingRefId = await checkIdempotency(
          tx,
          "sale.return",
          coreInput.clientRequestId,
          fingerprint,
        );
        if (existingRefId != null) {
          return returnSaleInTx(tx, coreInput, {
            userId: actor.userId,
            branchId: actor.branchId,
            role: effectiveReturnActorRole,
          });
        }
      }

      let requireUnpaidSource = false;
      if (requiresOperationalLimits) {
        const directRefund = coreInput.resolution ?? coreInput.refund;
        const needsCashShift = directRefund?.method === "CASH" && money(directRefund.amount).gt(0);
        const [invRow] = await tx
          .select({
            branchId: invoices.branchId,
            invoiceDate: invoices.invoiceDate,
            paymentMethod: invoices.paymentMethod,
            paidAmount: invoices.paidAmount,
            createdBy: invoices.createdBy,
            workOrderCreatedBy: workOrders.createdBy,
          })
          .from(invoices)
          .leftJoin(workOrders, eq(workOrders.invoiceId, invoices.id))
          .where(eq(invoices.id, coreInput.invoiceId))
          .limit(1);

        const targetBranchId = invRow?.branchId ?? actor.branchId;
        if (needsCashShift && directRefund?.cashBucket === "TREASURY") {
          throw new OperationalApprovalRequiredError({
            result: "APPROVAL_REQUIRED",
            reason: "الصرف المباشر من خزينة الفرع يتطلب اعتماد المدير",
            approvalOperation: "salesControl.requestReturn",
          });
        }
        let openShiftId: number | null = null;
        if (needsCashShift) {
          if (directRefund?.shiftId != null) {
            const [selectedShift] = await tx
              .select({
                id: shifts.id,
                userId: shifts.userId,
                branchId: shifts.branchId,
                status: shifts.status,
              })
              .from(shifts)
              .where(eq(shifts.id, Number(directRefund.shiftId)))
              .limit(1);
            if (
              selectedShift != null &&
              Number(selectedShift.branchId) === Number(targetBranchId) &&
              Number(selectedShift.userId) !== Number(actor.userId)
            ) {
              throw new TRPCError({
                code: "FORBIDDEN",
                message: appErrorMessage({
                  what: "تعذّر صرف الاسترداد النقدي من درج وردية أخرى",
                  why: "كاشير الصرف مقيّد بدرج ورديته المفتوحة ولا يمكنه صرف النقد من درج كاشير آخر",
                  doThis:
                    "اختر درج ورديتك المفتوحة الخاصة بك لصرف الاسترداد النقدي",
                }),
              });
            }
            if (
              selectedShift != null &&
              selectedShift.status === "OPEN" &&
              Number(selectedShift.userId) === Number(actor.userId) &&
              Number(selectedShift.branchId) === Number(targetBranchId)
            ) {
              openShiftId = Number(selectedShift.id);
            }
          } else {
            const preferredShiftType =
              hasReceptionFull && !hasSalesFull
                ? "RECEPTION"
                : hasExplicitPrintPosFull && !hasSalesFull
                  ? "PRINT_SERVICES"
                  : "RETAIL";
            openShiftId = await openShiftIdTx(
              tx,
              actor.userId,
              targetBranchId,
              preferredShiftType,
            );
          }
        }
        if (needsCashShift && !openShiftId) {
          throw new OperationalApprovalRequiredError({
            result: "APPROVAL_REQUIRED",
            reason: "الرد النقدي ليس من وردية مفتوحة تخص منفذ المرتجع",
            approvalOperation: "salesControl.requestReturn",
          });
        }

        let drawerHasFunds = true;
        if (needsCashShift && openShiftId != null) {
          const lockedDrawer = await lockCashSourceForUpdate(tx, {
            branchId: Number(targetBranchId),
            cashBucket: "DRAWER",
            shiftId: openShiftId,
          });
          drawerHasFunds = (await computeDrawerCashBalance(
            tx,
            openShiftId,
            lockedDrawer.openingBalance ?? "0",
          )).gte(money(directRefund?.amount ?? "0"));
        }

        if (!invRow || actor.branchId == null || Number(invRow.branchId) !== Number(actor.branchId)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذر تنفيذ المرتجع المباشر",
              why: "الفاتورة تنتمي إلى فرع آخر غير فرعك المسند",
              doThis: "نفذ المرتجع من الفرع المصدر أو أحله إلى مدير مخول",
            }),
          });
        }
        const lockedRefundCaps = await loadRefundCaps(tx, coreInput.invoiceId, {
          lock: true,
          includeExtraCharges: Boolean(coreInput.extraChargeLines?.length),
        });
        const originalPaymentMethods = Array.from(lockedRefundCaps.netByMethod.entries())
          .filter(([, amount]) => amount.gt(0))
          .map(([method]) => method);
        const originalPaymentAmounts = Object.fromEntries(
          Array.from(lockedRefundCaps.netByMethod.entries())
            .filter(([, amount]) => amount.gt(0))
            .map(([method, amount]) => [method, amount.toFixed(2)]),
        );
        const sourcePaidAmount = Decimal.max(
          money(invRow.paidAmount), lockedRefundCaps.pool,
          lockedRefundCaps.unremittedDeliveryCustody,
        );
        const operationalContext = {
          operationAllowed: isAuthorized,
          sameBranch: Number(invRow.branchId) === Number(actor.branchId),
          ownsTransaction: Number(invRow.createdBy) === Number(actor.userId),
          cashSourceReady: !needsCashShift || openShiftId != null,
          sameOpenShift: !needsCashShift || (
            openShiftId != null &&
            (lockedRefundCaps.cashNetByShift.get(Number(openShiftId)) ?? money(0))
              .gte(money(directRefund?.amount ?? "0"))
          ),
          sameBusinessDay: invRow.invoiceDate.toISOString().slice(0, 10) === todayUtcDate(),
          accountingPeriodOpen: true,
          hasDownstreamEffects: false,
          hasSourceDocument: true,
          refundAmountIqd: directRefund?.amount ?? "0.00",
          sourcePaidAmountIqd: sourcePaidAmount.toFixed(2),
          maxRefundAmountIqd: resolvedCaps.maxRefundAmountIqd,
          refundMethod:
            directRefund?.method ??
            (invRow.paymentMethod && invRow.paymentMethod !== "MIXED"
              ? invRow.paymentMethod
              : (originalPaymentMethods[0] ?? "CASH")),
          originalPaymentMethods,
          originalPaymentAmounts,
          drawerHasFunds,
          approvalOperation: "salesControl.requestReturn",
        };
        const decision = evaluateRefundOperationalDecision(operationalContext);
        if (decision.result === "APPROVAL_REQUIRED")
          throw new OperationalApprovalRequiredError(decision);
        if (decision.result === "DENY")
          throw new TRPCError({ code: "FORBIDDEN", message: decision.reason });
        requireUnpaidSource = sourcePaidAmount.isZero() && money(directRefund?.amount ?? "0").isZero();
      }

      const [pendingControl] = await tx
        .select({ id: salesControlRequests.id })
        .from(salesControlRequests)
        .where(
          and(
            eq(salesControlRequests.invoiceId, coreInput.invoiceId),
            eq(salesControlRequests.status, "PENDING"),
          ),
        )
        .for("update")
        .limit(1);
      const [pendingLegacy] = await tx
        .select({ id: returnRequests.id })
        .from(returnRequests)
        .where(
          and(
            eq(returnRequests.invoiceId, coreInput.invoiceId),
            eq(returnRequests.status, "PENDING_APPROVAL"),
          ),
        )
        .for("update")
        .limit(1);

      if (pendingControl || pendingLegacy) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "توجد معاملة رقابية معلّقة على هذه الفاتورة",
            why: "لا يمكن تنفيذ مرتجع مباشر لفاتورة تخضع لطلب معلّق ينتظر الاعتماد أو المراجعة",
            doThis:
              "احسم الطلب المعلّق أولاً بالاعتماد أو الرفض أو السحب قبل محاولة التنفيذ المباشر",
          }),
        });
      }

      return returnSaleInTx(tx, coreInput, {
        userId: actor.userId,
        branchId: actor.branchId,
        role: effectiveReturnActorRole,
        operationalCaps: resolvedCaps,
      }, { requireUnpaidSource });
    }),
  );
}

export interface ListSalesReturnsInput {
  customerId?: number;
  branchId?: number;
  invoiceId?: number;
  /** فترة على entryDate (YYYY-MM-DD) — عمود DATE بلا وقت ⇒ gte/lte شاملان مباشرة. */
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

/** قائمة مرتجعات البيع: قيود RETURN ذات invoiceId بلا supplierId (تمييزها عن مرتجعات الشراء). */
export async function listSalesReturns(input: ListSalesReturnsInput = {}) {
  const { getDb } = await import("../db");
  const db = getDb();
  if (!db) return { rows: [], total: 0 };
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const offset = input.offset ?? 0;
  const where = [
    eq(accountingEntries.entryType, "RETURN"),
    // مرتجع البيع: مرتبط بفاتورة ولا مورد له — عكس مرتجع الشراء (supplierId NOT NULL).
    isNull(accountingEntries.supplierId),
    isNotNull(accountingEntries.invoiceId),
  ];
  if (input.customerId)
    where.push(eq(accountingEntries.customerId, input.customerId));
  if (input.branchId)
    where.push(eq(accountingEntries.branchId, input.branchId));
  if (input.invoiceId)
    where.push(eq(accountingEntries.invoiceId, input.invoiceId));
  // entryDate عمود DATE ⇒ نقارن بمنتصف ليل UTC (timezone:"Z") ليطابق ما يُخزَّن فعلياً.
  // localDayStart يُعيد منتصف ليل محلي (+03:00) فيستثني يوم to كاملاً في بيئات غير UTC.
  if (input.from)
    where.push(
      gte(accountingEntries.entryDate, new Date(input.from + "T00:00:00.000Z")),
    );
  if (input.to)
    where.push(
      lte(accountingEntries.entryDate, new Date(input.to + "T00:00:00.000Z")),
    );

  const rows = await db
    .select({
      id: accountingEntries.id,
      entryDate: accountingEntries.entryDate,
      branchId: accountingEntries.branchId,
      invoiceId: accountingEntries.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      customerId: accountingEntries.customerId,
      customerName: customers.name,
      customerPhone: sql<
        string | null
      >`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
      amount: accountingEntries.amount,
      notes: accountingEntries.notes,
      createdAt: accountingEntries.createdAt,
      performedBy: accountingEntries.createdBy,
      performedByName: accountingEntries.createdByNameSnapshot,
    })
    .from(accountingEntries)
    .leftJoin(invoices, eq(accountingEntries.invoiceId, invoices.id))
    .leftJoin(customers, eq(accountingEntries.customerId, customers.id))
    .where(and(...where))
    .orderBy(sql`${accountingEntries.id} DESC`)
    .limit(limit)
    .offset(offset);

  const totalRow = await db
    .select({ c: sql<number>`COUNT(*)` })
    .from(accountingEntries)
    .where(and(...where));

  return { rows, total: Number(totalRow[0]?.c ?? 0) };
}

/**
 * تسجيل إيصال صرف نقدي لمرتجع مبيعات فوري من سلة المرتجعات الموحدة
 * يربط النقد الخارج بدرج الوردية المفتوحة بالفرع لضبط Z-report والتسوية اليومية
 */
export async function recordSalesReturnCartReceipt(
  tx: Tx,
  params: {
    branchId: number;
    shiftId: number;
    amount: Decimal;
    returnNumber: string;
    customerName: string;
    customerId?: number | null;
    invoiceId?: number | null;
    userId: number;
  },
): Promise<number> {
  const [insReceipt] = await tx.insert(receipts).values({
    branchId: params.branchId,
    shiftId: params.shiftId,
    invoiceId: params.invoiceId ?? null,
    direction: "OUT",
    amount: toDbMoney(params.amount),
    paymentMethod: "CASH",
    cashBucket: "DRAWER",
    partyType: params.customerId ? "CUSTOMER" : "OTHER",
    partyId: params.customerId ?? null,
    description: `استرداد نقدي لمرتجع مبيعات [${params.returnNumber}] للعميل (${params.customerName}) من درج الوردية #${params.shiftId}`,
    createdBy: params.userId,
    status: "COMPLETED",
    approvalStatus: "APPROVED",
  });
  return Number(insReceipt.insertId);
}

/**
 * تسجيل إيصال استرداد بطاقة لمرتجع مبيعات فوري
 */
export async function recordSalesReturnCartCardReceipt(
  tx: Tx,
  params: {
    branchId: number;
    amount: Decimal;
    returnNumber: string;
    customerName: string;
    customerId?: number | null;
    invoiceId?: number | null;
    reference?: string | null;
    userId: number;
  },
): Promise<number> {
  assertNonPhysicalOutReceipt({
    classification: "NON_CASH_METHOD",
    paymentMethod: "CARD",
    cashBucket: null,
    approvalStatus: "APPROVED",
    operation: "استرداد بطاقة لمرتجع مبيعات سلة",
  });
  const [insReceipt] = await tx.insert(receipts).values({
    branchId: params.branchId,
    shiftId: null,
    invoiceId: params.invoiceId ?? null,
    direction: "OUT",
    amount: toDbMoney(params.amount),
    paymentMethod: "CARD",
    cashBucket: null,
    referenceNumber: params.reference?.trim() || null,
    partyType: params.customerId ? "CUSTOMER" : "OTHER",
    partyId: params.customerId ?? null,
    description: `استرداد بطاقة لمرتجع مبيعات [${params.returnNumber}] — ${params.customerName} (مرجع: ${params.reference || "—"})`,
    createdBy: params.userId,
    status: "COMPLETED",
    approvalStatus: "APPROVED",
  });
  return Number(insReceipt.insertId);
}

/**
 * تسجيل إيصال توريد نقدي لمرتجع مشتريات فوري من المورد
 * يربط النقد الوارد بدرج الوردية المفتوحة بالفرع لضبط النقد الفعلي بالدرج
 */
export async function recordPurchaseReturnCartReceipt(
  tx: Tx,
  params: {
    branchId: number;
    shiftId: number;
    amount: Decimal;
    returnNumber: string;
    supplierId: number;
    supplierName: string;
    userId: number;
  },
): Promise<number> {
  const [insReceipt] = await tx.insert(receipts).values({
    branchId: params.branchId,
    shiftId: params.shiftId,
    direction: "IN",
    amount: toDbMoney(params.amount),
    paymentMethod: "CASH",
    cashBucket: "DRAWER",
    partyType: "SUPPLIER",
    partyId: params.supplierId,
    description: `مردود نقدي لمرتجع مشتريات [${params.returnNumber}] من المورد (${params.supplierName}) إلى درج الوردية #${params.shiftId}`,
    createdBy: params.userId,
    status: "COMPLETED",
    approvalStatus: "APPROVED",
  });
  return Number(insReceipt.insertId);
}

/**
 * تسجيل إيصال مردود بحوالة/بطاقة لمرتجع مشتريات فوري من المورد (غير نقديّ).
 * المال يدخل حسابنا المصرفيّ (CARD_BANK) لا الدرج ⇒ `cashBucket=NULL` فلا يمسّ تسوية الوردية
 * ولا `expectedCash` (الثابت المحاسبيّ المحروس). نظيرُ `recordSalesReturnCartCardReceipt` على
 * جانب المشتريات — كان مفقوداً فبقيَ مسار CARD_TRANSFER بلا أثرٍ ماليّ (مردودٌ بلا مسار).
 */
export async function recordPurchaseReturnCartCardReceipt(
  tx: Tx,
  params: {
    branchId: number;
    amount: Decimal;
    returnNumber: string;
    supplierId: number;
    supplierName: string;
    reference?: string | null;
    userId: number;
  },
): Promise<number> {
  assertNonPhysicalOutReceipt({
    classification: "NON_CASH_METHOD",
    paymentMethod: "TRANSFER",
    cashBucket: null,
    approvalStatus: "APPROVED",
    operation: "مردود حوالة لمرتجع مشتريات سلة",
  });
  // receipts.referenceNumber = varchar(100)؛ الراوتر يقبل مرجعاً حتى ١٢٠ ⇒ اقصصه لطول العمود كي
  // لا يُجهَض الإدراج (MySQL صارم) أو يُخزَّن مرجعٌ مبتور صامتاً (متساهل) فتُعجز مطابقة كشف البنك.
  const ref = params.reference?.trim().slice(0, 100) || null;
  const [insReceipt] = await tx.insert(receipts).values({
    branchId: params.branchId,
    shiftId: null,
    direction: "IN",
    amount: toDbMoney(params.amount),
    paymentMethod: "TRANSFER",
    cashBucket: null,
    referenceNumber: ref,
    partyType: "SUPPLIER",
    partyId: params.supplierId,
    description: `مردود حوالة لمرتجع مشتريات [${params.returnNumber}] من المورد (${params.supplierName}) (مرجع: ${ref || "—"})`,
    createdBy: params.userId,
    status: "COMPLETED",
    approvalStatus: "APPROVED",
  });
  return Number(insReceipt.insertId);
}

/**
 * العملية الكاملة لمردود CARD_TRANSFER لمرتجع مشتريات السلة: إيصال قبضٍ (IN) + قيد PAYMENT_IN
 * عاكس. تعيش في الخدمة احتراماً لعقد الطبقات (الراوتر تحقّقٌ واختيارُ إجراءٍ لا منطقُ أعمال)،
 * فتُتاح لأيّ قناةٍ لا للـtRPC وحدها. المال يدخل حساب البنك (CARD_BANK) ويُصافر PAYMENT_IN خفضَ
 * قيد RETURN لِـAP ⇒ صافي AP صفرٌ على الدفتر و currentBalance (reconcileSupplierBalances نظيف).
 */
export async function postPurchaseReturnCartCardRefund(
  tx: Tx,
  params: {
    branchId: number;
    amount: Decimal;
    returnNumber: string;
    supplierId: number;
    supplierName: string;
    reference?: string | null;
    userId: number;
    userName?: string | null;
  },
): Promise<number> {
  const receiptId = await recordPurchaseReturnCartCardReceipt(tx, params);
  const source = {
    roleDebits: { CARD_BANK: params.amount },
    roleCredits: { AP: params.amount },
  };
  await postEntry(tx, {
    entryType: "PAYMENT_IN",
    branchId: params.branchId,
    supplierId: params.supplierId,
    receiptId,
    amount: params.amount,
    paymentMethod: "TRANSFER",
    notes: `مردود حوالة لمرتجع مشتريات [${params.returnNumber}] — ${params.supplierName}`,
    createdBy: params.userId,
    createdByNameSnapshot: params.userName ?? "مدير",
    postingIntent: createPostingIntent(
      "PAYMENT_IN_SUPPLIER_REFUND",
      "PAYMENT_IN",
      [debitLine("CARD_BANK", params.amount), creditLine("AP", params.amount)],
      source,
    ),
    postingSourceComponents: source,
  });
  return receiptId;
}

async function refundPreDispatchHeldFeeOnFullReturnTx(
  tx: Tx,
  params: {
    invoiceId: number;
    invoiceNumber: string;
    branchId: number;
    reason: string;
  },
  actor: Actor & { role?: string },
  prelockedFeeRefundSource: {
    shiftId: number | null;
    cashBucket: "DRAWER" | "TREASURY";
  } | null,
  prelockError: TRPCError | null,
): Promise<void> {
  const cns = await tx
    .select({
      id: deliveryConsignments.id,
      status: deliveryConsignments.status,
      feeSettledAt: deliveryConsignments.feeSettledAt,
    })
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.invoiceId, params.invoiceId))
    .for("update");
  const hasActiveConsignment = cns.some(
    (c) => !["CANCELLED", "RETURNED"].includes(c.status),
  );
  if (hasActiveConsignment) return;
  if (cns.some((c) => c.feeSettledAt != null)) return;
  const cnIds = cns.map((c) => Number(c.id));
  if (cnIds.length > 0) {
    const memberships = await tx
      .select({ leaderConsignmentId: deliveryShipmentMembers.leaderConsignmentId })
      .from(deliveryShipmentMembers)
      .where(inArray(deliveryShipmentMembers.consignmentId, cnIds))
      .for("share");
    const leaderIds = Array.from(
      new Set(memberships.map((m) => Number(m.leaderConsignmentId))),
    );
    if (leaderIds.length > 0) {
      const siblingConsignments = await tx
        .select({
          id: deliveryConsignments.id,
          status: deliveryConsignments.status,
        })
        .from(deliveryShipmentMembers)
        .innerJoin(
          deliveryConsignments,
          eq(deliveryConsignments.id, deliveryShipmentMembers.consignmentId),
        )
        .where(inArray(deliveryShipmentMembers.leaderConsignmentId, leaderIds))
        .for("share");
      if (
        siblingConsignments.some(
          (s) => !["CANCELLED", "RETURNED"].includes(s.status),
        )
      ) {
        return;
      }
    }
  }

  const woRows = await tx
    .select({ id: workOrders.id })
    .from(workOrders)
    .where(eq(workOrders.invoiceId, params.invoiceId))
    .orderBy(asc(workOrders.id));
  const woIds = woRows.map((w) => Number(w.id));
  const feeRefs = [
    `DLV-FEE-INV-${params.invoiceId}`,
    ...woIds.map((id) => `DLV-FEE-WO-${id}`),
  ];
  const heldRows = await tx
    .select({
      direction: receipts.direction,
      amount: receipts.amount,
      paymentMethod: receipts.paymentMethod,
      workOrderId: receipts.workOrderId,
    })
    .from(receipts)
    .where(
      and(
        woIds.length === 0
          ? eq(receipts.invoiceId, params.invoiceId)
          : or(
              eq(receipts.invoiceId, params.invoiceId),
              inArray(receipts.workOrderId, woIds),
            ),
        or(
          inArray(receipts.referenceNumber, feeRefs),
          sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD')`,
        ),
        inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
        eq(receipts.approvalStatus, "APPROVED"),
      ),
    )
    .for("update");
  let totalNet = money(0);
  let cashNet = money(0);
  const netByWoId = new Map<number, Decimal>();
  for (const r of heldRows) {
    const amt = money(r.amount);
    const signed = r.direction === "IN" ? amt : amt.neg();
    totalNet = totalNet.plus(signed);
    if (r.paymentMethod === "CASH") cashNet = cashNet.plus(signed);
    if (r.workOrderId != null) {
      const wid = Number(r.workOrderId);
      netByWoId.set(wid, round2((netByWoId.get(wid) ?? money(0)).plus(signed)));
    }
  }
  totalNet = round2(totalNet);
  cashNet = round2(Decimal.max(0, cashNet));
  if (totalNet.lte(0)) return;

  const activeWoIds = Array.from(netByWoId.entries())
    .filter(([, net]) => net.gt(0))
    .map(([wid]) => wid)
    .sort((a, b) => a - b);
  const targetWoIds: Array<number | undefined> =
    activeWoIds.length > 0 ? activeWoIds : [woIds[0]];

  for (const workOrderId of targetWoIds) {
    await assertNoPendingHeldFeeRefundTx(tx, {
      invoiceId: params.invoiceId,
      ...(workOrderId == null ? {} : { workOrderId }),
    });
  }

  if (cashNet.gt(0) && prelockedFeeRefundSource == null) {
    if (prelockError) throw prelockError;
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "يلزم درج وردية مفتوحة لرد أمانة أجرة التوصيل",
        why: `توجد أمانة أجرة توصيل نقدية (${cashNet.toFixed(2)} د.ع) على الفاتورة المرتجعة بالكامل`,
        doThis: "افتح ورديتك وحدّدها عند تنفيذ المرتجع لرد الأمانة للزبون",
      }),
    });
  }

  await refundHeldInvoiceFeeTx(
    tx,
    {
      invoiceId: params.invoiceId,
      ...(activeWoIds.length === 1 ? { workOrderId: activeWoIds[0] } : {}),
      ...(woIds.length > 0 ? { workOrderIds: woIds } : {}),
      branchId: params.branchId,
      consignmentNumber: params.invoiceNumber,
      sourceNumber: params.invoiceNumber,
      reason: params.reason,
    },
    {
      userId: actor.userId,
      branchId: params.branchId,
      role: actor.role ?? "cashier",
    },
    prelockedFeeRefundSource,
  );
}
