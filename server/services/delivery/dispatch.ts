import { recordCreditCollectionChoiceTx } from "./creditCollectionTerms";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import { loadWorkOrderDepositReceiptSet } from "../workOrder/depositReceiptSet";
import { mixedAwarePaymentMethod } from "../sale/payment";
import {
  appliedCollectionsForWorkOrder,
  linkSoleTargetCollectionsToInvoice,
} from "../deposits";
// التحوّلات (محاسبة العهدة) — ترتيب أقفال موحّد لمنع الجمود: الإرسالية → الجهة → الفاتورة → الوردية.
//
// READY → DELIVERED + إرسالية: فاتورة عميل + SALE + عهدة COD على الجهة (D3).
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { validateDeliveryDriverTx } from "./driverValidation";
import {
  assertNoPendingHeldFeeRefundTx,
  prelockDeliveryFeeTenderTx,
  recordDeliveryFeeHeldInTx,
  type DeliveryFeeTender,
  type PrelockedDeliveryFeeTender,
} from "./feeHeld";
import { autoOffsetShopDeliveryFeeOnDispatchTx } from "./shopFeeAutoOffset";
import { appErrorMessage } from "@shared/errors";
import { and, asc, desc, eq, inArray, isNull, notLike, or, sql } from "drizzle-orm";
import {
  customers,
  deliveryConsignments,
  deliveryEvents,
  deliveryParties,
  invoiceItems,
  invoices,
  productVariants,
  products,
  receipts,
  shifts as shiftsTable,
  workOrderEvents,
  workOrders,
} from "../../../drizzle/schema";
import { fulfillmentCharges } from "../../../drizzle/fulfillmentSchema";
import { extractInsertId } from "../../lib/insertId";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import {
  adjustCustomerBalance,
  computeInvoiceStatus,
  postEntry,
} from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { isDeadInvoiceStatus, invoiceStatusLabel } from "@shared/invoiceStatus";
import { nextInvoiceNumber } from "../numbering";
import { openShiftIdTx } from "../shiftService";
import { withTx } from "../tx";
import type { Tx } from "../../db";
import { nextConsignmentNumber } from "./numbering";
import {
  resolveEffectiveGovernorate,
  resolveGovernorateTariffFeeTx,
} from "./dispatchInvoice";
import { assertFloatLimitTx, assertNoStaleOpenParcelsTx } from "./parties";
import { assertSiblingsReady } from "../workOrder/siblings";
import type { DeliveryTxActor } from "./types";
import { userNameSnapshot } from "../userSnapshot";
import {
  appendDeliveryEvent,
  appendDeliveryLedgerEntry,
  assertConsignmentStatusTransition,
} from "./lifecycle";
import { deliveryWorkOrderSaleIntent } from "./posting";
import {
  materializeWorkOrderInvoiceItemsInTx,
  repairWorkOrderBaseUnitSnapshotInTx,
} from "../workOrder/materializeInvoiceItems";
import {
  buildWorkOrderAttributionPlan,
  recordInvoiceAttributionsInTx,
} from "../commissions/attribution";
import { getCommissionAttributionPolicy } from "../commissions/policies";
import {
  workOrderInvoiceSourceId,
  resolveDeliveryInvoiceNumber,
  resolveConsignmentNumber,
} from "../workOrder/helpers";
import {
  assertExternalTrackingRefAvailable,
  normalizeExternalTrackingRef,
  requireExternalTrackingRef,
  rethrowExternalTrackingRefDuplicate,
} from "./trackingRefPolicy";
import {
  assertBaseProductUnitBinding,
  requireWorkOrderBaseSnapshot,
} from "../workOrder/baseInventorySnapshot";
import { publishRealtimeEvent } from "../../realtime";
import { REALTIME_EVENT_TYPES } from "@shared/realtimeEvents";
import { initializeConsignmentCustodyTx } from "./custody";
import { createShipmentDispatchDocumentSnapshotsTx } from "./documentSnapshots";

// ═══════════════════════════ التحوّلات (محاسبة العهدة) ═══════════════════════════
// ترتيب أقفال موحّد لمنع الجمود: الإرسالية → الجهة → الفاتورة → الوردية.

/** READY → DELIVERED + إرسالية: فاتورة عميل + SALE + عهدة COD على الجهة (D3). */
export interface DispatchInput {
  workOrderId: number;
  partyId: number;
  collectCreditOnDelivery?: boolean;
  deliveryFee?: string | null;
  recipientName?: string | null;
  recipientPhone?: string | null;
  deliveryAddress?: string | null;
  governorate?: string | null;
  clientRequestId?: string | null;
  assignedUserId?: number | null;
  /** إقرارُ إرسال جزءٍ من طلبٍ إخوتُه لم يجهزوا — يفشل مغلقاً بدونه (ش٥). */
  partialDispatchConfirmed?: boolean;
  /** رقم التتبع / المرجع الخارجي — إلزامي عند الإسناد إلى شركة توصيل. */
  externalTrackingRef?: string | null;
  /** ملاحظات التوصيل للمندوب أو شركة الشحن. */
  notes?: string | null;
  /** موافقة صريحة على تحمّل المكتبة فرق أجرة التوصيل حين تزيد أجرة الجهة عن أمانة الاستقبال. */
  absorbHeldFeeDifferenceByShop?: boolean;
  /** مَن يقبض الأجرة عند الإسناد (COURIER افتراضاً أو COUNTER/SHOP). */
  feeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  /** وسيلة تحصيل الأمانة ذرّياً عند اختيار COUNTER. */
  deliveryFeeTender?: DeliveryFeeTender | null;
}

function reopenedConsignmentSourceId(wo: {
  id: number | string;
  version: number | string;
}): number {
  const id = Number(wo.id);
  const version = Number(wo.version);
  const paired = id * 1_000_000 + version;
  if (
    !Number.isSafeInteger(paired) ||
    id <= 0 ||
    version <= 0 ||
    version >= 1_000_000
  ) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "تعذّر اشتقاق نسخة مصدر الإرسالية",
    });
  }
  // المصادر التاريخية هي id موجب؛ النسخ السالبة لا تصطدم بها ولا تغيّر معنى الصف القديم.
  return -paired;
}

export async function dispatchToDelivery(
  input: DispatchInput,
  actor: DeliveryTxActor,
) {
  try {
    const result = await withTx((tx) =>
      dispatchToDeliveryInTx(tx, input, actor),
    );
    publishRealtimeEvent(
      REALTIME_EVENT_TYPES.DELIVERY_DISPATCHED,
      {
        deliveryId: result.consignmentId,
        invoiceId: result.invoiceId,
        orderId: input.workOrderId,
        trackingNumber: result.consignmentNumber,
        driverId: input.assignedUserId ?? input.partyId,
        branchId: result.branchId,
      },
      { branchId: result.branchId },
    );
    const { branchId, ...ret } = result;
    return ret;
  } catch (error) {
    rethrowExternalTrackingRefDuplicate(
      error,
      normalizeExternalTrackingRef(input.externalTrackingRef) ?? "",
    );
  }
}

export interface PreparedWorkOrderDeliveryInvoice {
  invoiceId: number;
  invoiceNumber: string;
}
export interface WorkOrderDispatchResult extends PreparedWorkOrderDeliveryInvoice {
  consignmentId: number;
  consignmentNumber: string;
  codAmount: string;
  deliveryFee: string;
  collectedFee?: string;
  feeReceiptId?: number | null;
  branchId: number;
  idempotentReplay?: boolean;
}

export function dispatchToDeliveryInTx(
  tx: Tx,
  input: DispatchInput,
  actor: DeliveryTxActor,
): Promise<WorkOrderDispatchResult> {
  return runWorkOrderDispatchTx(tx, input, actor, false);
}

export async function prepareWorkOrderDeliveryInvoiceInTx(
  tx: Tx,
  input: {
    workOrderId: number;
    partyId: number;
    requestId: number;
    partialDispatchConfirmed?: boolean;
  },
  actor: DeliveryTxActor,
): Promise<PreparedWorkOrderDeliveryInvoice> {
  const [source] = await tx
    .select({ deliveryCost: workOrders.deliveryCost })
    .from(workOrders)
    .where(eq(workOrders.id, input.workOrderId))
    .for("update")
    .limit(1);
  if (!source)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر تجهيز أمر الشغل للتوصيل",
        why: "أمر الشغل غير موجود",
        doThis:
          "حدّث طلب التجهيز واختر أمر شغل قائماً من الفرع نفسه قبل الإرسال",
      }),
    });
  return runWorkOrderDispatchTx(
    tx,
    {
      workOrderId: input.workOrderId,
      partyId: input.partyId,
      deliveryFee: source.deliveryCost,
      partialDispatchConfirmed: input.partialDispatchConfirmed === true,
    },
    actor,
    true,
  );
}

function runWorkOrderDispatchTx(
  tx: Tx,
  input: DispatchInput,
  actor: DeliveryTxActor,
  prepareOnly: true,
): Promise<PreparedWorkOrderDeliveryInvoice>;
function runWorkOrderDispatchTx(
  tx: Tx,
  input: DispatchInput,
  actor: DeliveryTxActor,
  prepareOnly: false,
): Promise<WorkOrderDispatchResult>;
async function runWorkOrderDispatchTx(
  tx: Tx,
  input: DispatchInput,
  actor: DeliveryTxActor,
  prepareOnly: boolean,
): Promise<PreparedWorkOrderDeliveryInvoice | WorkOrderDispatchResult> {
  const normalizedTrackingRef = normalizeExternalTrackingRef(
    input.externalTrackingRef,
  );
  const payloadHash = idempotencyHash({
    ...(input.collectCreditOnDelivery === true ? { collectCreditOnDelivery: true } : {}),
    ...(input.absorbHeldFeeDifferenceByShop === true ? { absorbHeldFeeDifferenceByShop: true } : {}),
    workOrderId: Number(input.workOrderId),
    partyId: Number(input.partyId),
    deliveryFee:
      input.deliveryFee == null
        ? null
        : toDbMoney(round2(money(input.deliveryFee))),
    recipientName: input.recipientName ?? null,
    recipientPhone: input.recipientPhone ?? null,
    assignedUserId: input.assignedUserId ?? null,
    deliveryAddress: input.deliveryAddress ?? null,
    ...(input.governorate ? { governorate: input.governorate } : {}),
    ...(input.feeCollection ? { feeCollection: input.feeCollection } : {}),
    ...(input.deliveryFeeTender
      ? {
          deliveryFeeTender: {
            method: input.deliveryFeeTender.method,
            shiftId: input.deliveryFeeTender.shiftId ?? null,
            externalPaymentAttemptId:
              input.deliveryFeeTender.externalPaymentAttemptId ?? null,
          },
        }
      : {}),
    externalTrackingRef: normalizedTrackingRef,
  });
  if (input.clientRequestId) {
    const existingId = await checkIdempotency(
      tx,
      "delivery.dispatch",
      input.clientRequestId,
      payloadHash,
    );
    if (existingId != null) {
      const cn = (
        await tx
          .select()
          .from(deliveryConsignments)
          .where(eq(deliveryConsignments.id, existingId))
          .limit(1)
      )[0];
      return {
        consignmentId: existingId,
        branchId: Number(cn?.branchId ?? actor.branchId),
        consignmentNumber: cn?.consignmentNumber ?? "",
        invoiceId: Number(cn?.invoiceId ?? 0),
        invoiceNumber: "",
        codAmount: String(cn?.codAmount ?? "0"),
        deliveryFee: String(cn?.deliveryFee ?? "0"),
        idempotentReplay: true as const,
      };
    }
  }

  let prelockedFeeTender: PrelockedDeliveryFeeTender | null = null;
  let prelockedFeeDelta = money(0);
  if (!prepareOnly && input.deliveryFeeTender != null) {
    const [woPreview] = await tx
      .select({
        id: workOrders.id,
        branchId: workOrders.branchId,
        invoiceId: workOrders.invoiceId,
        deliveryFeeCollection: workOrders.deliveryFeeCollection,
      })
      .from(workOrders)
      .where(eq(workOrders.id, input.workOrderId))
      .limit(1);
    const [invPreview] =
      woPreview?.invoiceId != null
        ? await tx
            .select({
              deliveryFree: invoices.deliveryFree,
              deliveryWaivedAmount: invoices.deliveryWaivedAmount,
              deliveryGovernorate: invoices.deliveryGovernorate,
            })
            .from(invoices)
            .where(eq(invoices.id, Number(woPreview.invoiceId)))
            .limit(1)
        : [undefined];
    const previewCollection = (
      invPreview?.deliveryFree === true && input.feeCollection == null
        ? "SHOP"
        : (input.feeCollection ?? woPreview?.deliveryFeeCollection ?? "COURIER")
    ) as "COURIER" | "COUNTER" | "SHOP";
    if (woPreview && previewCollection === "COUNTER") {
      const [partyPreview] = await tx
        .select({ defaultFee: deliveryParties.defaultFee })
        .from(deliveryParties)
        .where(eq(deliveryParties.id, input.partyId))
        .limit(1);
      const previewFee = round2(
        money(input.deliveryFee ?? partyPreview?.defaultFee ?? "0"),
      );
      const previewHeldRow = (
        await tx
          .select({
            v: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' THEN ${receipts.amount} ELSE -${receipts.amount} END), 0)`,
          })
          .from(receipts)
          .where(
            and(
              woPreview.invoiceId != null
                ? or(
                    and(
                      eq(receipts.workOrderId, Number(woPreview.id)),
                      eq(
                        receipts.referenceNumber,
                        `DLV-FEE-WO-${woPreview.id}`,
                      ),
                    ),
                    and(
                      eq(receipts.invoiceId, Number(woPreview.invoiceId)),
                      eq(
                        receipts.referenceNumber,
                        `DLV-FEE-INV-${woPreview.invoiceId}`,
                      ),
                    ),
                  )
                : and(
                    eq(receipts.workOrderId, Number(woPreview.id)),
                    eq(receipts.referenceNumber, `DLV-FEE-WO-${woPreview.id}`),
                  ),
              eq(receipts.status, "COMPLETED"),
            ),
          )
      )[0];
      const previewHeld = round2(money(previewHeldRow?.v ?? "0"));
      const deltaPreview = round2(previewFee.minus(previewHeld));
      if (deltaPreview.gt(0)) {
        prelockedFeeDelta = deltaPreview;
        prelockedFeeTender = await prelockDeliveryFeeTenderTx(tx, {
          branchId: Number(woPreview.branchId),
          amount: deltaPreview,
          tender: input.deliveryFeeTender,
          actor: {
            ...actor,
            branchId: Number(actor.branchId ?? woPreview.branchId),
          },
          defaultChannel: input.deliveryFeeTender.channel ?? "SALES_COLLECTION",
          preferredShiftType: "RECEPTION",
        });
      }
    }
  }

  const wo = (
    await tx
      .select()
      .from(workOrders)
      .where(eq(workOrders.id, input.workOrderId))
      .for("update")
      .limit(1)
  )[0];
  if (!wo)
    throw new TRPCError({ code: "NOT_FOUND", message: "أمر الشغل غير موجود" });
  // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران الفروع (owner مُطبَّع ⇒ admin)؛
  // المدير صار مقيَّداً بفرعه فيَخضع لفحص المطابقة أدناه (كان `|| manager` يُعفيه).
  const elevated = actor.role === "admin";
  if (
    !elevated &&
    actor.branchId != null &&
    Number(wo.branchId) !== actor.branchId
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "لا يمكنك إرسال أمر فرعٍ آخر",
    });
  }
  if (wo.status !== "READY")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "الأمر ليس جاهزاً للإرسال",
    });
  await assertNoPendingHeldFeeRefundTx(tx, {
    workOrderId: Number(wo.id),
    ...(wo.invoiceId == null ? {} : { invoiceId: Number(wo.invoiceId) }),
  });
  // حارس خادمي مقابل طابور الواجهة: لا يتحول الاستلام المباشر إلى شحنة بسبب
  // رابط قديم أو طلب API يدوي. يحدد موظف خدمة العملاء طريقة التسليم أولاً.
  if (!prepareOnly && !wo.hasDelivery) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "الطلب مضبوط للاستلام المباشر — غيّر طريقة التسليم إلى توصيل أولاً",
    });
  }

  const party = (
    await tx
      .select()
      .from(deliveryParties)
      .where(eq(deliveryParties.id, input.partyId))
      .for("update")
      .limit(1)
  )[0];
  if (!party || !party.isActive)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "جهة التوصيل غير متاحة",
    });
  const externalTrackingRef = prepareOnly
    ? null
    : requireExternalTrackingRef(party.partyType, normalizedTrackingRef);
  if (!prepareOnly)
    await validateDeliveryDriverTx(tx, input, Number(wo.branchId));
  const assignedUserId = input.assignedUserId ?? null;

  if (
    party.branchId != null &&
    Number(party.branchId) !== Number(wo.branchId)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "جهة التوصيل لا تخصّ فرع أمر الشغل",
    });
  }

  const salePrice = money(wo.salePrice);
  const quantity = wo.quantity;
  const materialsCost = round2(money(wo.materialsCost));
  const costTotal = round2(materialsCost.plus(money(wo.laborCost)));
  const depositPaid = round2(money(wo.deposit ?? "0"));
  if (depositPaid.gt(salePrice))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "العربون يتجاوز إجمالي الأمر",
    });
  // ٥/٨ — أجرة التوصيل تمريرٌ لا إيراد (قرار المالك): salePrice بضاعةٌ وخدمةٌ فقط، وcodAmount
  // = **مالُنا** الذي يحصّله المندوب ويورّده. الأجرة رقمٌ موازٍ لا يدخل الفاتورة ولا الإيراد.
  //
  // Codex #854 P1 (٢٨/٨/٢٦) — بتصحيح CI (٢٩/٨/٢٦): احترام wo.paymentMode مع الحفاظ على
  // العقد التاريخيّ. الاختبارات القائمة تُنشئ أوامرَ بـPREPAID الافتراضيّ + deposit جزئيّ +
  // hasDelivery=true وتتوقّع أن يحمل المندوب المتبقّي (السلوك قبل paymentMode enum). فتفريغُ
  // codAmount لـPREPAID كسر ٤ اختبارات (deliveryFeePassthrough + pr495ReviewFixes).
  //
  // الدلالة المصحَّحة (تطابق CLAUDE.md «لا دينار يضيع بصمت»):
  //   • CREDIT بلا اختيار التحصيل مع المندوب ⇒ codAmount = 0؛ ومع الاختيار الصريح يحمل المتبقي.
  //   • COD/PREPAID/غياب ⇒ codAmount = salePrice − deposit (المتبقّي، السلوك التاريخيّ).
  //     PREPAID لا تعني «دُفع كاملاً» بل «سُدِّد ما دُفع لحظة الإنشاء» — يبقى المتبقّي COD.
  //
  // على الإسناد الأوّل تُنشأ الفاتورة هنا فيتطابق هذا مع متبقّيها. أمّا **إعادة الإسناد**
  // فتُعيد استعمال فاتورةٍ حيّة قد تكون قُبضت جزئياً أو كلّياً بعد الإلغاء ⇒ يُعاد اشتقاقه
  // من الفاتورة أدناه (تصويب مراجعة Codex، ٢٠/٨).
  const woPaymentMode = (wo.paymentMode ?? "PREPAID") as
    | "PREPAID"
    | "COD"
    | "CREDIT";
  let codAmount =
    woPaymentMode === "CREDIT" && input.collectCreditOnDelivery !== true
      ? round2(money(0))
      : round2(salePrice.minus(depositPaid));
  const linkedChargeEvents = await tx
    .select({ payload: workOrderEvents.payload })
    .from(workOrderEvents)
    .where(
      and(
        eq(workOrderEvents.workOrderId, Number(wo.id)),
        eq(workOrderEvents.eventType, "CHECKOUT_CHARGES_LINKED"),
      ),
    )
    .for("update");
  const linkedChargeIds: number[] = [];
  for (const ev of linkedChargeEvents) {
    let parsed: unknown = ev.payload;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        parsed = null;
      }
    }
    const rawIds =
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { chargeIds?: unknown }).chargeIds)
        ? (parsed as { chargeIds: unknown[] }).chargeIds
        : [];
    for (const rawId of rawIds) {
      const numId = Number(rawId);
      if (
        Number.isSafeInteger(numId) &&
        numId > 0 &&
        !linkedChargeIds.includes(numId)
      ) {
        linkedChargeIds.push(numId);
      }
    }
  }
  const lockedWoCharges =
    linkedChargeIds.length > 0 || wo.invoiceId != null
      ? await tx
          .select()
          .from(fulfillmentCharges)
          .where(
            and(
              or(
                linkedChargeIds.length > 0
                  ? and(
                      inArray(fulfillmentCharges.id, linkedChargeIds),
                      isNull(fulfillmentCharges.invoiceId),
                    )
                  : sql`1 = 0`,
                wo.invoiceId != null
                  ? eq(fulfillmentCharges.invoiceId, Number(wo.invoiceId))
                  : sql`1 = 0`,
              ),
              inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
            ),
          )
          .orderBy(asc(fulfillmentCharges.id))
          .for("update")
      : [];
  const activeAssignedRows = lockedWoCharges.length
    ? await tx
        .select({ payload: deliveryEvents.payload })
        .from(deliveryEvents)
        .innerJoin(
          deliveryConsignments,
          eq(deliveryConsignments.id, deliveryEvents.consignmentId),
        )
        .where(
          and(
            eq(deliveryEvents.eventType, "FULFILLMENT_CHARGES_ASSIGNED"),
            sql`${deliveryConsignments.status} NOT IN ('CANCELLED','RETURNED','WRITTEN_OFF')`,
            sql`${deliveryConsignments.parcelStatus} NOT IN ('CANCELLED','RETURNED')`,
          ),
        )
    : [];
  const activeAssignedChargeIdSet = new Set<number>();
  for (const ev of activeAssignedRows) {
    const ids = (ev.payload as { chargeIds?: unknown } | null)?.chargeIds;
    if (Array.isArray(ids)) {
      for (const id of ids) {
        const n = Number(id);
        if (Number.isSafeInteger(n) && n > 0) activeAssignedChargeIdSet.add(n);
      }
    }
  }
  const woCollectibleCharges = lockedWoCharges.filter(
    (c) =>
      !activeAssignedChargeIdSet.has(Number(c.id)) &&
      round2(Decimal.max(0, money(c.amount).minus(c.paidAmount))).gt(0),
  );
  const woExtraUnpaid =
    woPaymentMode === "CREDIT" && input.collectCreditOnDelivery !== true
      ? round2(money(0))
      : round2(
          woCollectibleCharges.reduce(
            (sum, c) =>
              sum.plus(Decimal.max(0, money(c.amount).minus(c.paidAmount))),
            money(0),
          ),
        );
  if (!prepareOnly && woExtraUnpaid.gt(0)) {
    codAmount = round2(codAmount.plus(woExtraUnpaid));
  }
  const [woLinkedInv] =
    wo.invoiceId != null
      ? await tx
          .select({
            deliveryFree: invoices.deliveryFree,
            deliveryWaivedAmount: invoices.deliveryWaivedAmount,
            deliveryGovernorate: invoices.deliveryGovernorate,
          })
          .from(invoices)
          .where(eq(invoices.id, Number(wo.invoiceId)))
          .limit(1)
      : [undefined];
  const preHeldCheckRow =
    !prepareOnly && woLinkedInv?.deliveryFree === true
      ? (
          await tx
            .select({
              v: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' THEN ${receipts.amount} ELSE -${receipts.amount} END), 0)`,
            })
            .from(receipts)
            .where(
              and(
                wo.invoiceId != null
                  ? or(
                      and(
                        eq(receipts.workOrderId, Number(wo.id)),
                        eq(receipts.referenceNumber, `DLV-FEE-WO-${wo.id}`),
                      ),
                      and(
                        eq(receipts.invoiceId, Number(wo.invoiceId)),
                        eq(receipts.referenceNumber, `DLV-FEE-INV-${wo.invoiceId}`),
                      ),
                    )
                  : and(
                      eq(receipts.workOrderId, Number(wo.id)),
                      eq(receipts.referenceNumber, `DLV-FEE-WO-${wo.id}`),
                    ),
                eq(receipts.status, "COMPLETED"),
              ),
            )
        )[0]
      : undefined;
  const preExistingHeldD = round2(money(preHeldCheckRow?.v ?? "0"));
  const isWoInvoiceFreeWithoutHeld =
    woLinkedInv?.deliveryFree === true &&
    preExistingHeldD.lte(0) &&
    !(input.feeCollection === "COUNTER" && input.deliveryFeeTender != null);

  const resolvedGovernorate = resolveEffectiveGovernorate(
    input.governorate,
    woLinkedInv?.deliveryGovernorate,
    input.deliveryAddress ?? wo.deliveryAddress,
  );
  const explicitWoInputFee =
    input.deliveryFee != null ? round2(money(input.deliveryFee)) : null;
  const govTariffD = await resolveGovernorateTariffFeeTx(
    tx,
    resolvedGovernorate,
    Number(wo.branchId),
  );
  const partyDefaultD = round2(money(party.defaultFee ?? "0"));
  const savedWoDeliveryCostD = round2(money(wo.deliveryCost ?? "0"));
  const autoShopForPrepaidWo =
    !prepareOnly &&
    input.feeCollection == null &&
    (wo.deliveryFeeCollection == null ||
      wo.deliveryFeeCollection === "SHOP" ||
      (wo.deliveryFeeCollection === "COURIER" && !savedWoDeliveryCostD.gt(0))) &&
    preExistingHeldD.lte(0) &&
    woPaymentMode !== "CREDIT" &&
    codAmount.isZero() &&
    (Boolean(explicitWoInputFee?.gt(0)) ||
      savedWoDeliveryCostD.gt(0) ||
      govTariffD.gt(0) ||
      partyDefaultD.gt(0));

  let fee: Decimal;
  if (
    isWoInvoiceFreeWithoutHeld &&
    (explicitWoInputFee == null || explicitWoInputFee.isZero())
  ) {
    const waivedD = round2(money(woLinkedInv?.deliveryWaivedAmount ?? "0"));
    fee = waivedD.gt(0)
      ? waivedD
      : savedWoDeliveryCostD.gt(0)
        ? savedWoDeliveryCostD
        : govTariffD.gt(0)
          ? govTariffD
          : partyDefaultD;
  } else if (
    autoShopForPrepaidWo &&
    (explicitWoInputFee == null || explicitWoInputFee.isZero())
  ) {
    fee = savedWoDeliveryCostD.gt(0)
      ? savedWoDeliveryCostD
      : govTariffD.gt(0)
        ? govTariffD
        : partyDefaultD;
  } else {
    fee = round2(
      money(
        input.deliveryFee ??
          (savedWoDeliveryCostD.gt(0) ? wo.deliveryCost : null) ??
          (govTariffD.gt(0) ? govTariffD.toFixed(2) : null) ??
          party.defaultFee ??
          "0",
      ),
    );
  }
  if (fee.lt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "أجرة التوصيل لا تصحّ أن تكون سالبة",
    });
  }
  // مَن قبض الأجرة: عند التوصيل المجاني أو الطلب المدفوع مقدماً بلا أمانة COUNTER تكون الأجرة على المكتبة (SHOP).
  const feeCollection = (
    isWoInvoiceFreeWithoutHeld || autoShopForPrepaidWo
      ? "SHOP"
      : (input.feeCollection ?? wo.deliveryFeeCollection ?? "COURIER")
  ) as "COURIER" | "COUNTER" | "SHOP";
  let heldDeliveryFeeD = money(0);
  let absorbedHeldFeeDifference = money(0);
  let collectedFeeD = money(0);
  let collectedFeeReceiptId: number | null = null;
  if (!prepareOnly && feeCollection === "COUNTER") {
    const heldRow = (
      await tx
        .select({
          v: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' THEN ${receipts.amount} ELSE -${receipts.amount} END), 0)`,
        })
        .from(receipts)
        .where(
          and(
            wo.invoiceId != null
              ? or(
                  and(
                    eq(receipts.workOrderId, Number(wo.id)),
                    eq(receipts.referenceNumber, `DLV-FEE-WO-${wo.id}`),
                  ),
                  and(
                    eq(receipts.invoiceId, Number(wo.invoiceId)),
                    eq(receipts.referenceNumber, `DLV-FEE-INV-${wo.invoiceId}`),
                  ),
                )
              : and(
                  eq(receipts.workOrderId, Number(wo.id)),
                  eq(receipts.referenceNumber, `DLV-FEE-WO-${wo.id}`),
                ),
            eq(receipts.status, "COMPLETED"),
          ),
        )
    )[0];
    heldDeliveryFeeD = round2(money(heldRow?.v ?? "0"));
    if (input.deliveryFeeTender != null && fee.gt(heldDeliveryFeeD)) {
      const delta = round2(fee.minus(heldDeliveryFeeD));
      if (!prelockedFeeTender || !delta.eq(prelockedFeeDelta)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "تغيّر مبلغ أمانة التوصيل المطلوب تحصيله؛ أعد المحاولة",
        });
      }
      const recordedFee = await recordDeliveryFeeHeldInTx(tx, {
        branchId: Number(wo.branchId),
        shiftId: prelockedFeeTender.shiftId,
        workOrderId: Number(wo.id),
        tender: input.deliveryFeeTender,
        prelockedTender: prelockedFeeTender,
        amount: delta,
        actorUserId: actor.userId,
        actorRole: (actor as { role?: string }).role ?? "cashier",
        preferredShiftType: "RECEPTION",
        bindExternalAttempt: true,
        description: `أمانة أجرة توصيل — إرسال أمر الشغل ${wo.orderNumber}`,
      });
      collectedFeeD = delta;
      collectedFeeReceiptId = recordedFee.receiptId;
      heldDeliveryFeeD = round2(heldDeliveryFeeD.plus(delta));
    }
    if (heldDeliveryFeeD.lte(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر اختيار أجرة مقبوضة في الاستقبال بلا قبض مسبق",
          why: "«مقبوضة في الاستقبال» بلا إيصال قبض أمانة لهذا الطلب — تتطلّب قبض الأجرة مع الطلب نفسه",
          doThis:
            "اقبض أجرة التوصيل أولاً، أو غيّر طريقة قبضها إلى «المندوب يقبضها» / «على المكتبة»",
        }),
      });
    }
    if (!fee.eq(heldDeliveryFeeD)) {
      if (fee.gt(heldDeliveryFeeD) && input.absorbHeldFeeDifferenceByShop === true) {
        absorbedHeldFeeDifference = round2(fee.minus(heldDeliveryFeeD));
      } else {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر إسناد أمر الشغل لاختلاف أمانة أجرة التوصيل",
            why: `أمانة الأجرة المقبوضة (${heldDeliveryFeeD.toFixed(2)}) يجب أن تساوي الأجرة (${fee.toFixed(2)}) — الفرق ${fee.minus(heldDeliveryFeeD).abs().toFixed(2)} د.ع`,
            doThis: fee.gt(heldDeliveryFeeD)
              ? `فعّل خيار «تحمّل المكتبة لفرق الأجرة (${fee.minus(heldDeliveryFeeD).toFixed(2)} د.ع)»، أو اجعل الأجرة ${heldDeliveryFeeD.toFixed(2)}`
              : `اجعل الأجرة ${heldDeliveryFeeD.toFixed(2)} أو ردّ فائض الأمانة (${heldDeliveryFeeD.minus(fee).toFixed(2)} د.ع) أولاً`,
          }),
        });
      }
    }
  } else if (!prepareOnly) {
    const heldOtherRow = (
      await tx
        .select({
          v: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' THEN ${receipts.amount} ELSE -${receipts.amount} END), 0)`,
        })
        .from(receipts)
        .where(
          and(
            wo.invoiceId != null
              ? or(
                  and(
                    eq(receipts.workOrderId, Number(wo.id)),
                    eq(receipts.referenceNumber, `DLV-FEE-WO-${wo.id}`),
                  ),
                  and(
                    eq(receipts.invoiceId, Number(wo.invoiceId)),
                    eq(receipts.referenceNumber, `DLV-FEE-INV-${wo.invoiceId}`),
                  ),
                )
              : and(
                  eq(receipts.workOrderId, Number(wo.id)),
                  eq(receipts.referenceNumber, `DLV-FEE-WO-${wo.id}`),
                ),
            eq(receipts.status, "COMPLETED"),
          ),
        )
    )[0];
    const otherHeldD = round2(money(heldOtherRow?.v ?? "0"));
    if (!otherHeldD.isZero()) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: otherHeldD.gt(0)
          ? appErrorMessage({
              what: "تعذر إسناد أمر الشغل مع أمانة أجرة سابقة",
              why: `توجد أمانة أجرة ${otherHeldD.toFixed(2)} مقبوضة في الاستقبال ولا يمكن تحويلها إلى ${feeCollection}`,
              doThis: `اختر «مقبوضة في الاستقبال» بأجرة ${otherHeldD.toFixed(2)}، أو ردّ أمانة الأجرة أولاً`,
            })
          : "صافي أمانة أجرة الأمر سالب ويحتاج مراجعة سندات الأجرة",
      });
    }
  }

  // مراجعة PR #495 — سقف عهدة المندوب: كان يُقرأ في مسار إسناد الفاتورة وحده، فبقي هذا المسار
  // (أوامر الشغل الجاهزة) يرفع `currentBalance` بلا حدّ. الفحص هنا **قبل** أيّ كتابة (فاتورة/
  // مخزون/عهدة) وتحت قفل صفّ الجهة أعلاه ⇒ الرفض لا يترك فاتورةً يتيمة.
  if (codAmount.gt(0)) await assertFloatLimitTx(tx, party, codAmount);
  // Slice DFP1 (٣٠/٨/٢٦) — حظرُ إسنادٍ جديد على جهةٍ لديها طرود مفتوحة تجاوزت SLA الجهة (بلا
  // تجاوُز إداريّ). الفحص يمرّ لكلّ إسناد (حتى COD=0 — الطرود القديمة قد تكون بـCOD موجب لم يُورَّد).
  await assertNoStaleOpenParcelsTx(tx, party);

  // ═══ إعادة الإسناد بعد إلغائه (١٩/٨) ═══
  // بلا هذا الفرع كان `cancelDeliveryAssignment` يحبس الأمر **إلى الأبد**: يعود إلى طابور
  // «جاهز للإرسال» (بعد إصلاح NOT EXISTS) لكن أيّ إسنادٍ ثانٍ يصطدم بقيدَين فريدين —
  // `uq_wo_invoice` (للأمر فاتورةٌ سلفاً) و`uq_consignment_source` — فيفشل بخطأ قاعدةٍ خامّ.
  // السابقة المُختبَرة في `dispatchInvoice.ts`: **إعادة تنشيط الصفّ الملغى في مكانه** بدل
  // إدراج ثانٍ — تحفظ سلسلة المسؤولية (deliveryEvents append-only) وتُبقي القيدَين حارسَين
  // بنيويَّين، بلا هجرة. والفاتورة تُعاد استعمالها فلا SALE ثانٍ ولا ذمّةٌ مضاعفة.
  const priorCnByWo = (
    await tx
      .select()
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.workOrderId, Number(wo.id)))
      .orderBy(desc(deliveryConsignments.id))
      .for("update")
      .limit(1)
  )[0];
  const priorCn =
    priorCnByWo ??
    (wo.invoiceId != null
      ? (
          await tx
            .select()
            .from(deliveryConsignments)
            .where(eq(deliveryConsignments.invoiceId, Number(wo.invoiceId)))
            .orderBy(desc(deliveryConsignments.id))
            .for("update")
            .limit(1)
        )[0]
      : undefined);
  const cancelledConsignment =
    priorCn != null &&
    priorCn.status === "CANCELLED" &&
    priorCn.parcelStatus === "CANCELLED" &&
    priorCn.moneyStatus === "CANCELLED";
  const returnedConsignment =
    priorCn != null &&
    priorCn.status === "RETURNED" &&
    priorCn.parcelStatus === "RETURNED" &&
    priorCn.moneyStatus === "CANCELLED";
  if (priorCn && !cancelledConsignment && !returnedConsignment) {
    throw new TRPCError({
      code: "CONFLICT",
      message: `الأمر مُسنَد أصلاً للإرسالية ${priorCn.consignmentNumber} — ألغِ إسنادها أو استرجعها قبل إسنادٍ جديد`,
    });
  }
  if (
    priorCn &&
    !returnedConsignment &&
    (!round2(money(priorCn.collectedAmount ?? "0")).isZero() ||
      priorCn.remittanceId != null)
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "الإرسالية الملغاة تحمل تحصيلاً أو توريداً؛ لا يمكن إعادة تنشيطها",
    });
  }
  // صفٌّ له تخصيص توريد immutable لا يُعاد استعماله؛ وإلا تغيّر invoice/party في كشفٍ
  // تاريخي. ينشأ صف revision جديد، بينما الإلغاء غير المحصّل يبقى قابلاً لإعادة التنشيط.
  const reusableCn =
    priorCn &&
    (priorCn.status === "DELIVERED" ||
      (returnedConsignment &&
        (!round2(money(priorCn.collectedAmount ?? "0")).isZero() ||
          priorCn.remittanceId != null)))
      ? undefined
      : priorCn;
  if (!prepareOnly)
    await assertExternalTrackingRefAvailable(
      tx,
      Number(input.partyId),
      externalTrackingRef,
      reusableCn != null ? Number(reusableCn.id) : null,
    );
  // الفاتورة القائمة (من الإسناد الملغى) تُعاد استعمالها — ما لم تكن ميتة.
  const priorInvoice =
    wo.invoiceId != null
      ? (
          await tx
            .select()
            .from(invoices)
            .where(eq(invoices.id, Number(wo.invoiceId)))
            .for("update")
            .limit(1)
        )[0]
      : undefined;
  if (priorInvoice && isDeadInvoiceStatus(priorInvoice.status)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `فاتورة الأمر ${priorInvoice.invoiceNumber} ${invoiceStatusLabel(priorInvoice.status)} — أنشئ بيعاً جديداً بدل إعادة الإسناد`,
    });
  }
  const reusingInvoice = priorInvoice != null;
  if (!reusingInvoice) {
    await repairWorkOrderBaseUnitSnapshotInTx(tx, wo);
  }
  const baseSnapshot = reusingInvoice ? null : requireWorkOrderBaseSnapshot(wo);
  if (baseSnapshot) await assertBaseProductUnitBinding(tx, baseSnapshot);
  // إخوةُ السلّة الواحدة — نفس حارس التسليم المباشر وإرسال الفاتورة.
  await assertSiblingsReady(tx, {
    draftId: wo.draftId,
    branchId: Number(wo.branchId),
    orderNumber: wo.orderNumber,
    excludeWorkOrderId: Number(input.workOrderId),
    confirmed: input.partialDispatchConfirmed === true,
    action: "dispatch",
  });
  if (priorInvoice) {
    /**
     * **متبقّي الفاتورة الحيّة هو الحقيقة** — مرآةُ `dispatchInvoice.ts` حرفياً.
     *
     * حارسُ التوصيل يمنع القبض على إرساليةٍ **مُرسَلة** فقط؛ وبعد إلغاء الإسناد تعود
     * الفاتورة قابلةً للسداد على الكاونتر. فلو دفع الزبون ثمّ أُعيد الإسناد، كان
     * `salePrice − deposit` يطلب من المندوب تحصيلَ مبلغٍ **مسدَّدٍ سلفاً** — ثمّ يفشل
     * تأكيدُ التسليم على فحص متبقّي الفاتورة، فيعلق الطرد بلا مخرج.
     */
    // Codex #854 P1 — بتصحيح CI (٢٩/٨/٢٦): CREDIT بلا اختيار تحصيل ⇒ 0؛ ومع الاختيار الصريح أو PREPAID/COD/غياب
    // ⇒ متبقّي الفاتورة الفعليّ (السلوك التاريخيّ) — إعادةُ الإسناد لا تُحوِّل الاتفاق الأصلي.
    if (woPaymentMode === "CREDIT" && input.collectCreditOnDelivery !== true) {
      codAmount = round2(money(0));
    } else {
      codAmount = round2(
        money(priorInvoice.total)
          .minus(money(priorInvoice.returnedTotal ?? "0"))
          .minus(money(priorInvoice.paidAmount ?? "0"))
          .plus(woExtraUnpaid),
      );
      if (codAmount.lt(0)) codAmount = round2(money(0));
    }
  }

  // ترتيب الأقفال القانوني (فحص الحمل ٣٠/٨/٢٦): صفّ العميل يُقفَل **قبل** عدّاد الترقيم —
  // هذا المسار كان الوحيد الذي يقلب الاتجاه دائماً (عدّاد ٢٧٢ ← تحديث رصيد العميل ٣٨٢ بلا
  // أيّ قفلٍ مسبق) مقابل البيع (عميل ← عدّاد) ⇒ ABBA deadlock بين كاشيرٍ يبيع للعميل
  // ومُرسِلٍ يوزّع طلبه في اللحظة نفسها. القفل هنا بعد قفل الفاتورة القائمة (invoices ← customers
  // يطابق sale/payment وreverseDelivery) وقبل العدّاد.
  if (wo.customerId != null) {
    await tx
      .select({ id: customers.id })
      .from(customers)
      .where(eq(customers.id, Number(wo.customerId)))
      .for("update")
      .limit(1);
  }
  // الفاتورة تبقى منسوبة إلى عميل أمر الشغل كي تظهر في كشفه وأعمار الذمم. جهة التوصيل
  // هي حائز النقد/الطرد، وليست بديلاً عن هوية العميل على المستند التجاري.
  const invoiceNumber = reusingInvoice
    ? priorInvoice!.invoiceNumber
    : await resolveDeliveryInvoiceNumber(
        tx,
        wo.orderNumber,
        Number(wo.branchId),
      );
  const invStatus = computeInvoiceStatus(
    salePrice.toFixed(2),
    toDbMoney(depositPaid),
  );
  // نسبة البيع لمنشئ الطلب لا للمُرسِل (نفس قاعدة deliver.ts — العمولة تتبع البائع الأصليّ).
  const sellerUserId =
    wo.createdBy != null ? Number(wo.createdBy) : actor.userId;
  const salespersonNameSnapshot = await userNameSnapshot(tx, sellerUserId);
  // ش١ (٥/٨): فاتورة الإرسال تنتمي لوردية مُرسِلها (مرآة deliver.ts) — تظهر في طابور فواتير
  // المحطة بحالتها التسليمية بدل أن تختفي بلا shiftId.
  // مراجعة عدائية (٥/٨): الختم بوردية RECEPTION **حصراً أو null** — الحلّ المرن كان يلتقط
  // وردية RETAIL الوحيدة فتتضخّم Z ورديةٍ ليست لها والفاتورة تسقط من طابور المحطة معاً.
  const dispatchShiftRow = (
    await tx
      .select({ id: shiftsTable.id })
      .from(shiftsTable)
      .where(
        and(
          eq(shiftsTable.userId, actor.userId),
          eq(shiftsTable.branchId, Number(wo.branchId)),
          eq(shiftsTable.status, "OPEN"),
          eq(shiftsTable.shiftType, "RECEPTION"),
        ),
      )
      .limit(1)
  )[0];
  const dispatchShiftId = dispatchShiftRow ? Number(dispatchShiftRow.id) : null;
  // الفاتورة القائمة تُعاد استعمالها كما هي: لا رقمَ جديداً ولا SALE ثانياً ولا ذمّةً
  // مضاعفة على العميل — البيعُ وقع مرّةً واحدة، وما تغيّر هو **حائز الطرد** لا المستند.
  const invRes = reusingInvoice
    ? null
    : await tx.insert(invoices).values({
        invoiceNumber,
        sourceType: "WORKORDER",
        sourceId: workOrderInvoiceSourceId(wo),
        shiftId: dispatchShiftId,
        branchId: Number(wo.branchId),
        customerId: wo.customerId ?? null,
        priceTier: "RETAIL",
        subtotal: salePrice.toFixed(2),
        taxAmount: "0.00",
        discountAmount: "0.00",
        total: salePrice.toFixed(2),
        costTotal: costTotal.toFixed(2),
        status: invStatus,
        paidAmount: toDbMoney(depositPaid),
        paymentMethod: null,
        // Codex #854 P2: نشرُ paymentMode من الأمر إلى الفاتورة (كانت تُختَم PREPAID افتراضاً
        // بحكم default العمود ⇒ الأمر والفاتورة يختلفان في «كيف يُحصَّل» — تقاريرُ AR/COD تُظهر
        // ذمّةً وهمية على عميلٍ COD لأنّ الفاتورة تبدو غير مدفوعة).
        paymentMode: woPaymentMode,
        paymentDate: depositPaid.gt(0) ? new Date() : null,
        notes: `توصيل طلب خدمة ${wo.orderNumber}: ${wo.title}`,
        contactName: wo.contactName ?? null,
        contactPhone: wo.deliveryPhone ?? wo.contactPhone ?? null,
        hasDelivery: true,
        deliveryAddress: input.deliveryAddress ?? wo.deliveryAddress ?? null,
        deliveryPhone: input.recipientPhone ?? wo.deliveryPhone ?? null,
        deliveryGovernorate: resolvedGovernorate,
        plannedDeliveryFee: toDbMoney(fee),
        deliveryFeeCollection: feeCollection,
        salespersonNameSnapshot,
        createdBy: sellerUserId,
        salesRepId: salespersonNameSnapshot ? sellerUserId : null,
        attributionMode: "DIRECT",
      });
  const invoiceId = reusingInvoice
    ? Number(priorInvoice!.id)
    : extractInsertId(invRes!);

  const unlinkedWoChargeIdsToBind = lockedWoCharges
    .filter((c) => c.invoiceId == null)
    .map((c) => Number(c.id));
  if (unlinkedWoChargeIdsToBind.length > 0) {
    await tx
      .update(fulfillmentCharges)
      .set({ invoiceId })
      .where(
        and(
          inArray(fulfillmentCharges.id, unlinkedWoChargeIdsToBind),
          isNull(fulfillmentCharges.invoiceId),
        ),
      );
  }

  // البنود والقيد والذمّة تُكتب **مرّةً واحدة** مع الفاتورة؛ إعادة التنشيط تتخطّاها كلّها.
  if (!reusingInvoice) {
    if (sellerUserId > 0 && salespersonNameSnapshot != null) {
      const attrPolicy = await getCommissionAttributionPolicy(Number(wo.branchId), tx);
      const attributionPlan = buildWorkOrderAttributionPlan({
        branchId: Number(wo.branchId),
        receptionistUserId: sellerUserId,
        technicianUserId: wo.assignedTo != null ? Number(wo.assignedTo) : null,
        workOrderTechnicianPct: attrPolicy.workOrderTechnicianPct,
        baseAmount: salePrice,
      });
      await recordInvoiceAttributionsInTx(tx, {
        branchId: Number(wo.branchId),
        invoiceId,
        plan: attributionPlan,
      });
    }
    await materializeWorkOrderInvoiceItemsInTx(tx, {
      wo,
      invoiceId,
      baseSnapshot,
    });
  }

  // SALE: حافظ على هوية العميل كي يبقى القيد والفاتورة وكشف العميل مترابطة.
  // ⚠️ عند إعادة التنشيط: القيد والذمّة وربط العربون وقعت كلّها في الإسناد الأول ولم
  // يعكسها الإلغاء (هو «فكّ إسنادٍ» لا عكسُ بيع) ⇒ تكرارُها هنا يضاعف الإيراد والذمّة.
  if (!reusingInvoice) {
    await postEntry(tx, {
      entryType: "SALE",
      postingIntent: deliveryWorkOrderSaleIntent(
        salePrice,
        depositPaid,
        materialsCost,
      ),
      postingSourceComponents: {
        roleDebits: {
          AR: salePrice,
          COGS: materialsCost,
          OTHER_LIABILITY: depositPaid,
        },
        roleCredits: {
          SALES_FLEX: salePrice,
          WORK_IN_PROGRESS: materialsCost,
          AR: depositPaid,
        },
      },
      dedupeKey: `SALE:${invoiceId}`,
      branchId: Number(wo.branchId),
      invoiceId,
      customerId: wo.customerId ?? null,
      revenue: salePrice,
      // Labour is a management allocation on the invoice; only consumed
      // materials are an accounted WIP asset released to COGS.
      cost: materialsCost,
      profit: round2(salePrice.minus(materialsCost)),
      amount: salePrice,
      createdBy: sellerUserId,
      createdByNameSnapshot: salespersonNameSnapshot,
    });
    if (wo.customerId != null && salePrice.gt(depositPaid)) {
      await adjustCustomerBalance(tx, Number(wo.customerId), round2(salePrice.minus(depositPaid)));
    }

    // ربط إيصال العربون بالفاتورة (كان workOrderId-only) — append-only على القيد كـdeliverWorkOrder.
    // ش٠ (V3): بهويّته الصريحة (depositReceiptId) — الالتقاط الظنّي كان يتصادم مع إيصال أجرة COUNTER.
    if (depositPaid.gt(0)) {
      const appliedDeposits = await appliedCollectionsForWorkOrder(
        tx,
        Number(wo.id),
      );
      const directAmount = depositPaid.minus(
        appliedDeposits.reduce(
          (sum, part) => sum.plus(money(part.amount)),
          money(0),
        ),
      );
      const directReceipts = await loadWorkOrderDepositReceiptSet(
        tx,
        wo,
        directAmount.toFixed(2),
      );
      for (const receipt of directReceipts) {
        await tx
          .update(receipts)
          .set({ invoiceId })
          .where(eq(receipts.id, Number(receipt.id)));
      }
      if (directReceipts.length || appliedDeposits.length) {
        const method = [
          ...directReceipts.map((r) => r.paymentMethod),
          ...appliedDeposits.map((r) => r.method),
        ].reduce<string | null>(
          (folded, method) => mixedAwarePaymentMethod(folded, method),
          null,
        );
        await tx
          .update(invoices)
          .set({ paymentMethod: method })
          .where(eq(invoices.id, invoiceId));
      }
      await linkSoleTargetCollectionsToInvoice(tx, Number(wo.id), invoiceId);
    }
  }

  // اربط إيصال أمانة التوصيل (DLV-FEE-WO) بالفاتورة دائماً (وليس في prepareOnly فقط)
  // حتى يقرأ مسار التسليم (loadInvoiceDeliveryFeeHeldTx) الأمانة الفعلية ويقيّد فرق COUNTER_DIFF بدقة.
  await tx
    .update(receipts)
    .set({ invoiceId })
    .where(
      and(
        eq(receipts.workOrderId, Number(wo.id)),
        eq(receipts.referenceNumber, `DLV-FEE-WO-${wo.id}`),
        isNull(receipts.invoiceId),
      ),
    );

  if (prepareOnly) {
    // Materialize the existing sale/deposit contract without creating a parcel,
    // collecting money, consuming materials again or changing a delivered invoice.
    await tx
      .update(workOrders)
      .set({ invoiceId, hasDelivery: true })
      .where(eq(workOrders.id, Number(wo.id)));
    return { invoiceId, invoiceNumber };
  }

  const consignmentNumber = reusableCn
    ? reusableCn.consignmentNumber
    : await resolveConsignmentNumber(tx, wo.orderNumber, Number(wo.branchId));
  const codPositive = codAmount.gt(0);
  // `deliveryConsignments.dispatchedAt`, `deliveryEvents.occurredAt` and
  // document snapshots are all TIMESTAMP(0). Freeze the event once at the
  // persisted precision so the source row and immutable print payload cannot
  // diverge by sub-second truncation on replay/read-back.
  const dispatchedAt = new Date(Math.floor(Date.now() / 1_000) * 1_000);
  // الأجرة تُسوَّى لحظة الإرسال متى كان النقد بأيدينا أو لا توريدَ يُنتظَر:
  //   COUNTER ⇒ قبضناها أمانةً في الاستقبال والمندوب واقفٌ الآن ⇒ تُدفَع له نقداً من الدرج.
  //   codAmount=0 ⇒ لا توريد قادم أصلاً ⇒ لا مجال لخصمها لاحقاً (هذه هي الحالة التي كانت
  //   تبتلع الأجرة صامتةً: إرسالية تُنشَأ DELIVERED فوراً فلا يراها مسار التوريد أبداً).
  // ما عدا ذلك (COURIER بـCOD موجب) لا يمرّ بدفترنا إطلاقاً؛ وSHOP بـCOD موجب يُخصَم مصروفاً
  // عند التوريد كما كان.
  // Phase 2: fees are earned only after physical delivery.
  // إعادة التنشيط: تحديثُ الصفّ الملغى في مكانه (سابقة dispatchInvoice.ts) — يحفظ سلسلة
  // أحداثه وتاريخه، ويُبقي القيدَين الفريدَين حارسَين بنيويَّين بلا هجرة ولا شواهد قبور.
  if (reusableCn) {
    assertConsignmentStatusTransition(reusableCn.status, "DISPATCHED");
    await tx
      .update(deliveryConsignments)
      .set({
        branchId: Number(wo.branchId),
        partyId: input.partyId,
        invoiceId,
        assignedUserId,
        endCustomerId: wo.customerId ?? null,
        codAmount: toDbMoney(codAmount),
        collectedAmount: "0",
        counterSettledAmount: "0",
        deliveryFee: toDbMoney(fee),
        recipientName: input.recipientName ?? null,
        recipientPhone: input.recipientPhone ?? wo.deliveryPhone ?? null,
        deliveryAddress: input.deliveryAddress ?? wo.deliveryAddress ?? null,
        governorate: resolvedGovernorate ?? reusableCn.governorate ?? null,
        externalTrackingRef,
        notes: input.notes ?? reusableCn.notes ?? null,
        feeCollection,
        feeSettledAt: null,
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: codPositive ? "UNSETTLED" : "NOT_APPLICABLE",
        status: "DISPATCHED",
        remittanceId: null,
        settledAt: codPositive ? null : dispatchedAt,
        dispatchedBy: actor.userId,
        dispatchedAt,
        acceptedAt: null,
        pickedUpAt: null,
        outForDeliveryAt: dispatchedAt,
        courierDeliveredAt: null,
        custodyRecognizedAt: null,
        failedAt: null,
        failureReason: null,
        cancelledAt: null,
        cancellationReason: null,
        cancelledBy: null,
        returnedAt: null,
        returnDeclaredAt: null,
        returnDeclaredBy: null,
        returnDeclaredReason: null,
      })
      .where(eq(deliveryConsignments.id, Number(reusableCn.id)));
  }
  const consignmentSourceId = reusableCn
    ? Number(reusableCn.sourceId)
    : returnedConsignment
      ? reopenedConsignmentSourceId(wo)
      : Number(wo.id);
  const cnRes = reusableCn
    ? null
    : await tx.insert(deliveryConsignments).values({
        consignmentNumber,
        branchId: Number(wo.branchId),
        partyId: input.partyId,
        invoiceId,
        workOrderId: Number(wo.id),
        sourceType: "WORK_ORDER",
        sourceId: consignmentSourceId,
        assignedUserId,
        endCustomerId: wo.customerId ?? null,
        codAmount: toDbMoney(codAmount),
        collectedAmount: "0",
        deliveryFee: toDbMoney(fee),
        recipientName: input.recipientName ?? null,
        // اِستقبال (٤/٨): هاتف المستلم المُلتقَط عند إنشاء/تصنيف أمر الشغل — نفس نمط fallback العنوان
        // أدناه؛ يمنع مندوباً يُرسَل بلا وسيلة اتصال بالزبون حين لا يُدخِل الموظّف رقماً صريحاً هنا.
        recipientPhone: input.recipientPhone ?? wo.deliveryPhone ?? null,
        deliveryAddress: input.deliveryAddress ?? wo.deliveryAddress ?? null,
        governorate: resolvedGovernorate,
        notes: input.notes ?? null,
        feeCollection,
        feeSettledAt: null,
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: codPositive ? "UNSETTLED" : "NOT_APPLICABLE",
        // COD=0 يعني «لا عهدة مالية»، لا يعني أن الطرد وصل. كل طرد يبدأ تشغيلياً
        // DISPATCHED ويبقى ظاهراً للمندوب حتى ختم التسليم الفعلي.
        status: "DISPATCHED",
        settledAt: codPositive ? null : dispatchedAt,
        dispatchedBy: actor.userId,
        dispatchedAt,
        outForDeliveryAt: dispatchedAt,
        externalTrackingRef,
      });
  const consignmentId = reusableCn
    ? Number(reusableCn.id)
    : extractInsertId(cnRes!);

  if (woPaymentMode === "CREDIT") await recordCreditCollectionChoiceTx(tx, {
    consignmentId, collectCreditOnDelivery: input.collectCreditOnDelivery === true, actorUserId: actor.userId,
    eventKey: `CN:${consignmentId}:CREDIT_TERMS:ASSIGN:${input.clientRequestId ?? dispatchedAt.getTime()}`,
  });
  if (woExtraUnpaid.gt(0) && woCollectibleCharges.length > 0) {
    await appendDeliveryEvent(tx, {
      eventKey: reusableCn
        ? `FULFILLMENT_CHARGES_ASSIGNED:WO:${wo.id}:CN:${consignmentId}:${input.clientRequestId ?? dispatchedAt.getTime()}`
        : `FULFILLMENT_CHARGES_ASSIGNED:WO:${wo.id}:CN:${consignmentId}`,
      consignmentId,
      eventType: "FULFILLMENT_CHARGES_ASSIGNED",
      actorUserId: actor.userId,
      payload: {
        invoiceIds: [invoiceId],
        chargeIds: woCollectibleCharges.map((c) => Number(c.id)),
      },
    });
  }
  const assignmentEventKey = reusableCn
    ? `CN:${consignmentId}:ASSIGNMENT_REACTIVATED:${input.clientRequestId ?? dispatchedAt.getTime()}`
    : `CN:${consignmentId}:OUT_FOR_DELIVERY`;
  const assignmentEventId = await appendDeliveryEvent(tx, {
    // مفتاحُ حدثٍ فريدٌ لكل إسناد (append-only): إعادةُ التنشيط حدثٌ مستقلّ لا استبدالٌ
    // للأول — فيبقى تاريخ الطرد كاملاً: أُسنِد، أُلغي، أُعيد إسناده لجهةٍ أخرى.
    eventKey: assignmentEventKey,
    consignmentId,
    eventType: reusableCn ? "ASSIGNMENT_REACTIVATED" : "OUT_FOR_DELIVERY",
    fromParcelStatus: reusableCn ? reusableCn.parcelStatus : null,
    toParcelStatus: "OUT_FOR_DELIVERY",
    toMoneyStatus: codPositive ? "UNSETTLED" : "NOT_APPLICABLE",
    actorUserId: actor.userId,
    payload: {
      partyId: input.partyId,
      sourceType: "WORK_ORDER",
      sourceId: consignmentSourceId,
      ...(absorbedHeldFeeDifference.gt(0)
        ? {
            heldFeeAmount: toDbMoney(heldDeliveryFeeD),
            absorbedHeldFeeDifferenceByShop: toDbMoney(
              absorbedHeldFeeDifference,
            ),
          }
        : {}),
    },
  });
  await initializeConsignmentCustodyTx(tx, {
    consignmentId,
    actorUserId: actor.userId,
    operationId:
      input.clientRequestId ?? `delivery.dispatchWorkOrder:${consignmentId}`,
  });
  const woChargeTotalNet = round2(
    lockedWoCharges.reduce(
      (sum, r) =>
        sum.plus(
          Decimal.max(0, money(r.amount).minus(r.refundedAmount ?? "0")),
        ),
      money(0),
    ),
  );
  const woChargePaidNet = round2(
    lockedWoCharges.reduce(
      (sum, r) =>
        sum.plus(
          Decimal.max(0, money(r.paidAmount).minus(r.refundedAmount ?? "0")),
        ),
      money(0),
    ),
  );
  const invoiceCurrentTotal = reusingInvoice
    ? round2(
        money(priorInvoice!.total)
          .minus(money(priorInvoice!.returnedTotal ?? "0"))
          .plus(woChargeTotalNet),
      )
    : round2(salePrice.plus(woChargeTotalNet));
  const invoicePaidAmount = reusingInvoice
    ? round2(money(priorInvoice!.paidAmount ?? "0"))
    : depositPaid;
  const snapshotPayload = {
    schemaVersion: 1 as const,
    operationId:
      input.clientRequestId ?? `delivery.dispatchWorkOrder:${consignmentId}`,
    eventOccurredAt: dispatchedAt.toISOString(),
    evidence: {
      mode: "COMMITTED_DISPATCH_EVENT" as const,
      eventId: assignmentEventId,
      eventKey: assignmentEventKey,
      unavailableFields: [],
    },
    shipment: {
      consignmentId,
      consignmentNumber,
      fulfillmentRequestId: null,
      branchId: Number(wo.branchId),
      partyId: Number(input.partyId),
      assignedUserId,
      sourceType: "WORK_ORDER",
      sourceId: consignmentSourceId,
      members: [
        {
          id: consignmentId,
          consignmentNumber,
          invoiceId,
          sourceType: "WORK_ORDER",
          sourceId: consignmentSourceId,
        },
      ],
    },
    party: { id: Number(party.id), name: party.name },
    recipient: {
      name: input.recipientName ?? null,
      phone: input.recipientPhone ?? wo.deliveryPhone ?? null,
      address: input.deliveryAddress ?? wo.deliveryAddress ?? null,
      governorate: resolvedGovernorate,
    },
    money: {
      codAmount: codAmount.toFixed(2),
      deliveryFee: fee.toFixed(2),
      feeCollection,
      customerCollectionAtDispatch: "0.00" as const,
      currentTotal: invoiceCurrentTotal.toFixed(2),
      paidAmount: round2(invoicePaidAmount.plus(woChargePaidNet)).toFixed(2),
    },
    invoiceIds: [invoiceId],
    invoices: [
      {
        id: invoiceId,
        invoiceNumber,
        total: salePrice.toFixed(2),
        paidAmount: invoicePaidAmount.toFixed(2),
        returnedTotal: reusingInvoice
          ? String(priorInvoice!.returnedTotal ?? "0.00")
          : "0.00",
        status: reusingInvoice ? priorInvoice!.status : invStatus,
        identityEvidence: "EVENT_TIME_RECORD" as const,
      },
    ],
    aftercareNotice: null,
  };
  await createShipmentDispatchDocumentSnapshotsTx(tx, {
    consignmentId,
    branchId: Number(wo.branchId),
    shiftId: dispatchShiftId,
    eventKey: assignmentEventKey,
    eventOccurredAt: dispatchedAt,
    createdBy: actor.userId,
    payload: snapshotPayload,
  });
  if (codPositive) {
    await appendDeliveryLedgerEntry(tx, {
      // تعرّضٌ جديد لجهةٍ جديدة ⇒ قيدٌ جديد (الأول حُرِّر بـCOD_RELEASED عند الإلغاء).
      eventKey: reusableCn
        ? `CN:${consignmentId}:COD_ASSIGNED:REACTIVATED:${input.clientRequestId ?? dispatchedAt.getTime()}`
        : `CN:${consignmentId}:COD_ASSIGNED`,
      partyId: input.partyId,
      consignmentId,
      branchId: Number(wo.branchId),
      entryType: "COD_ASSIGNED",
      amount: toDbMoney(codAmount),
      actorUserId: actor.userId,
    });
  }

  // Assignment is not customer delivery. The READY row is excluded from
  // the assignment queue by its consignment, and closes only at delivery.
  await tx
    .update(workOrders)
    .set({
      invoiceId,
      ...(input.feeCollection != null || isWoInvoiceFreeWithoutHeld
        ? { deliveryFeeCollection: feeCollection, deliveryCost: toDbMoney(fee) }
        : {}),
    })
    .where(eq(workOrders.id, Number(wo.id)));
  await tx
    .update(invoices)
    .set({
      hasDelivery: true,
      deliveryAddress: input.deliveryAddress ?? wo.deliveryAddress ?? null,
      deliveryPhone: input.recipientPhone ?? wo.deliveryPhone ?? wo.contactPhone ?? null,
      deliveryGovernorate: input.governorate ?? woLinkedInv?.deliveryGovernorate ?? null,
      plannedDeliveryFee: toDbMoney(fee),
      deliveryFeeCollection: feeCollection,
    })
    .where(eq(invoices.id, invoiceId));
  await autoOffsetShopDeliveryFeeOnDispatchTx(tx, {
    consignmentId,
    actor,
    operationKey:
      input.clientRequestId ?? `delivery.dispatchWorkOrder:${consignmentId}`,
  });
  await syncInvoiceSadaqahInTx(tx, invoiceId, actor.userId);
  if (input.clientRequestId)
    await recordIdempotencyKey(
      tx,
      "delivery.dispatch",
      input.clientRequestId,
      consignmentId,
      payloadHash,
    );

  return {
    consignmentId,
    consignmentNumber,
    invoiceId,
    invoiceNumber,
    codAmount: codAmount.toFixed(2),
    deliveryFee: fee.toFixed(2),
    collectedFee: toDbMoney(collectedFeeD),
    feeReceiptId: collectedFeeReceiptId,
    branchId: Number(wo.branchId),
  };
}
