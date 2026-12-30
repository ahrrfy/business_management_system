import { recordCreditCollectionChoiceTx } from "./creditCollectionTerms";
import { getInvoiceBadDebtWriteOffTotalTx } from "../commissions/badDebtWriteOff";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
// ٥/٨ — إسناد **فاتورةٍ قائمة** للتوصيل (لا أمر شغل).
//
// الفجوة التي يعالجها: مسار الإرسال الوحيد كان dispatchToDelivery المفتاحُ فيه workOrderId، وهو
// **يُنشئ الفاتورة بنفسه**. فالبيع المباشر في الاستقبال (منتجات جاهزة/خدمات طباعة بلا تخصيص)
// يُنتج فاتورةً بلا أيّ أمر شغل ⇒ لا صفَّ له في الطابور ولا طريقةَ لإسناده لمندوب إطلاقاً.
// هنا نربط فاتورةً موجودةً بإرسالية: نفس محاسبة العهدة، بلا إنشاء فاتورةٍ ثانية وبلا لمس قيد
// SALE الأصليّ (الإيراد اعتُرف به لحظة البيع؛ التوصيل تسليمٌ لا بيع).
import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import {
  deliveryConsignments,
  deliveryEvents,
  deliveryParties,
  deliveryPricingRules,
  deliveryShipmentMembers,
  deliveryZones,
  invoices,
  receipts,
  receptionDrafts,
  workOrders,
} from "../../../drizzle/schema";
import {
  computeDeliveryFee,
  type DeliveryPricingRuleInput,
} from "@shared/deliveryPricing";
import { GOVERNORATES } from "@shared/governorates";
import { extractInsertId } from "../../lib/insertId";
import { retryOnDeadlock } from "../../lib/retryDeadlock";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { money, round2, toDbMoney } from "../money";
import { withTx } from "../tx";
import { nextConsignmentNumber } from "./numbering";
import { assertFloatLimitTx, assertNoStaleOpenParcelsTx } from "./parties";
import { autoOffsetShopDeliveryFeeOnDispatchTx } from "./shopFeeAutoOffset";
import type { DeliveryTxActor } from "./types";
import {
  appendDeliveryEvent,
  appendDeliveryLedgerEntry,
  assertConsignmentStatusTransition,
} from "./lifecycle";
import { assertSiblingsReady } from "../workOrder/siblings";
import { resolveConsignmentNumber } from "../workOrder/helpers";
import {
  assertExternalTrackingRefAvailable,
  normalizeExternalTrackingRef,
  requireExternalTrackingRef,
  rethrowExternalTrackingRefDuplicate,
} from "./trackingRefPolicy";
import { publishRealtimeEvent } from "../../realtime";
import { REALTIME_EVENT_TYPES } from "@shared/realtimeEvents";

import { appErrorMessage } from "@shared/errors";
import { isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { fulfillmentCharges, fulfillmentRequests } from "../../../drizzle/fulfillmentSchema";
import {
  assertNoPendingHeldFeeRefundTx,
  prelockDeliveryFeeTenderTx,
  recordDeliveryFeeHeldInTx,
  type DeliveryFeeTender,
  type PrelockedDeliveryFeeTender,
} from "./feeHeld";
import { recordWorkOrderEvent } from "../workOrderEvents";
import { validateDeliveryDriverTx } from "./driverValidation";
import { heldCustomerParcelReissueTx } from "./workflow/returnReceipt";
import {
  initializeConsignmentCustodyTx,
  repairDeliveryCustodyFromRecordedEventsTx,
} from "./custody";
import { createShipmentDispatchDocumentSnapshotsTx } from "./documentSnapshots";

/** Service-only context; it is never part of a router input. */
export interface ShipmentDispatchContext {
  /** Trusted composition only; the writer rechecks actual inspected custody and carrier rights. */
  heldReturnReissue?: boolean;
  shipmentLeaderConsignmentId?: number;
  sharedTrackingLeaderId?: number;
  retainedShipmentLeader?: boolean;
  /** Group writer freezes one canonical snapshot only after every member is linked. */
  deferDocumentSnapshots?: boolean;
  /** True when at least one member invoice in the grouped shipment carries a free-shipping promotion. */
  groupDeliveryFree?: boolean;
  /** Preserve existing invoice delivery plan metadata during legacy fulfillmentRequest workflow dispatches. */
  preserveInvoiceDeliveryPlan?: boolean;
}

export function resolveEffectiveGovernorate(
  explicitGov?: string | null,
  fallbackGov?: string | null,
  deliveryAddress?: string | null,
): string | null {
  const direct = explicitGov?.trim() || fallbackGov?.trim() || "";
  if (direct) {
    const lower = direct.toLowerCase();
    const byId = GOVERNORATES.find((g) => g.id.toLowerCase() === lower);
    if (byId) return byId.id;
    const byName = [...GOVERNORATES]
      .sort((a, b) => b.name.length - a.name.length)
      .find((g) => g.name === direct);
    return byName ? byName.id : direct.slice(0, 40);
  }
  const addr = (deliveryAddress ?? "").trim();
  if (!addr) return null;
  const norm = (s: string) =>
    s.replace(/[-—،/()]+/g, " ").replace(/\s+/g, " ").trim();
  const normAddr = norm(addr);
  if (/(?:^|\s)العامرية(?:\s|$)/.test(normAddr)) return "baghdad_amiriya";
  const sorted = [...GOVERNORATES].sort((a, b) => b.name.length - a.name.length);
  for (const g of sorted) {
    const normGov = norm(g.name);
    if (
      addr === g.name ||
      normAddr === normGov ||
      normAddr.startsWith(`${normGov} `) ||
      addr.startsWith(`${g.name} -`) ||
      addr.startsWith(`${g.name} —`) ||
      addr.startsWith(`${g.name}-`) ||
      addr.startsWith(`${g.name}،`) ||
      addr.startsWith(`${g.name} `)
    ) {
      return g.id;
    }
    const baseAndAlias = g.name.match(/^(.+?)\s*\((.+?)\)$/);
    if (baseAndAlias) {
      for (const part of [norm(baseAndAlias[1]!), norm(baseAndAlias[2]!)]) {
        if (normAddr === part || normAddr.startsWith(`${part} `)) return g.id;
      }
    }
  }
  if (/^بغداد(?:\s|[-—،]|$)/.test(addr)) return "baghdad";
  if (/^(?:نينوى|الموصل)(?:\s|[-—،]|$)/.test(addr)) return "nineveh";
  return null;
}

export async function resolveGovernorateTariffFeeTx(
  tx: Parameters<Parameters<typeof withTx>[0]>[0],
  governorate: string | null | undefined,
  branchId: number,
): Promise<Decimal> {
  const gov = governorate?.trim();
  if (!gov) return money(0);
  const [zone] = await tx
    .select({ id: deliveryZones.id, isActive: deliveryZones.isActive })
    .from(deliveryZones)
    .where(sql`LOWER(${deliveryZones.code}) = LOWER(${gov}) OR LOWER(${deliveryZones.name}) = LOWER(${gov})`)
    .limit(1);
  if (!zone?.isActive) return money(0);
  const rules = await tx
    .select()
    .from(deliveryPricingRules)
    .where(eq(deliveryPricingRules.zoneId, Number(zone.id)))
    .orderBy(
      sql`CASE WHEN ${deliveryPricingRules.branchId} = ${branchId} THEN 0 WHEN ${deliveryPricingRules.branchId} IS NULL THEN 1 ELSE 2 END`,
      asc(deliveryPricingRules.id),
    );
  const scopedRules = rules.filter(
    (r) => r.branchId == null || Number(r.branchId) === branchId,
  );
  const asInput: DeliveryPricingRuleInput[] = scopedRules.map((r) => ({
    id: Number(r.id),
    branchId: r.branchId != null ? Number(r.branchId) : null,
    ruleType: r.ruleType,
    baseFee: r.baseFee,
    perKmFee: r.perKmFee ?? null,
    perKgFee: r.perKgFee ?? null,
    minFee: r.minFee ?? null,
    maxFee: r.maxFee ?? null,
    isActive: !!r.isActive,
  }));
  const quote = computeDeliveryFee(asInput, {});
  return quote ? round2(money(String(quote.fee))) : money(0);
}

/** Call after invoice locks; current reads preserve the existing held-fee owner. */
export async function loadInvoiceDeliveryFeeHeldTx(
  tx: Parameters<Parameters<typeof withTx>[0]>[0],
  invoiceIds: number[],
  opts?: { lock?: boolean },
) {
  const held = new Map<number, ReturnType<typeof money>>();
  if (!invoiceIds.length) return held;
  const linkedWos = await tx
    .select({ id: workOrders.id, invoiceId: workOrders.invoiceId })
    .from(workOrders)
    .where(inArray(workOrders.invoiceId, invoiceIds));
  const woToInvoice = new Map<number, number>();
  const woIds: number[] = [];
  for (const w of linkedWos) {
    if (w.invoiceId == null) continue;
    const woId = Number(w.id);
    woToInvoice.set(woId, Number(w.invoiceId));
    woIds.push(woId);
  }
  const baseQuery = tx
    .select({
      id: receipts.id,
      invoiceId: receipts.invoiceId,
      workOrderId: receipts.workOrderId,
      direction: receipts.direction,
      amount: receipts.amount,
    })
    .from(receipts)
    .where(
      and(
        woIds.length
          ? or(
              inArray(receipts.invoiceId, invoiceIds),
              inArray(receipts.workOrderId, woIds),
            )
          : inArray(receipts.invoiceId, invoiceIds),
        or(
          sql`${receipts.referenceNumber} LIKE 'DLV-FEE-INV-%'`,
          sql`${receipts.referenceNumber} LIKE 'DLV-FEE-WO-%'`,
        ),
        eq(receipts.status, "COMPLETED"),
      ),
    )
    .orderBy(asc(receipts.id));
  const rows = opts?.lock === false ? await baseQuery : await baseQuery.for("share");
  const seenIds = new Set<number>();
  for (const row of rows) {
    const rid = Number(row.id);
    if (seenIds.has(rid)) continue;
    seenIds.add(rid);
    const id =
      row.invoiceId != null
        ? Number(row.invoiceId)
        : row.workOrderId != null
          ? woToInvoice.get(Number(row.workOrderId))
          : undefined;
    if (id == null) continue;
    const amount = money(row.amount);
    held.set(
      id,
      round2(
        (held.get(id) ?? money(0)).plus(
          row.direction === "IN" ? amount : amount.neg(),
        ),
      ),
    );
  }
  return held;
}

export interface DispatchInvoiceInput {
  invoiceId: number;
  partyId: number;
  collectCreditOnDelivery?: boolean;
  deliveryFee?: string | null;
  /** مَن يقبض الأجرة (تمريرٌ لا إيراد): COURIER افتراضاً. COUNTER يعني أنّها في الدرج الآن. */
  feeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  recipientName?: string | null;
  recipientPhone?: string | null;
  deliveryAddress?: string | null;
  governorate?: string | null;
  latitude?: string | null;
  longitude?: string | null;
  clientRequestId?: string | null;
  /** Internal bridge used by store fulfillment while onlineOrders is retired. */
  onlineOrderId?: number | null;
  assignedUserId?: number | null;
  /**
   * **إرسالٌ جزئيّ مُقَرٌّ به** (ش٥، ١٩/٨): يمرّ رغم وجود إخوةٍ لم يجهزوا بعد.
   *
   * افتراضُه `false` كي **يفشل مغلقاً**: السلّة الواحدة قد تُنتج فاتورةَ بضاعةٍ جاهزة **و**
   * أوامرَ شغلٍ ما زالت تحت التنفيذ؛ إرسالُ الأولى وحدها يعني أنّ الزبون يستلم نصف طلبه
   * والباقي يبقى في المكتبة بلا من يذكّر به — وهو نصفٌ لا يُلام عليه المندوب ولا الاستقبال.
   * ومن يقرّه صراحةً يُكتب قراره في حدث الإرسالية.
   */
  partialDispatchConfirmed?: boolean;
  /** رقم التتبع / المرجع الخارجي — إلزامي عند الإسناد إلى شركة توصيل. */
  externalTrackingRef?: string | null;
  /** ملاحظات التوصيل للمندوب أو شركة الشحن. */
  notes?: string | null;
  /** Internal linkage only; original INVOICE/WORK_ORDER source identity is retained. */
  fulfillmentRequestId?: number;
  /** Inline checkout passes pre-computed unpaid extra charges before fulfillmentCharges rows are inserted. */
  extraChargeUnpaid?: string | null;
  /** Inline checkout passes pre-computed total net extra charges before fulfillmentCharges rows are inserted. */
  extraChargeTotal?: string | null;
  /** Inline checkout passes pre-computed paid net extra charges before fulfillmentCharges rows are inserted. */
  extraChargePaid?: string | null;
  /** Zero Dead-Ends: when held COUNTER fee < actual courier fee, allow shop to absorb the positive difference. */
  absorbHeldFeeDifferenceByShop?: boolean;
  /** التحصيل الذرّي لأمانة أجرة التوصيل (COUNTER) أثناء الإسناد مباشرةً. */
  deliveryFeeTender?: DeliveryFeeTender | null;
}

export async function dispatchInvoiceToDelivery(
  input: DispatchInvoiceInput,
  actor: DeliveryTxActor,
) {
  const result = await retryOnDeadlock(() =>
    withTx((tx) => dispatchInvoiceInTx(tx, input, actor)),
  );
  publishRealtimeEvent(
    REALTIME_EVENT_TYPES.DELIVERY_DISPATCHED,
    {
      deliveryId: result.consignmentId,
      invoiceId: result.invoiceId,
      orderId: input.onlineOrderId ? Number(input.onlineOrderId) : undefined,
      trackingNumber: result.consignmentNumber,
      driverId: input.assignedUserId ?? input.partyId,
      branchId: result.branchId,
    },
    { branchId: result.branchId },
  );
  const { branchId, ...ret } = result;
  return ret;
}

/**
 * ش٧ — الجسم داخل معاملةٍ قائمة (استخراجٌ ميكانيكيّ بصفر تغيير سلوكيّ، نمط checkoutReceptionInTx).
 *
 * **لماذا يلزم داخل المعاملة:** طلب توصيلٍ بالدفع عند الاستلام يُنشئ فاتورةً **غير مدفوعة**
 * (النقد ليس في الدرج — الزبون سيدفع للمندوب). لو وقع الإسناد في معاملةٍ تالية لكانت هناك
 * نافذةٌ تكون فيها الفاتورة بلا دافعٍ ولا حاملٍ للعهدة = **مالٌ بلا مالك** (نصّ المالك: لا
 * دينار بلا مسار). داخل نفس المعاملة: إمّا فاتورةٌ وعهدةُ مندوبٍ معاً، أو لا شيء.
 */
export async function dispatchInvoiceInTx(
  tx: Parameters<Parameters<typeof withTx>[0]>[0],
  input: DispatchInvoiceInput,
  actor: DeliveryTxActor,
  shipment?: ShipmentDispatchContext,
) {
  try {
    const normalizedTrackingRef = normalizeExternalTrackingRef(
      input.externalTrackingRef,
    );
    const feeCollection = input.feeCollection ?? "COURIER";
    // Scope and membership are checked before replay, including cancelled shipments.
    const preview = (
      await tx
        .select({
          branchId: invoices.branchId,
          sourceType: invoices.sourceType,
          deliveryFree: invoices.deliveryFree,
          deliveryFee: invoices.deliveryFee,
          deliveryWaivedAmount: invoices.deliveryWaivedAmount,
          deliveryGovernorate: invoices.deliveryGovernorate,
        })
        .from(invoices)
        .where(eq(invoices.id, input.invoiceId))
        .limit(1)
    )[0];
    if (!preview)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر إسناد الفاتورة",
          why: "الفاتورة غير موجودة",
          doThis: "حدّث القائمة واختر فاتورة موجودة",
        }),
      });
    if (
      actor.role !== "admin" &&
      (actor.branchId == null ||
        Number(preview.branchId) !== Number(actor.branchId))
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر إسناد الفاتورة",
          why: "الفاتورة تخص فرعاً آخر أو لا يوجد فرع مسند للموظف",
          doThis: "افتح الفاتورة من فرعها الصحيح",
        }),
      });
    }
    const existingMember = (
      await tx
        .select({ leaderId: deliveryShipmentMembers.leaderConsignmentId })
        .from(deliveryShipmentMembers)
        .innerJoin(
          deliveryConsignments,
          eq(deliveryConsignments.id, deliveryShipmentMembers.consignmentId),
        )
        .where(eq(deliveryConsignments.invoiceId, input.invoiceId))
        .limit(1)
    )[0];
    if (
      existingMember &&
      Number(existingMember.leaderId) !== shipment?.shipmentLeaderConsignmentId
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر إسناد فاتورة من شحنة مجمعة منفردة",
          why: "الفاتورة مرتبطة بشحنة تضم فواتير أخرى",
          doThis: "افتح تفاصيل الشحنة وأعد إسناد جميع فواتيرها معاً",
        }),
      });
    }
    const payloadHash = idempotencyHash({
    ...(input.collectCreditOnDelivery === true ? { collectCreditOnDelivery: true } : {}),
    ...(input.absorbHeldFeeDifferenceByShop === true ? { absorbHeldFeeDifferenceByShop: true } : {}),
      invoiceId: Number(input.invoiceId),
      partyId: Number(input.partyId),
      deliveryFee:
        input.deliveryFee == null
          ? null
          : toDbMoney(round2(money(input.deliveryFee))),
      feeCollection,
      recipientName: input.recipientName ?? null,
      recipientPhone: input.recipientPhone ?? null,
      deliveryAddress: input.deliveryAddress ?? null,
      governorate: input.governorate ?? null,
      latitude: input.latitude ?? null,
      longitude: input.longitude ?? null,
      onlineOrderId: input.onlineOrderId ?? null,
      assignedUserId: input.assignedUserId ?? null,
      externalTrackingRef: normalizedTrackingRef,
      ...(input.fulfillmentRequestId != null
        ? { fulfillmentRequestId: input.fulfillmentRequestId }
        : {}),
      ...(input.extraChargeUnpaid != null && money(input.extraChargeUnpaid).gt(0)
        ? { extraChargeUnpaid: toDbMoney(round2(money(input.extraChargeUnpaid))) }
        : {}),
      ...(input.extraChargeTotal != null && money(input.extraChargeTotal).gt(0)
        ? { extraChargeTotal: toDbMoney(round2(money(input.extraChargeTotal))) }
        : {}),
      ...(input.extraChargePaid != null && money(input.extraChargePaid).gt(0)
        ? { extraChargePaid: toDbMoney(round2(money(input.extraChargePaid))) }
        : {}),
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
    });
    if (input.clientRequestId) {
      const existingId = await checkIdempotency(
        tx,
        "delivery.dispatchInvoice",
        input.clientRequestId,
        payloadHash,
      );
      if (existingId != null) {
        await repairDeliveryCustodyFromRecordedEventsTx(tx, existingId);
        const cn = (
          await tx
            .select()
            .from(deliveryConsignments)
            .where(eq(deliveryConsignments.id, existingId))
            .limit(1)
        )[0];
        return {
          consignmentId: existingId,
          consignmentNumber: cn?.consignmentNumber ?? "",
          invoiceId: Number(cn?.invoiceId ?? 0),
          codAmount: String(cn?.codAmount ?? "0"),
          deliveryFee: String(cn?.deliveryFee ?? "0"),
          branchId: Number(preview.branchId),
          idempotentReplay: true as const,
        };
      }
    }

    let prelockedFeeTender: PrelockedDeliveryFeeTender | null = null;
    let prelockedFeeDelta = money(0);
    if (
      input.deliveryFeeTender != null &&
      feeCollection === "COUNTER" &&
      shipment?.sharedTrackingLeaderId == null
    ) {
      const previewHeld =
        (
          await loadInvoiceDeliveryFeeHeldTx(tx, [input.invoiceId], {
            lock: false,
          })
        ).get(input.invoiceId) ?? money(0);
      const previewParty = (
        await tx
          .select({ defaultFee: deliveryParties.defaultFee })
          .from(deliveryParties)
          .where(eq(deliveryParties.id, input.partyId))
          .limit(1)
      )[0];
      const previewFree =
        preview.deliveryFree === true || shipment?.groupDeliveryFree === true;
      const previewHeaderFee =
        !previewFree && previewHeld.isZero()
          ? round2(money(preview.deliveryFee ?? "0"))
          : money(0);
      if (!previewHeaderFee.gt(0)) {
        const previewGovTariff = await resolveGovernorateTariffFeeTx(
          tx,
          input.governorate ?? preview.deliveryGovernorate,
          Number(preview.branchId),
        );
        const previewExplicitFee =
          input.deliveryFee != null ? round2(money(input.deliveryFee)) : null;
        const previewPartyDefault = round2(money(previewParty?.defaultFee ?? "0"));
        const previewWaived = round2(money(preview.deliveryWaivedAmount ?? "0"));
        const previewFee =
          previewFree &&
          (previewExplicitFee == null || previewExplicitFee.isZero())
            ? previewWaived.gt(0)
              ? previewWaived
              : previewGovTariff.gt(0)
                ? previewGovTariff
                : previewPartyDefault
            : previewExplicitFee != null
              ? previewExplicitFee
              : previewGovTariff.gt(0)
                ? previewGovTariff
                : previewPartyDefault;
        const deltaPreview = round2(previewFee.minus(previewHeld));
        if (deltaPreview.gt(0)) {
          prelockedFeeDelta = deltaPreview;
          prelockedFeeTender = await prelockDeliveryFeeTenderTx(tx, {
            branchId: Number(preview.branchId),
            amount: deltaPreview,
            tender: input.deliveryFeeTender,
            actor: {
              ...actor,
              branchId: Number(actor.branchId ?? preview.branchId),
            },
            defaultChannel: input.deliveryFeeTender.channel ?? "SALES_COLLECTION",
            preferredShiftType:
              preview.sourceType === "WORKORDER" ? "RECEPTION" : "RETAIL",
          });
        }
      }
    }

    // ترتيب أقفال موحّد مع dispatchToDelivery: الجهة ← الفاتورة (لا جمود متبادل).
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
    const externalTrackingRef =
      shipment?.sharedTrackingLeaderId == null
        ? requireExternalTrackingRef(party.partyType, normalizedTrackingRef)
        : null;
    if (shipment?.sharedTrackingLeaderId != null) {
      const leader = (
        await tx
          .select()
          .from(deliveryConsignments)
          .where(eq(deliveryConsignments.id, shipment.sharedTrackingLeaderId))
          .for("update")
          .limit(1)
      )[0];
      const leaderMember = (
        await tx
          .select()
          .from(deliveryShipmentMembers)
          .where(
            eq(
              deliveryShipmentMembers.consignmentId,
              shipment.sharedTrackingLeaderId,
            ),
          )
          .limit(1)
      )[0];
      const retainedInvoice =
        shipment.retainedShipmentLeader && leader
          ? (
              await tx
                .select({ status: invoices.status })
                .from(invoices)
                .where(eq(invoices.id, Number(leader.invoiceId)))
                .for("update")
                .limit(1)
            )[0]
          : null;
      const retainedClosedLeader =
        !!retainedInvoice &&
        isDeadInvoiceStatus(retainedInvoice.status) &&
        !!leader &&
        ["CANCELLED", "RETURNED"].includes(leader.parcelStatus);
      if (
        !leader ||
        !leaderMember ||
        Number(leaderMember.leaderConsignmentId) !== Number(leader.id) ||
        Number(leader.partyId) !== input.partyId ||
        Number(leader.branchId) !== Number(preview.branchId) ||
        shipment.shipmentLeaderConsignmentId !== Number(leader.id) ||
        normalizedTrackingRef != null ||
        input.deliveryFee == null ||
        !round2(money(input.deliveryFee ?? "0")).isZero() ||
        (feeCollection !== "COURIER" &&
          !(feeCollection === "SHOP" && leader.feeCollection === "SHOP")) ||
        (leader.parcelStatus !== "OUT_FOR_DELIVERY" && !retainedClosedLeader)
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر ربط الفاتورة بالشحنة",
            why: "قائد الشحنة أو جهتها أو فرعها أو أجرتها غير متطابق",
            doThis: "أعد إسناد الشحنة كاملة من نافذة التوصيل",
          }),
        });
      }
      requireExternalTrackingRef(party.partyType, leader.externalTrackingRef);
    }
    await validateDeliveryDriverTx(tx, input, Number(preview.branchId));
    const assignedUserId = input.assignedUserId ?? null;

    const linkedOrders = await tx
      .select()
      .from(workOrders)
      .where(eq(workOrders.invoiceId, input.invoiceId))
      .orderBy(asc(workOrders.id))
      .for("update");
    // ترتيب الأقفال الموحّد: الجهة ← أمر الشغل ← الإرسالية ← الفاتورة.
    const already = (
      await tx
        .select()
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.invoiceId, input.invoiceId))
        .for("update")
        .limit(1)
    )[0];
    const inv = (
      await tx
        .select()
        .from(invoices)
        .where(eq(invoices.id, input.invoiceId))
        .for("update")
        .limit(1)
    )[0];
    if (!inv)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "الفاتورة غير موجودة",
      });
    const linkedOrder =
      inv.sourceType === "WORKORDER" && linkedOrders.length === 1
        ? linkedOrders[0]
        : undefined;
    await assertNoPendingHeldFeeRefundTx(tx, { invoiceId: Number(inv.id) });
    if (
      inv.sourceType === "WORKORDER" &&
      (!linkedOrder ||
        linkedOrder.branchId !== inv.branchId ||
        linkedOrder.invoiceId !== inv.id)
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر ربط أمر الشغل بالإرسالية",
          why: "فاتورة الخدمة لا ترتبط بأمر شغل واحد موثوق في الفرع نفسه",
          doThis: "اطلب من المسؤول مراجعة رابط أمر الشغل الأصلي قبل الإرسال",
        }),
      });
    // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران الفروع (owner مُطبَّع ⇒ admin)؛
    // المدير صار مقيَّداً بفرعه فيَخضع لفحص المطابقة أدناه (كان `|| manager` يُعفيه).
    const elevated = actor.role === "admin";
    if (
      !elevated &&
      actor.branchId != null &&
      Number(inv.branchId) !== actor.branchId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "لا يمكنك إسناد فاتورة فرعٍ آخر",
      });
    }
    if (
      party.branchId != null &&
      Number(party.branchId) !== Number(inv.branchId)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "جهة التوصيل لا تخصّ فرع الفاتورة",
      });
    }
    if (
      inv.status === "CANCELLED" ||
      inv.status === "RETURNED" ||
      inv.status === "SUPERSEDED"
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا تُسنَد فاتورة ملغاة أو مرتجعة أو مستبدلة للتوصيل",
      });
    }
    // مراجعة عدائية ٩/٨ — ازدواج عهدة عبر القناتين: فاتورة طلب متجر (ONLINE) عهدتها تُدار من
    // مسار المتجر (تأكيد المندوب في «توصيلاتي» يرفعها بمفتاح ONLINE_COD_CUSTODY) — إسنادُها
    // إرساليةً هنا يرفعها **ثانيةً** بمفتاح dedupe مختلف ⇒ رصيد المندوب ضعف النقد الذي بيده،
    // وإرسالية لا تُسوَّى أبداً (متبقّي الفاتورة يصفر من الجهة الأخرى).
    if (inv.sourceType === "ONLINE" && input.onlineOrderId == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "فاتورة طلب متجر إلكتروني — إسناد المندوب من شاشة طلبات المتجر لا من هنا (عهدتها تُدار هناك)",
      });
    }
    if (already) {
      const member = (
        await tx
          .select()
          .from(deliveryShipmentMembers)
          .where(eq(deliveryShipmentMembers.consignmentId, Number(already.id)))
          .for("update")
          .limit(1)
      )[0];
      if (
        member &&
        Number(member.leaderConsignmentId) !==
          shipment?.shipmentLeaderConsignmentId
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر إسناد فاتورة من شحنة مجمعة منفردة",
            why: "الفاتورة مرتبطة بشحنة تضم فواتير أخرى",
            doThis: "افتح تفاصيل الشحنة وأعد إسناد جميع فواتيرها معاً",
          }),
        });
      }
    }
    const heldReturnReissue =
      already != null &&
      shipment?.heldReturnReissue === true &&
      (await heldCustomerParcelReissueTx(tx, already));
    if (shipment?.heldReturnReissue && !heldReturnReissue)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذرت إعادة إرسال العهدة المستلمة",
          why: "لا يوجد استلام فعلي صالح أو بقي نقد/تاريخ أجرة مرتبط بالناقل الأصلي",
          doThis:
            "سوّ حقوق الناقل من محطة التحصيل، أو افتح معالجة نقص MISSING_HELD مرتبطة بالمصدر لإعادة إرسال نفس العهدة بلا صرف مخزون جديد",
        }),
      });
    if (
      already &&
      !heldReturnReissue &&
      !(
        (already.status === "CANCELLED" || already.status === "RETURNED") &&
        (already.parcelStatus === "CANCELLED" ||
          already.parcelStatus === "RETURNED") &&
        already.moneyStatus === "CANCELLED"
      )
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `الفاتورة مُسنَدة أصلاً للإرسالية ${already.consignmentNumber}`,
      });
    }
    if (
      already &&
      (!round2(money(already.collectedAmount ?? "0")).isZero() ||
        already.remittanceId != null)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "الإرسالية الملغاة تحمل تحصيلاً أو توريداً؛ لا يمكن إعادة تنشيطها",
      });
    }
    // Check the current receipts after invoice locks, including when an earlier preview established a snapshot.
    let held =
      (await loadInvoiceDeliveryFeeHeldTx(tx, [input.invoiceId])).get(
        input.invoiceId,
      ) ?? money(0);
    const isFollower = shipment?.sharedTrackingLeaderId != null;
    const isFreeDelivery =
      inv.deliveryFree === true || shipment?.groupDeliveryFree === true;
    const headerBilledDeliveryFeeD = !isFreeDelivery && held.isZero()
      ? round2(money(inv.deliveryFee ?? "0"))
      : money(0);
    if (
      !isFollower &&
      headerBilledDeliveryFeeD.gt(0) &&
      (input.feeCollection === "COURIER" || input.feeCollection === "COUNTER")
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر إسناد الفاتورة بتحصيل أجرة مزدوج على الزبون",
          why: `الفاتورة ${inv.invoiceNumber} تتضمن أجرة توصيل مدرجة ضمن إجماليها (${headerBilledDeliveryFeeD.toFixed(2)} د.ع)، واختيار تحصيلها عبر ${input.feeCollection === "COUNTER" ? "الكاونتر" : "المندوب"} يحمّل الزبون الأجرة مرتين`,
          doThis:
            "اترك تحصيل الأجرة مضبوطاً تلقائياً لصالح المندوب من قيمة الفاتورة دون مطالبة الزبون مرة ثانية",
        }),
      });
    }
    const resolvedGovernorate = resolveEffectiveGovernorate(
      input.governorate,
      inv.deliveryGovernorate,
      input.deliveryAddress ?? inv.deliveryAddress,
    );
    const explicitInputFee =
      input.deliveryFee != null ? round2(money(input.deliveryFee)) : null;
    if (explicitInputFee != null && explicitInputFee.lt(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "أجرة التوصيل لا تصحّ أن تكون سالبة",
      });
    }

    const waivedOnInv = round2(money(inv.deliveryWaivedAmount ?? "0"));
    const plannedOnInv = round2(money(inv.plannedDeliveryFee ?? "0"));
    const govTariff = await resolveGovernorateTariffFeeTx(
      tx,
      resolvedGovernorate,
      Number(inv.branchId),
    );
    const partyDefault = round2(money(party.defaultFee ?? "0"));
    const invoiceGoodsRemainingEst = round2(
      Decimal.max(
        0,
        money(inv.total)
          .minus(money(inv.returnedTotal ?? "0"))
          .minus(money(inv.paidAmount ?? "0")),
      ),
    );
    const autoShopForPrepaid =
      !isFollower &&
      input.feeCollection == null &&
      (inv.deliveryFeeCollection == null ||
        inv.deliveryFeeCollection === "SHOP" ||
        (inv.deliveryFeeCollection === "COURIER" && !plannedOnInv.gt(0))) &&
      held.isZero() &&
      inv.paymentMode !== "CREDIT" &&
      invoiceGoodsRemainingEst.isZero() &&
      round2(money(input.extraChargeUnpaid ?? "0")).isZero() &&
      (Boolean(explicitInputFee?.gt(0)) ||
        plannedOnInv.gt(0) ||
        govTariff.gt(0) ||
        partyDefault.gt(0));

    const effectiveFeeCollection: "COURIER" | "COUNTER" | "SHOP" =
      isFreeDelivery && held.isZero()
        ? "SHOP"
        : isFollower && inv.deliveryFree === true && held.isZero()
          ? "SHOP"
          : headerBilledDeliveryFeeD.gt(0) && input.feeCollection == null
            ? "SHOP"
            : autoShopForPrepaid
              ? "SHOP"
              : feeCollection;

    let fee: Decimal;
    if (isFollower) {
      fee = round2(money(input.deliveryFee ?? "0"));
    } else if (
      isFreeDelivery &&
      (explicitInputFee == null || explicitInputFee.isZero())
    ) {
      fee = waivedOnInv.gt(0)
        ? waivedOnInv
        : plannedOnInv.gt(0)
          ? plannedOnInv
          : govTariff.gt(0)
            ? govTariff
            : partyDefault;
    } else if (
      headerBilledDeliveryFeeD.gt(0) &&
      (explicitInputFee == null || explicitInputFee.isZero())
    ) {
      fee = headerBilledDeliveryFeeD;
    } else if (
      autoShopForPrepaid &&
      (explicitInputFee == null || explicitInputFee.isZero())
    ) {
      fee = plannedOnInv.gt(0)
        ? plannedOnInv
        : govTariff.gt(0)
          ? govTariff
          : partyDefault;
    } else if (explicitInputFee != null) {
      fee = explicitInputFee;
    } else {
      fee = govTariff.gt(0) ? govTariff : partyDefault;
    }
    if (fee.lt(0))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "أجرة التوصيل لا تصحّ أن تكون سالبة",
      });
    if (
      !isFollower &&
      effectiveFeeCollection === "SHOP" &&
      actor.canWaiveShipping === false &&
      !autoShopForPrepaid
    ) {
      if (!isFreeDelivery && !headerBilledDeliveryFeeD.gt(0)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا تملك صلاحية منح توصيل مجاني على حساب المكتبة",
            why: `الفاتورة ${inv.invoiceNumber} غير مشمولة بعرض أو كوبون توصيل مجاني فعّال، والإعفاء اليدوي من أجرة التوصيل مقيّد بصلاحية الإدارة`,
            doThis:
              "إذا دفع الزبون أجرة التوصيل مع الفاتورة فاقبضها من نافذة تحصيل الفاتورة أولاً، أو اختر تحصيلها عبر المندوب عند التسليم، أو اطلب اعتماد المدير",
          }),
        });
      }
      const authorizedHeaderCapD = round2(headerBilledDeliveryFeeD.plus(waivedOnInv));
      if (headerBilledDeliveryFeeD.gt(0) && !isFreeDelivery && fee.gt(authorizedHeaderCapD)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر تجاوز أجرة التوصيل المقبوضة في الفاتورة",
            why: `أجرة المندوب المُدخلة (${fee.toFixed(2)} د.ع) تتجاوز السقف المعتمد للشحن بالفاتورة (${authorizedHeaderCapD.toFixed(2)} د.ع) مما يحمّل المكتبة فرقاً غير مصرّح به`,
            doThis: `اضبط أجرة التوصيل على ${authorizedHeaderCapD.toFixed(2)} د.ع أو اطلب إسنادها عبر مدير مفوّض`,
          }),
        });
      }
      if (isFreeDelivery) {
        const officialCapD = Decimal.max(waivedOnInv, govTariff, partyDefault);
        if (officialCapD.gt(0) && fee.gt(officialCapD)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذر تجاوز التسعيرة المعتمدة لأجرة التوصيل على المكتبة",
              why: `أجرة المندوب المُدخلة (${fee.toFixed(2)} د.ع) تتجاوز السقف الرسمي المعتمد (${officialCapD.toFixed(2)} د.ع) في طلب تتحمّل المكتبة أجرته`,
              doThis: `اضبط أجرة التوصيل على التسعيرة المعتمدة (${officialCapD.toFixed(2)} د.ع) أو اطلب اعتماد مدير مفوّض`,
            }),
          });
        }
      }
    }
    if (!isFollower && isFreeDelivery && fee.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر إسناد طلب التوصيل المجاني بدون أجرة المندوب",
          why: `الطلب ${inv.invoiceNumber} مشمول بعرض التوصيل المجاني على المكتبة، وأجرة المندوب المحددة تساوي 0.00 د.ع`,
          doThis:
            "أدخل أجرة جهة التوصيل الفعلية (أكبر من صفر) أو اختر محافظة ذات تسعيرة فعالة لحفظ حق المندوب عند التسليم",
        }),
      });
    }

    let collectedFeeD = money(0);
    let collectedFeeReceiptId: number | null = null;
    if (
      !isFollower &&
      effectiveFeeCollection === "COUNTER" &&
      input.deliveryFeeTender != null &&
      fee.gt(held)
    ) {
      const delta = round2(fee.minus(held));
      if (!prelockedFeeTender || !delta.eq(prelockedFeeDelta)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "تغيّر مبلغ أمانة التوصيل المطلوب تحصيله؛ أعد المحاولة",
        });
      }
      const recordedFee = await recordDeliveryFeeHeldInTx(tx, {
        branchId: Number(inv.branchId),
        shiftId: prelockedFeeTender.shiftId,
        invoiceId: Number(inv.id),
        tender: input.deliveryFeeTender,
        prelockedTender: prelockedFeeTender,
        amount: delta,
        actorUserId: actor.userId,
        actorRole: (actor as { role?: string }).role ?? "cashier",
        preferredShiftType:
          inv.sourceType === "WORKORDER" ? "RECEPTION" : "RETAIL",
        bindExternalAttempt: true,
        description: `أمانة أجرة توصيل — إسناد الفاتورة ${inv.invoiceNumber}`,
      });
      collectedFeeD = delta;
      collectedFeeReceiptId = recordedFee.receiptId;
      held = round2(held.plus(delta));
    }

    let absorbedHeldFeeDifference = money(0);
    if (effectiveFeeCollection === "COUNTER") {
      if (fee.lte(0) || !held.eq(fee)) {
        if (
          fee.gt(0) &&
          held.gt(0) &&
          fee.gt(held) &&
          input.absorbHeldFeeDifferenceByShop === true
        ) {
          absorbedHeldFeeDifference = round2(fee.minus(held));
        } else {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: held.gt(0)
              ? appErrorMessage({
                  what: "تعذر إسناد الفاتورة لاختلاف أمانة أجرة التوصيل",
                  why: `أمانة الأجرة المقبوضة (${held.toFixed(2)}) يجب أن تساوي الأجرة (${fee.toFixed(2)}) — الفرق ${fee.minus(held).abs().toFixed(2)} د.ع`,
                  doThis: fee.gt(held)
                    ? `فعّل خيار «تحمّل المكتبة لفرق الأجرة (${fee.minus(held).toFixed(2)} د.ع)»، أو اجعل الأجرة ${held.toFixed(2)}`
                    : `اجعل الأجرة ${held.toFixed(2)} أو ردّ فائض الأمانة (${held.minus(fee).toFixed(2)} د.ع) أولاً`,
                })
              : appErrorMessage({
                  what: "تعذر اختيار أجرة مقبوضة في الاستقبال بلا قبض مسبق",
                  why: "«مقبوضة في الاستقبال» تتطلّب قبض الأجرة مع الطلب نفسه ولا يوجد إيصال أمانة أجرة مثبت على الفاتورة",
                  doThis:
                    "اقبض أجرة التوصيل من نافذة تحصيل الفاتورة أولاً، أو اختر «المندوب من الزبون» / «على المكتبة»",
                }),
          });
        }
      }
    } else {
      if (!held.isZero()) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر إسناد الفاتورة مع أمانة أجرة سابقة",
            why: held.gt(0)
              ? `توجد أمانة أجرة ${held.toFixed(2)} مقبوضة في الاستقبال على هذه الفاتورة ولا يمكن تحويلها إلى أجرة يقبضها المندوب أو تتحملها المكتبة`
              : "صافي أمانة أجرة الفاتورة سالب ويحتاج مراجعة سندات الأجرة",
            doThis: held.gt(0)
              ? `اختر «مقبوضة في الاستقبال» بأجرة ${held.toFixed(2)}، أو اطلب من المدير تسوية أمانة الأجرة قبل الإسناد`
              : "اطلب من المدير مراجعة سندات قبض وصرف أجرة هذه الفاتورة قبل الإسناد",
          }),
        });
      }
    }

    if (
      !isFollower &&
      isFreeDelivery &&
      fee.gt(0) &&
      round2(money(inv.deliveryWaivedAmount ?? "0")).lte(0)
    ) {
      await tx
        .update(invoices)
        .set({ deliveryWaivedAmount: toDbMoney(fee) })
        .where(eq(invoices.id, Number(inv.id)));
    }
    if (resolvedGovernorate && !inv.deliveryGovernorate) {
      await tx
        .update(invoices)
        .set({ deliveryGovernorate: resolvedGovernorate })
        .where(eq(invoices.id, Number(inv.id)));
    }
    await assertExternalTrackingRefAvailable(
      tx,
      Number(input.partyId),
      externalTrackingRef,
      already != null ? Number(already.id) : null,
    );

    const draftRow = (
      await tx
        .select({ id: receptionDrafts.id })
        .from(receptionDrafts)
        .where(
          or(
            eq(receptionDrafts.committedInvoiceId, input.invoiceId),
            eq(receptionDrafts.committedPrintInvoiceId, input.invoiceId),
          ),
        )
        .limit(1)
    )[0];
    const siblingRows = await assertSiblingsReady(tx, {
      draftId: draftRow ? Number(draftRow.id) : null,
      branchId: Number(inv.branchId),
      orderNumber: inv.invoiceNumber,
      checkBaseCodeFamily: true,
      confirmed: input.partialDispatchConfirmed === true,
      action: "dispatch",
    });

    // COD = ما تبقّى على الفاتورة فقط (مالُنا). الأجرة **ليست** جزءاً منه — تمريرٌ للمندوب.
    // مراجعة عدائية ٩/٨: يُطرح returnedTotal أيضاً — مرتجعٌ جزئي قبل الإسناد كان يُنتج codAmount
    // منتفخاً بقيمته ⇒ عهدة وهمية على المندوب لا يمكن توريدها (حزام التوريد يسقفها بمتبقّي
    // الفاتورة الحيّ) فتعلق PARTIAL للأبد.
    const priorWrittenOff = await getInvoiceBadDebtWriteOffTotalTx(tx, input.invoiceId);
    const remaining = round2(
      money(inv.total)
        .minus(money(inv.returnedTotal ?? "0"))
        .minus(money(inv.paidAmount ?? "0"))
        .minus(priorWrittenOff),
    );
    if (remaining.lt(0))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "الفاتورة مدفوعةٌ بأكثر من قيمتها — راجعها قبل الإسناد",
      });
    const canCollectInvoiceCharges =
      inv.paymentMode !== "CREDIT" || input.collectCreditOnDelivery === true;
    let extraUnpaid = money(0);
    let attachedInvoiceChargeRows: Array<typeof fulfillmentCharges.$inferSelect> = [];
    let invoiceChargeTotalNet = money(0);
    let invoiceChargePaidNet = money(0);
    if (input.extraChargeUnpaid != null) {
      extraUnpaid = round2(Decimal.max(0, money(input.extraChargeUnpaid)));
      invoiceChargeTotalNet =
        input.extraChargeTotal != null
          ? round2(Decimal.max(0, money(input.extraChargeTotal)))
          : extraUnpaid;
      invoiceChargePaidNet =
        input.extraChargePaid != null
          ? round2(Decimal.max(0, money(input.extraChargePaid)))
          : round2(Decimal.max(0, invoiceChargeTotalNet.minus(extraUnpaid)));
    } else {
      const invChargeRows = await tx
        .select()
        .from(fulfillmentCharges)
        .where(
          and(
            eq(fulfillmentCharges.invoiceId, Number(inv.id)),
            inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
          ),
        )
        .orderBy(asc(fulfillmentCharges.id))
        .for("update");
      const eligibleRows = invChargeRows.filter(
        (r) =>
          r.requestId == null ||
          (input.fulfillmentRequestId != null &&
            r.requestId !== input.fulfillmentRequestId),
      );
      const activeEventRows = eligibleRows.length
        ? await tx
            .select({
              consignmentId: deliveryConsignments.id,
              payload: deliveryEvents.payload,
            })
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
                already != null
                  ? sql`${deliveryConsignments.id} <> ${Number(already.id)}`
                  : undefined,
              ),
            )
        : [];
      const activeChargeIdSet = new Set<number>();
      for (const ev of activeEventRows) {
        const p = ev.payload as { chargeIds?: unknown } | null;
        if (Array.isArray(p?.chargeIds)) {
          for (const id of p.chargeIds) {
            if (typeof id === "number") activeChargeIdSet.add(id);
          }
        }
      }
      for (const r of invChargeRows) {
        invoiceChargeTotalNet = invoiceChargeTotalNet.plus(
          Decimal.max(0, money(r.amount).minus(r.refundedAmount ?? "0")),
        );
        invoiceChargePaidNet = invoiceChargePaidNet.plus(
          Decimal.max(0, money(r.paidAmount).minus(r.refundedAmount ?? "0")),
        );
      }
      attachedInvoiceChargeRows = eligibleRows.filter((r) => {
        if (activeChargeIdSet.has(r.id)) return false;
        return round2(Decimal.max(0, money(r.amount).minus(r.paidAmount))).gt(0);
      });
      extraUnpaid = round2(
        attachedInvoiceChargeRows.reduce(
          (sum, r) => sum.plus(Decimal.max(0, money(r.amount).minus(r.paidAmount))),
          money(0),
        ),
      );
    }
    const codAmount = !canCollectInvoiceCharges
      ? money(0)
      : round2(remaining.plus(extraUnpaid));
    if (input.fulfillmentRequestId != null) {
      const [request] = await tx
        .select()
        .from(fulfillmentRequests)
        .where(eq(fulfillmentRequests.id, input.fulfillmentRequestId))
        .limit(1);
      if (
        !request ||
        request.branchId !== inv.branchId ||
        (request.customerId ?? null) !== (inv.customerId ?? null) ||
        (already?.fulfillmentRequestId != null &&
          already.status !== "CANCELLED" &&
          already.status !== "RETURNED" &&
          already.fulfillmentRequestId !== request.id)
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر ربط الشحنة بطلب التجهيز",
            why: "الطلب أو العميل أو الفرع لا يطابق الفاتورة والإرسالية",
            doThis: "حدّث طلب التجهيز واختر مستندات العميل والفرع نفسيهما",
          }),
        });
    }
    const codPositive = codAmount.gt(0);
    // الأجرة تُصرَف الآن حين لا توريدَ يُنتظَر (نفس قاعدة dispatch.ts). بعد حظر COUNTER (ش٠)
    // بقي مسارٌ واحد للصرف الفوريّ: SHOP بفاتورةٍ مدفوعة كاملاً (codAmount=0) — لا توريد يُخصم منه.
    // تدقيق ٦/٨ (ث١): الشرط القديم `SHOP && !codPositive` كان يستثني COUNTER تماماً — وفاتورة
    // الاستقبال المدفوعة كاملاً تُنتج codAmount=0 فتولد الإرسالية DELIVERED ولا يراها التوريد
    // أبداً ⇒ أجرةٌ قبضناها من الزبون أمانةً **لا تصل المندوب إطلاقاً** وتبقى في الدرج بلا
    // مالك. مطابقةٌ الآن لمسار أمر الشغل (dispatch.ts): COUNTER تُصرف فوراً دائماً (قبضناها
    // بالفعل)، وSHOP تُصرف حين لا توريدَ يُخصم منه.
    // Match TIMESTAMP(0) before both writes; MySQL may round fractional seconds.
    const dispatchedAt = new Date(Math.floor(Date.now() / 1_000) * 1_000);
    let consignmentId: number;
    let consignmentNumber: string;
    if (already) {
      assertConsignmentStatusTransition(already.status, "DISPATCHED");
      consignmentId = Number(already.id);
      consignmentNumber = already.consignmentNumber;
      await tx
        .update(deliveryConsignments)
        .set({
          ...(linkedOrder ? { workOrderId: linkedOrder.id } : {}),
          ...(input.fulfillmentRequestId != null
            ? { fulfillmentRequestId: input.fulfillmentRequestId }
            : {}),
          branchId: Number(inv.branchId),
          partyId: input.partyId,
          assignedUserId,
          endCustomerId: inv.customerId ?? null,
          codAmount: toDbMoney(codAmount),
          collectedAmount: "0",
          // The replacement claim already excludes all historical counter receipts.
          // Preserve their events, but do not subtract the old claim's offset again.
          counterSettledAmount: "0",
          codClaimVersion: already.codClaimVersion + 1,
          deliveryFee: toDbMoney(fee),
          feeCollection: effectiveFeeCollection,
          feeSettledAt: null,
          recipientName: input.recipientName ?? inv.contactName ?? null,
          recipientPhone: input.recipientPhone ?? inv.contactPhone ?? null,
          deliveryAddress: input.deliveryAddress ?? inv.deliveryAddress ?? null,
          governorate: resolvedGovernorate ?? already.governorate ?? null,
          latitude: input.latitude ?? null,
          longitude: input.longitude ?? null,
          externalTrackingRef,
          notes: input.notes ?? already.notes ?? null,
          parcelStatus: "OUT_FOR_DELIVERY",
          moneyStatus: codPositive ? "UNSETTLED" : "NOT_APPLICABLE",
          status: "DISPATCHED",
          remittanceId: null,
          dispatchedBy: actor.userId,
          dispatchedAt,
          acceptedAt: null,
          pickedUpAt: null,
          outForDeliveryAt: dispatchedAt,
          settledAt: codPositive ? null : dispatchedAt,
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
        .where(eq(deliveryConsignments.id, consignmentId));
    } else {
      consignmentNumber = await resolveConsignmentNumber(
        tx,
        inv.invoiceNumber,
        Number(inv.branchId),
      );
      const cnRes = await tx.insert(deliveryConsignments).values({
        fulfillmentRequestId: input.fulfillmentRequestId ?? null,
        consignmentNumber,
        branchId: Number(inv.branchId),
        partyId: input.partyId,
        invoiceId: Number(inv.id),
        workOrderId: linkedOrder?.id ?? null,
        sourceType:
          input.onlineOrderId != null
            ? "ONLINE_ORDER"
            : linkedOrder
              ? "WORK_ORDER"
              : "INVOICE",
        sourceId:
          input.onlineOrderId != null
            ? Number(input.onlineOrderId)
            : linkedOrder
              ? linkedOrder.id
              : Number(inv.id),
        assignedUserId,
        endCustomerId: inv.customerId ?? null,
        codAmount: toDbMoney(codAmount),
        collectedAmount: "0",
        deliveryFee: toDbMoney(fee),
        feeCollection: effectiveFeeCollection,
        feeSettledAt: null,
        recipientName: input.recipientName ?? inv.contactName ?? null,
        recipientPhone: input.recipientPhone ?? inv.contactPhone ?? null,
        deliveryAddress: input.deliveryAddress ?? inv.deliveryAddress ?? null,
        governorate: resolvedGovernorate,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
        notes: input.notes ?? null,
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: codPositive ? "UNSETTLED" : "NOT_APPLICABLE",
        // اكتمال الدفع لا يثبت وصول الطرد؛ أبقه تشغيلياً مع المندوب حتى ختم التسليم.
        status: "DISPATCHED",
        settledAt: codPositive ? null : dispatchedAt,
        dispatchedBy: actor.userId,
        dispatchedAt,
        outForDeliveryAt: dispatchedAt,
        externalTrackingRef,
      });
      consignmentId = extractInsertId(cnRes);
    }

    // Slice DFP1 (٣٠/٨/٢٦) — SLA على عمر الطرود المفتوحة (نفس القرار على مسار الفواتير).
    // ⚠️ خارج بلوك `codPositive` عمداً: طردٌ سابقٌ بـCOD صفريّ متأخر لا يمنع تلقائياً، لكنّ الطرد
    // الأقدم عادةً بـCOD موجب ⇒ الحارس يمسك الحالة الحقيقيّة، وترك الفحص عاماً أخفّ في المستقبل
    // إن قرّر المالك توسيع التعريف.
    await assertNoStaleOpenParcelsTx(tx, party);
    if (codPositive) {
      // تدقيق ٦/٨ (ث٧): `floatLimit` كان يُدخَل في شاشة الجهة ولا يقرؤه أيّ مسار إسناد ⇒ سقفٌ
      // مسرحيّ. يُنفَّذ الآن: عهدةٌ تتجاوز السقف تُرفض (تراكمُ نقدٍ بيد مندوبٍ بلا حدّ = خطر).
      // مراجعة PR #495: الحارس صار **مشتركاً** (parties.assertFloatLimit) فلا ينحرف مساران.
      await assertFloatLimitTx(tx, party, codAmount);
      await appendDeliveryLedgerEntry(tx, {
        eventKey: already
          ? `CN:${consignmentId}:COD_ASSIGNED:REACTIVATED:${input.clientRequestId ?? dispatchedAt.getTime()}`
          : `CN:${consignmentId}:COD_ASSIGNED`,
        partyId: input.partyId,
        consignmentId,
        branchId: Number(inv.branchId),
        entryType: "COD_ASSIGNED",
        amount: toDbMoney(codAmount),
        actorUserId: actor.userId,
      });
    }

    if (already) {
      await appendDeliveryEvent(tx, {
        eventKey: `CN:${consignmentId}:CLAIM_REACTIVATED:${input.clientRequestId ?? dispatchedAt.getTime()}`,
        consignmentId,
        eventType: "COD_CLAIM_CHANGED",
        actorUserId: actor.userId,
        payload: {
          invoiceId: Number(inv.id),
          claimVersion: already.codClaimVersion + 1,
          ackRequired: true,
        },
      });
    }

    if (inv.paymentMode === "CREDIT") await recordCreditCollectionChoiceTx(tx, {
      consignmentId, collectCreditOnDelivery: input.collectCreditOnDelivery === true, actorUserId: actor.userId,
      eventKey: `CN:${consignmentId}:CREDIT_TERMS:ASSIGN:${input.clientRequestId ?? dispatchedAt.getTime()}`,
    });
    if (
      input.extraChargeUnpaid == null &&
      canCollectInvoiceCharges &&
      attachedInvoiceChargeRows.length > 0
    ) {
      await appendDeliveryEvent(tx, {
        eventKey: already
          ? `FULFILLMENT_CHARGES_ASSIGNED:INV:${inv.id}:CN:${consignmentId}:${input.clientRequestId ?? dispatchedAt.getTime()}`
          : `FULFILLMENT_CHARGES_ASSIGNED:INV:${inv.id}:CN:${consignmentId}`,
        consignmentId,
        eventType: "FULFILLMENT_CHARGES_ASSIGNED",
        actorUserId: actor.userId,
        payload: {
          invoiceIds: [Number(inv.id)],
          chargeIds: attachedInvoiceChargeRows.map((c) => c.id),
        },
      });
    }
    const assignmentEventKey = already
      ? `CN:${consignmentId}:ASSIGNMENT_REACTIVATED:${input.clientRequestId ?? dispatchedAt.getTime()}`
      : `CN:${consignmentId}:OUT_FOR_DELIVERY`;
    const assignmentEventId = await appendDeliveryEvent(tx, {
      eventKey: assignmentEventKey,
      consignmentId,
      eventType: already ? "ASSIGNMENT_REACTIVATED" : "OUT_FOR_DELIVERY",
      fromParcelStatus: already?.parcelStatus ?? null,
      toParcelStatus: "OUT_FOR_DELIVERY",
      fromMoneyStatus: already?.moneyStatus ?? null,
      toMoneyStatus: codPositive ? "UNSETTLED" : "NOT_APPLICABLE",
      actorUserId: actor.userId,
      payload: {
        partyId: input.partyId,
        sourceType:
          already?.sourceType ??
          (input.onlineOrderId != null
            ? "ONLINE_ORDER"
            : linkedOrder
              ? "WORK_ORDER"
              : "INVOICE"),
        sourceId:
          already == null
            ? input.onlineOrderId != null
              ? Number(input.onlineOrderId)
              : linkedOrder
                ? linkedOrder.id
                : Number(inv.id)
            : Number(already.sourceId),
        previousPartyId: already == null ? null : Number(already.partyId),
        reactivated: already != null,
        // إقرارُ الإرسال الجزئيّ يُكتَب بأرقام إخوته — وإلّا صار «من أذن بخروج نصف الطلب؟»
        // سؤالاً بلا جواب بعد أسبوع.
        ...(absorbedHeldFeeDifference.gt(0)
          ? {
              heldFeeAmount: toDbMoney(held),
              absorbedHeldFeeDifferenceByShop: toDbMoney(
                absorbedHeldFeeDifference,
              ),
            }
          : {}),
        ...(siblingRows.length > 0
          ? {
              partialDispatch: true,
              unreadySiblings: siblingRows.map((r) => ({
                id: Number(r.id),
                orderNumber: r.orderNumber,
                status: r.status,
              })),
            }
          : {}),
      },
    });
    await initializeConsignmentCustodyTx(tx, {
      consignmentId,
      actorUserId: actor.userId,
      operationId:
        input.clientRequestId ?? `delivery.dispatchInvoice:${consignmentId}`,
      leaderConsignmentId: shipment?.shipmentLeaderConsignmentId,
    });
    if (
      shipment?.shipmentLeaderConsignmentId == null &&
      shipment?.deferDocumentSnapshots !== true
    ) {
      const sourceType =
        already?.sourceType ??
        (input.onlineOrderId != null
          ? "ONLINE_ORDER"
          : linkedOrder
            ? "WORK_ORDER"
            : "INVOICE");
      const sourceId =
        already == null
          ? input.onlineOrderId != null
            ? Number(input.onlineOrderId)
            : linkedOrder
              ? Number(linkedOrder.id)
              : Number(inv.id)
          : Number(already.sourceId);
      const currentTotal = round2(
        money(inv.total)
          .minus(money(inv.returnedTotal ?? "0"))
          .plus(invoiceChargeTotalNet),
      );
      await createShipmentDispatchDocumentSnapshotsTx(tx, {
        consignmentId,
        branchId: Number(inv.branchId),
        shiftId: inv.shiftId == null ? null : Number(inv.shiftId),
        eventKey: assignmentEventKey,
        eventOccurredAt: dispatchedAt,
        createdBy: actor.userId,
        payload: {
          schemaVersion: 1,
          operationId:
            input.clientRequestId ??
            `delivery.dispatchInvoice:${consignmentId}`,
          eventOccurredAt: dispatchedAt.toISOString(),
          evidence: {
            mode: "COMMITTED_DISPATCH_EVENT",
            eventId: assignmentEventId,
            eventKey: assignmentEventKey,
            unavailableFields: [],
          },
          shipment: {
            consignmentId,
            consignmentNumber,
            fulfillmentRequestId:
              input.fulfillmentRequestId ??
              already?.fulfillmentRequestId ??
              null,
            branchId: Number(inv.branchId),
            partyId: Number(input.partyId),
            assignedUserId,
            sourceType,
            sourceId,
            members: [
              {
                id: consignmentId,
                consignmentNumber,
                invoiceId: Number(inv.id),
                sourceType,
                sourceId,
              },
            ],
          },
          party: { id: Number(party.id), name: party.name },
          recipient: {
            name: input.recipientName ?? inv.contactName ?? null,
            phone: input.recipientPhone ?? inv.contactPhone ?? null,
            address: input.deliveryAddress ?? null,
            governorate: input.governorate ?? null,
          },
          money: {
            codAmount: codAmount.toFixed(2),
            deliveryFee: fee.toFixed(2),
            feeCollection: effectiveFeeCollection,
            customerCollectionAtDispatch: "0.00",
            currentTotal: currentTotal.toFixed(2),
            paidAmount: round2(
              money(inv.paidAmount ?? "0").plus(invoiceChargePaidNet),
            ).toFixed(2),
          },
          invoiceIds: [Number(inv.id)],
          invoices: [
            {
              id: Number(inv.id),
              invoiceNumber: inv.invoiceNumber,
              total: String(inv.total),
              paidAmount: String(inv.paidAmount ?? "0.00"),
              returnedTotal: String(inv.returnedTotal ?? "0.00"),
              status: inv.status,
              identityEvidence: "EVENT_TIME_RECORD",
            },
          ],
          aftercareNotice:
            sourceType === "AFTERCARE_EXECUTION"
              ? "تحصيل العميل صفر — الأجرة على المكتبة"
              : null,
        },
      });
    }

    await autoOffsetShopDeliveryFeeOnDispatchTx(tx, {
      consignmentId,
      actor,
      operationKey:
        input.clientRequestId ?? `delivery.dispatchInvoice:${consignmentId}`,
    });
    await syncInvoiceSadaqahInTx(tx, Number(inv.id), actor.userId);

    const effectiveAddress =
      input.deliveryAddress?.trim() || inv.deliveryAddress || null;
    const effectivePhone =
      input.recipientPhone?.trim() ||
      inv.deliveryPhone ||
      inv.contactPhone ||
      null;
    const effectiveGovernorate =
      input.governorate?.trim() || inv.deliveryGovernorate || null;
    const shouldPersistInvoiceDeliveryPlan =
      shipment?.preserveInvoiceDeliveryPlan !== true &&
      (inv.hasDelivery === true || linkedOrder?.status === "DELIVERED");
    if (shouldPersistInvoiceDeliveryPlan) {
      await tx
        .update(invoices)
        .set({
          hasDelivery: true,
          deliveryAddress: effectiveAddress,
          deliveryPhone: effectivePhone,
          deliveryGovernorate: effectiveGovernorate,
          plannedDeliveryFee: toDbMoney(fee),
          deliveryFeeCollection: effectiveFeeCollection,
        })
        .where(eq(invoices.id, Number(inv.id)));
    }

    if (linkedOrder != null) {
      const reopenDelivered = linkedOrder.status === "DELIVERED";
      await tx
        .update(workOrders)
        .set({
          hasDelivery: true,
          deliveryAddress:
            effectiveAddress ?? linkedOrder.deliveryAddress ?? null,
          deliveryPhone:
            effectivePhone ?? linkedOrder.deliveryPhone ?? null,
          deliveryCost: toDbMoney(fee),
          deliveryFeeCollection: effectiveFeeCollection,
          ...(reopenDelivered ? { status: "READY", deliveredAt: null } : {}),
        })
        .where(eq(workOrders.id, Number(linkedOrder.id)));
      await recordWorkOrderEvent(tx, {
        workOrderId: Number(linkedOrder.id),
        eventType: "DELIVERY_RECLASSIFIED",
        fromStatus: linkedOrder.status,
        toStatus: reopenDelivered ? "READY" : linkedOrder.status,
        payload: {
          via: "delivery.dispatchInvoice",
          invoiceId: Number(inv.id),
          consignmentId,
          consignmentNumber,
          deliveryCost: toDbMoney(fee),
          deliveryFeeCollection: effectiveFeeCollection,
          reopenedFromDelivered: reopenDelivered,
        },
        actorUserId: actor.userId,
        branchId: Number(inv.branchId),
        seq: `dispatch-inv-${consignmentId}-${input.clientRequestId ?? dispatchedAt.getTime()}`,
      });
    }

    if (input.clientRequestId) {
      await recordIdempotencyKey(
        tx,
        "delivery.dispatchInvoice",
        input.clientRequestId,
        consignmentId,
        payloadHash,
      );
    }
    return {
      consignmentId,
      consignmentNumber,
      invoiceId: Number(inv.id),
      invoiceNumber: inv.invoiceNumber,
      codAmount: codAmount.toFixed(2),
      deliveryFee: fee.toFixed(2),
      collectedFee: toDbMoney(collectedFeeD),
      feeReceiptId: collectedFeeReceiptId,
      reactivated: already != null,
      branchId: Number(inv.branchId),
    };
  } catch (error) {
    rethrowExternalTrackingRefDuplicate(
      error,
      normalizeExternalTrackingRef(input.externalTrackingRef) ?? "",
    );
  }
}
