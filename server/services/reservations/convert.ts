// Reservation-to-sale conversion is a single transaction: invoice, stock reservation release,
// and reservation lifecycle transition commit or roll back together.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { customers, externalPaymentAttempts, invoiceItems, invoices, productPrices, products, productUnits, productVariants, receipts, reservationEvents, reservationLines, reservations, shifts } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { computeInvoiceTotals, computeLineTotal } from "../billing";
import { resolveContractPrices } from "../contractPriceService";
import { idempotencyHash } from "../idempotency";
import { money, round2, toDbMoney } from "../money";
import { getUnitPrice, resolveTier, tryGetUnitPrice, type PriceTier } from "../pricing";
import { createSaleInTx, notifySaleCustomerAfterCommit } from "../sale/create";
import { logger } from "../../logger";
import type { PaymentMethod } from "../sale/types";
import { openShiftIdTx } from "../shiftService";
import { assertInboundPaymentMethodEnabled } from "../inboundPaymentPolicy";
import {
  assertExternalPaymentReplay,
  consumeExternalReceiptAllocationsTx,
  lockConfirmedExternalPaymentAttempt,
} from "../posExternalPayment";
import { withTx, type Actor } from "../tx";
import { assertReservationBranch, CLOSEABLE_STATUSES } from "./helpers";
import { adjustReservedStock } from "./stock";

export interface ReservationPaymentLegInput {
  amount: string;
  method: PaymentMethod;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
}

export interface ConvertReservationInput {
  reservationId: number;
  /** وردية مساحة العمل النشطة إن عُرفَت في الواجهة (الاستقبال يمرّر RECEPTION صراحةً). */
  shiftId?: number | null;
  payment?: ReservationPaymentLegInput | null;
  payments?: ReservationPaymentLegInput[] | null;
  /** Required at the public boundary; optional for existing trusted internal callers. */
  pricingConfirmation?: { fingerprint: string; total: string };
}

function conversionConflict(why: string) {
  return new TRPCError({ code: "CONFLICT", message: appErrorMessage({
    what: "تعذّر تأكيد تحويل الحجز",
    why,
    doThis: "حدّث معاينة الحجز وراجع إجمالي التنفيذ ثم أكّد من جديد، أو افتح الفاتورة المرتبطة بالحجز المنفّذ",
  }) });
}

function conversionRequest(input: ConvertReservationInput, actor: Actor) {
  return {
    reservationId: input.reservationId,
    userId: actor.userId,
    shiftId: input.shiftId === undefined ? "AUTO" : input.shiftId,
    payment: input.payment ? {
      amount: toDbMoney(input.payment.amount), method: input.payment.method,
      reference: input.payment.reference?.trim() || null,
      ...(input.payment.externalPaymentAttemptId != null
        ? {
            externalPaymentAttemptId: Number(input.payment.externalPaymentAttemptId),
            externalPaymentDeviceId: input.payment.externalPaymentDeviceId?.trim() || null,
          }
        : {}),
    } : null,
    ...(input.payments && input.payments.length > 0
      ? {
          payments: input.payments.map((leg) => ({
            amount: toDbMoney(leg.amount),
            method: leg.method,
            reference: leg.reference?.trim() || null,
            externalPaymentAttemptId: leg.externalPaymentAttemptId != null ? Number(leg.externalPaymentAttemptId) : null,
            externalPaymentDeviceId: leg.externalPaymentDeviceId?.trim() || null,
          })),
        }
      : {}),
    pricingConfirmation: input.pricingConfirmation ?? null,
  };
}

async function conversionPricing(tx: Tx, res: typeof reservations.$inferSelect, input: ConvertReservationInput, actor: Actor, currentRead = false) {
  const lineQuery = tx.select().from(reservationLines)
    .where(eq(reservationLines.reservationId, Number(res.id))).orderBy(asc(reservationLines.id));
  const rawLines = currentRead ? await lineQuery.for("update") : await lineQuery;
  const remaining = rawLines.filter((line) => line.baseQuantity > line.fulfilledBase);
  if (!remaining.length) throw conversionConflict("لا كميات متبقّية للتحويل");
  const customer = res.customerId != null
    ? (await tx.select({ id: customers.id, tier: customers.defaultPriceTier, creditLimit: customers.creditLimit, currentBalance: customers.currentBalance })
      .from(customers).where(eq(customers.id, Number(res.customerId))).for("update").limit(1))[0]
    : null;
  const tier = resolveTier({ customerTier: customer?.tier as PriceTier | undefined });
  const unitQuery = tx.select({ unit: productUnits, productName: products.name })
    .from(productUnits)
    .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(inArray(productUnits.variantId, Array.from(new Set(remaining.map((line) => Number(line.variantId))))));
  const units = currentRead ? await unitQuery.for("update") : await unitQuery;
  const unitById = new Map(units.map((row) => [Number(row.unit.id), row]));
  const baseUnits = new Map(units.filter((row) => row.unit.isBaseUnit).map((row) => [Number(row.unit.variantId), row]));
  const candidateUnitIds = Array.from(new Set(units.map((row) => Number(row.unit.id))));
  const contracts = res.customerId != null && candidateUnitIds.length
    ? await resolveContractPrices(tx, Number(res.customerId), candidateUnitIds, { forUpdate: currentRead })
    : new Map<number, string>();
  const currentPrices = currentRead && candidateUnitIds.length ? await tx.select({ unitId: productPrices.productUnitId, price: productPrices.price })
    .from(productPrices).where(and(inArray(productPrices.productUnitId, candidateUnitIds), eq(productPrices.priceTier, tier)))
    .orderBy(asc(productPrices.productUnitId)).for("update") : [];
  const currentPriceMap = new Map(currentPrices.map((row) => [Number(row.unitId), row.price]));
  let reference = money(0);
  let hasUnpriced = false;
  const lines = [];
  for (const line of remaining) {
    const base = baseUnits.get(Number(line.variantId));
    if (!base) throw conversionConflict(`لا وحدة أساس للمتغير ${line.variantId}`);
    const remainingBase = line.baseQuantity - line.fulfilledBase;
    const original = unitById.get(Number(line.productUnitId));
    const originalFactor = original ? money(original.unit.conversionFactor ?? "1") : money(0);
    const target = base;
    const targetUnitId = Number(base.unit.id);
    const unitQty = money(remainingBase);
    let unitPrice;
    let unitPriceOverride: string | null = null;
    const basePriceRaw =
      contracts.get(targetUnitId) ??
      (currentRead
        ? currentPriceMap.get(targetUnitId)
        : (await tryGetUnitPrice(tx, targetUnitId, tier))?.toString());
    if (basePriceRaw != null) {
      unitPrice = money(basePriceRaw);
    } else {
      const origUnitId = original ? Number(original.unit.id) : null;
      const origPriceRaw = origUnitId != null
        ? (contracts.get(origUnitId) ??
          (currentRead
            ? currentPriceMap.get(origUnitId)
            : (await tryGetUnitPrice(tx, origUnitId, tier))?.toString()))
        : undefined;
      if (origPriceRaw != null && originalFactor.gt(0)) {
        unitPrice = round2(money(origPriceRaw).div(originalFactor));
        unitPriceOverride = toDbMoney(unitPrice);
      } else {
        if (currentRead) throw conversionConflict("أزيل سعر التنفيذ أثناء التحويل");
        unitPrice = await getUnitPrice(tx, targetUnitId, tier);
      }
    }
    const computed = computeLineTotal({ unitPrice, quantity: unitQty });
    if (line.quotedUnitPrice == null || !original || !originalFactor.gt(0)) hasUnpriced = true;
    else reference = reference.plus(round2(money(line.quotedUnitPrice).times(remainingBase).div(originalFactor)));
    lines.push({
      lineId: Number(line.id),
      variantId: Number(line.variantId),
      productUnitId: targetUnitId,
      productName: target.productName,
      unitName: target.unit.unitName,
      quantity: unitQty.toString(),
      baseQuantity: remainingBase,
      quotedUnitPrice: line.quotedUnitPrice != null ? toDbMoney(money(line.quotedUnitPrice)) : null,
      unitPrice: computed.unitPrice,
      lineTotal: computed.total,
      ...(unitPriceOverride ? { unitPriceOverride } : {}),
    });
  }
  const total = computeInvoiceTotals({ lineTotals: lines.map((line) => line.lineTotal) }).total;
  // The request excludes its own confirmation when deriving the preview fingerprint.
  const request = conversionRequest({ ...input, pricingConfirmation: undefined }, actor);
  return { reservationId: Number(res.id), total, lines,
    referenceTotal: hasUnpriced ? null : toDbMoney(reference),
    difference: hasUnpriced ? null : toDbMoney(money(total).minus(reference)),
    fingerprint: idempotencyHash({ request, branchId: Number(res.branchId), customerId: res.customerId,
      status: res.status, expiresAt: res.expiresAt, customer, rawLines, lines, total }),
  };
}

export async function previewReservationConversion(input: ConvertReservationInput, actor: Actor) {
  return withTx(async (tx) => {
    const res = (await tx.select().from(reservations).where(eq(reservations.id, input.reservationId)).limit(1))[0];
    if (!res) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "الحجز غير موجود", why: "تعذّر العثور على الحجز المطلوب", doThis: "حدّث قائمة الحجوزات واختر حجزاً موجوداً" }) });
    assertReservationBranch(res, actor);
    if (!CLOSEABLE_STATUSES.includes(res.status as typeof CLOSEABLE_STATUSES[number]) || new Date(res.expiresAt).getTime() <= Date.now()) {
      throw conversionConflict("الحجز منتهٍ أو تغيّرت حالته؛ راجع الفاتورة المرتبطة إن كان منفّذاً");
    }
    return conversionPricing(tx, res, input, actor);
  });
}

export interface ConvertReservationResult {
  reservationId: number;
  invoiceId: number;
  invoiceNumber: string;
  shiftId: number | null;
  total: string;
  status: "PENDING" | "PARTIALLY_PAID" | "PAID";
  idempotentReplay?: boolean;
}

export async function convertReservationToSale(input: ConvertReservationInput, actor: Actor): Promise<ConvertReservationResult> {
  // التحويل يخصم مخزوناً وينشئ فاتورة/إيصالاً؛ الحارس يسبق أي قراءة أو قفل.
  const rawLegs: ReservationPaymentLegInput[] =
    input.payments && input.payments.length > 0
      ? input.payments
      : input.payment
        ? [input.payment]
        : [];
  const seenAttemptIds = new Set<number>();
  for (const leg of rawLegs) {
    assertInboundPaymentMethodEnabled(leg.method);
    if (leg.method === "CASH") {
      if (leg.externalPaymentAttemptId != null || leg.externalPaymentDeviceId?.trim()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تحويل الحجز بدفعة نقدية",
            why: "الدفع النقدي لا يحمل محاولة دفع خارجية لأن النقد يدخل الدرج مباشرةً",
            doThis: "أزل ربط جهاز الدفع إن كان القبض نقداً، أو اختر «بطاقة» لاستهلاك المحاولة المؤكّدة",
          }),
        });
      }
    } else {
      if (leg.externalPaymentAttemptId != null) {
        if (!leg.externalPaymentDeviceId?.trim()) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر تأكيد دفعة البطاقة لتحويل الحجز",
              why: "جهاز محاولة الدفع مطلوب للتحقق من ملكية عملية البطاقة",
              doThis: "أعد تأكيد عملية البطاقة من نفس الجهاز ثم أكمل تحويل الحجز",
            }),
          });
        }
        const aid = Number(leg.externalPaymentAttemptId);
        if (seenAttemptIds.has(aid)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر تقسيم الدفعة عند تحويل الحجز",
              why: `محاولة الدفع الخارجي #${aid} مكرّرة في أكثر من جزء`,
              doThis: "أكّد كل شطر بطاقة بمحاولة مستقلة أو اجمع مبلغ البطاقة في شطر واحد",
            }),
          });
        }
        seenAttemptIds.add(aid);
      } else if (!leg.reference?.trim()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "مرجع الدفع غير النقدي مطلوب",
            why: "لا يُسجَّل قبض بالبطاقة دون رقم مرجع إيصال الجهاز المؤكّد",
            doThis: "أدخل رقم إيصال جهاز البطاقة وأكّده ثم أعد تحويل الحجز",
          }),
        });
      }
    }
  }

  const result = await withTx(async (tx) => {
    // نقرأ مرشح الفرع أولاً، ثم نقفل الحجوزات النشطة كلها بترتيب id ثابت. بذلك تكون
    // أولوية FIFO قابلة للحساب تحت قفل واحد ولا يستطيع تحويل B الأحدث تجاوز A الأقدم.
    const candidate = (await tx.select().from(reservations)
      .where(eq(reservations.id, input.reservationId)).limit(1))[0];
    if (!candidate) throw new TRPCError({ code: "NOT_FOUND", message: "الحجز غير موجود" });
    assertReservationBranch(candidate, actor);
    const lockedReservations = await tx.select().from(reservations)
      .where(and(
        eq(reservations.branchId, Number(candidate.branchId)),
        or(
          eq(reservations.id, input.reservationId),
          inArray(reservations.status, [...CLOSEABLE_STATUSES]),
        ),
      ))
      .orderBy(asc(reservations.id))
      .for("update");
    const res = lockedReservations.find((row) => Number(row.id) === input.reservationId);
    if (!res) throw new TRPCError({ code: "NOT_FOUND", message: "الحجز غير موجود" });
    assertReservationBranch(res, actor);
    // Recovery precedes expiry, shift and stock validation: the original commit already happened.
    if (res.status === "FULFILLED") {
      const event = (await tx.select().from(reservationEvents).where(and(
        eq(reservationEvents.reservationId, input.reservationId), eq(reservationEvents.eventType, "FULFILL"),
      )).orderBy(asc(reservationEvents.id)).for("update").limit(1))[0];
      let saved: { requestHash?: string; result?: ConvertReservationResult } | undefined;
      try { saved = JSON.parse(event?.note ?? ""); } catch { /* Legacy conversions have no safe replay contract. */ }
      const invoice = res.fulfilledInvoiceId != null
        ? (await tx.select().from(invoices).where(eq(invoices.id, Number(res.fulfilledInvoiceId))).for("update").limit(1))[0] : null;
      if (!invoice || Number(invoice.branchId) !== Number(res.branchId) || invoice.sourceType !== "ORDER" ||
        invoice.sourceId !== `RES-${res.id}` || saved?.requestHash !== idempotencyHash(conversionRequest(input, actor)) ||
        !saved.result || saved.result.invoiceId !== Number(res.fulfilledInvoiceId)) {
        throw conversionConflict(`الحجز منفّذ بالفاتورة ${res.fulfilledInvoiceId ?? "غير المتاحة"}، وحمولة الاسترداد أو رابط الأصل لا يطابقان التنفيذ المسجّل`);
      }
      for (const leg of rawLegs) {
        if (leg.method !== "CASH" && leg.externalPaymentAttemptId != null) {
          const [attemptPreview] = await tx
            .select({ channel: externalPaymentAttempts.channel })
            .from(externalPaymentAttempts)
            .where(eq(externalPaymentAttempts.id, Number(leg.externalPaymentAttemptId)))
            .limit(1);
          const targetChannel =
            attemptPreview?.channel === "POS" || attemptPreview?.channel === "PRINT_POS"
              ? attemptPreview.channel
              : "SALES_COLLECTION";
          await assertExternalPaymentReplay(
            tx,
            Number(invoice.id),
            {
              branchId: Number(res.branchId),
              channel: targetChannel,
              method: leg.method,
              amount: leg.amount,
              attemptId: leg.externalPaymentAttemptId,
              deviceId: leg.externalPaymentDeviceId,
            },
            actor,
          );
        }
      }
      return { result: { ...saved.result, idempotentReplay: true }, notificationInput: null };
    }
    if (res.status !== "ACTIVE" && res.status !== "PARTIALLY_FULFILLED") {
      throw new TRPCError({ code: "BAD_REQUEST", message: `لا يمكن تحويل حجز حالته ${res.status}` });
    }
    if (new Date(res.expiresAt).getTime() <= Date.now()) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "انتهت مدّة الحجز — لا يمكن تحويله" });
    }

    const lines = await tx.select().from(reservationLines).where(eq(reservationLines.reservationId, input.reservationId));
    const remaining = lines.filter((line) => line.baseQuantity - line.fulfilledBase > 0);
    if (!remaining.length) throw new TRPCError({ code: "BAD_REQUEST", message: "لا كميات متبقّية للتحويل" });

    // مساحة الاستقبال قد تتعايش مع وردية RETAIL للفاعل نفسه؛ لذلك تمرّر الواجهة معرّف مساحة العمل
    // الفعلي. نتحقق منه تحت القفل (المستخدم/الفرع/OPEN) ولا نثق بالمدخل حتى للمدير. عند غيابه فقط
    // نستعمل قاعدة RETAIL الافتراضية للتدفق المستقل.
    let shiftId: number | null;
    if (input.shiftId === null) {
      // null صريح من مساحة عمل مضمّنة يعني «لا وردية في هذه المساحة»؛ لا نستبدله سراً
      // بورديّة RETAIL أخرى للموظف نفسه.
      shiftId = null;
    } else if (input.shiftId !== undefined) {
      const requestedShift = (await tx
        .select({ id: shifts.id, userId: shifts.userId, branchId: shifts.branchId, status: shifts.status })
        .from(shifts)
        .where(eq(shifts.id, input.shiftId))
        .for("update")
        .limit(1))[0];
      if (
        !requestedShift ||
        requestedShift.status !== "OPEN" ||
        Number(requestedShift.userId) !== Number(actor.userId) ||
        Number(requestedShift.branchId) !== Number(res.branchId)
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "وردية مساحة العمل أُغلقت أو لا تخص الموظف والفرع الحاليين — أعد فتح المساحة",
        });
      }
      shiftId = Number(requestedShift.id);
    } else {
      shiftId = await openShiftIdTx(tx, actor.userId, Number(res.branchId));
    }
    const hasCashPayment = rawLegs.some((leg) => leg.method === "CASH" && money(leg.amount).gt(0));
    if (hasCashPayment) {
      if (shiftId == null) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "افتح وردية أولاً لتحصيل دفعة نقدية عند التحويل" });
      }
    }
    // Preserve sale's lock order: shift precedes customer. Catalog locks remain owned by the engine.
    const pricing = input.pricingConfirmation ? await conversionPricing(tx, res, input, actor) : null;
    if (pricing && (pricing.fingerprint !== input.pricingConfirmation!.fingerprint || !money(pricing.total).eq(input.pricingConfirmation!.total))) {
      throw conversionConflict("تغيّر سعر التنفيذ أو العميل أو الكمية أو الدفع منذ المعاينة؛ لم يُثبّت التحويل");
    }

    const executionPricing = pricing ?? await conversionPricing(tx, res, input, actor);
    const pricingByLineId = new Map(executionPricing.lines.map((row) => [row.lineId, row]));
    const saleLines: Array<{ variantId: number; productUnitId: number; quantity: string; unitPriceOverride?: string; baseQty: number; lineId: number; toFulfilled: number }> = [];
    for (const line of remaining) {
      const planned = pricingByLineId.get(Number(line.id));
      if (!planned) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `تعذر تسعير بند الحجز ${line.id}` });
      }
      saleLines.push({
        variantId: Number(line.variantId),
        productUnitId: planned.productUnitId,
        quantity: planned.quantity,
        ...(planned.unitPriceOverride ? { unitPriceOverride: planned.unitPriceOverride } : {}),
        baseQty: line.baseQuantity - line.fulfilledBase,
        lineId: Number(line.id),
        toFulfilled: line.baseQuantity,
      });
    }
    const variantIds = Array.from(new Set(saleLines.map((line) => line.variantId))).sort((a, b) => a - b);
    const activeAllocationLines = await tx
      .select({
        reservationId: reservationLines.reservationId,
        variantId: reservationLines.variantId,
        baseQuantity: reservationLines.baseQuantity,
        fulfilledBase: reservationLines.fulfilledBase,
      })
      .from(reservationLines)
      .innerJoin(reservations, eq(reservationLines.reservationId, reservations.id))
      .where(and(
        eq(reservations.branchId, Number(res.branchId)),
        inArray(reservations.status, [...CLOSEABLE_STATUSES]),
        inArray(reservationLines.variantId, variantIds),
        sql`(${reservations.expiresAt} IS NULL OR ${reservations.expiresAt} > NOW() OR ${reservations.id} = ${Number(res.id)})`,
      ))
      .orderBy(asc(reservations.id), asc(reservationLines.id))
      .for("update");
    const formalReservationExemptions: Record<number, number> = {};
    for (const line of activeAllocationLines) {
      // الحجز الجاري والأحدث منه لا يسبقان الجاري في FIFO. طرحهما من aggregate
      // يبقي الحجوزات الأقدم محمية، وأي drift غير منسوب يبقى محمياً fail-closed.
      if (Number(line.reservationId) < Number(res.id)) continue;
      const variantId = Number(line.variantId);
      const remainingBase = Math.max(0, Number(line.baseQuantity) - Number(line.fulfilledBase));
      formalReservationExemptions[variantId] =
        (formalReservationExemptions[variantId] ?? 0) + remainingBase;
    }
    const lockedAttemptChannelByIdx = new Map<number, "POS" | "PRINT_POS" | "SALES_COLLECTION">();
    const resolvedLegs: Array<{ amount: string; method: PaymentMethod; reference?: string | null }> = [];
    for (let idx = 0; idx < rawLegs.length; idx++) {
      const leg = rawLegs[idx]!;
      if (leg.method !== "CASH" && leg.externalPaymentAttemptId != null) {
        const [attemptPreview] = await tx
          .select({ channel: externalPaymentAttempts.channel })
          .from(externalPaymentAttempts)
          .where(eq(externalPaymentAttempts.id, Number(leg.externalPaymentAttemptId)))
          .limit(1);
        const targetChannel =
          attemptPreview?.channel === "POS" || attemptPreview?.channel === "PRINT_POS"
            ? attemptPreview.channel
            : "SALES_COLLECTION";
        const lockedAttempt = await lockConfirmedExternalPaymentAttempt(
          tx,
          {
            branchId: Number(res.branchId),
            channel: targetChannel,
            method: leg.method,
            amount: leg.amount,
            attemptId: leg.externalPaymentAttemptId,
            deviceId: leg.externalPaymentDeviceId ?? null,
          },
          actor,
        );
        lockedAttemptChannelByIdx.set(idx, targetChannel);
        resolvedLegs.push({
          amount: leg.amount,
          method: leg.method,
          reference: lockedAttempt.externalReference,
        });
      } else {
        resolvedLegs.push({
          amount: leg.amount,
          method: leg.method,
          reference: leg.reference ?? null,
        });
      }
    }
    const useMultiLegs = Boolean(input.payments && input.payments.length > 0);
    const sale = await createSaleInTx(tx, {
      branchId: Number(res.branchId),
      shiftId,
      customerId: res.customerId ? Number(res.customerId) : null,
      sourceType: "ORDER",
      clientRequestId: `RES-${res.id}`,
      lines: saleLines.map((line) => ({
        variantId: line.variantId,
        productUnitId: line.productUnitId,
        quantity: line.quantity,
        ...(line.unitPriceOverride ? { unitPriceOverride: line.unitPriceOverride } : {}),
      })),
      ...(useMultiLegs ? { payments: resolvedLegs } : {}),
      payment: !useMultiLegs ? (resolvedLegs[0] ?? null) : null,
      notes: `محوّل من الحجز ${res.reservationNumber}`,
      // الحجز وعدٌ لعميل محدد: لا يرث سماح السالب المؤقت لـORDER في وضع الافتتاح. يفحص
      // applyMovement الرصيد تحت قفله وفي ترتيب نواة البيع، فيغلق سباق refetch→commit أيضاً.
      strictStock: true,
      formalReservationExemptions,
    }, actor);

    if (lockedAttemptChannelByIdx.size > 0) {
      const createdReceiptIds = sale.createdReceiptIds ?? (sale.createdReceiptId != null ? [sale.createdReceiptId] : []);
      const createdReceipts = createdReceiptIds.length
        ? await tx.select().from(receipts).where(inArray(receipts.id, createdReceiptIds))
        : [];
      const usedReceiptIds = new Set<number>();
      for (const [idx, targetChannel] of Array.from(lockedAttemptChannelByIdx.entries())) {
        const leg = rawLegs[idx]!;
        const resolvedRef = resolvedLegs[idx]?.reference?.trim() || null;
        const match = createdReceipts.find(
          (r) =>
            !usedReceiptIds.has(Number(r.id)) &&
            r.paymentMethod === leg.method &&
            money(r.amount).eq(money(leg.amount)) &&
            (r.referenceNumber?.trim() || null) === resolvedRef,
        );
        if (!match) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "لم يُنشأ إيصال مطابق لمحاولة الدفع عند تحويل الحجز",
          });
        }
        usedReceiptIds.add(Number(match.id));
        await consumeExternalReceiptAllocationsTx(
          tx,
          {
            branchId: Number(res.branchId),
            channel: targetChannel,
            method: leg.method,
            amount: leg.amount,
            attemptId: leg.externalPaymentAttemptId,
            deviceId: leg.externalPaymentDeviceId ?? null,
          },
          [Number(match.id)],
          actor,
        );
      }
    }

    // The engine remains the execution authority. A mismatch rolls back invoice, stock, receipts,
    // accounting and queued post-commit hooks together, even if a pricing dependency drifted.
    if (pricing) {
      // Current reads after the engine's catalog locks also catch updates committed since the
      // transaction's initial snapshot, without inverting catalog -> price lock order.
      const currentPricing = await conversionPricing(tx, res, input, actor, true);
      if (idempotencyHash(currentPricing.lines) !== idempotencyHash(pricing.lines) || currentPricing.total !== pricing.total) {
        throw conversionConflict("تغيّر السعر الحالي أثناء التنفيذ؛ أُعيدت المعاملة كاملة دون تثبيت التحويل");
      }
      const billed = await tx.select({ variantId: invoiceItems.variantId, productUnitId: invoiceItems.productUnitId,
        baseQuantity: invoiceItems.baseQuantity, unitPrice: invoiceItems.unitPrice, total: invoiceItems.total })
        .from(invoiceItems).where(eq(invoiceItems.invoiceId, sale.invoiceId));
      const expected = pricing.lines.map((line) => ({ variantId: line.variantId, productUnitId: line.productUnitId,
        baseQuantity: line.baseQuantity, unitPrice: line.unitPrice, total: line.lineTotal }));
      const sort = <T extends { variantId: number | null; productUnitId: number | null }>(rows: T[]) =>
        rows.sort((a, b) => (a.variantId ?? 0) - (b.variantId ?? 0) || (a.productUnitId ?? 0) - (b.productUnitId ?? 0));
      if (!money(sale.total).eq(pricing.total) || idempotencyHash(sort(billed)) !== idempotencyHash(sort(expected))) {
        throw conversionConflict("تغيّر تسعير الفاتورة أثناء التنفيذ؛ أُعيدت المعاملة كاملة دون أثر مالي أو مخزني");
      }
    }

    const conversionResult: ConvertReservationResult = {
      reservationId: input.reservationId, invoiceId: sale.invoiceId, invoiceNumber: sale.invoiceNumber,
      shiftId: sale.shiftId ?? null, total: sale.total, status: sale.status, idempotentReplay: sale.idempotentReplay,
    };

    for (const line of saleLines) {
      await tx.update(reservationLines).set({ fulfilledBase: line.toFulfilled }).where(eq(reservationLines.id, line.lineId));
      await adjustReservedStock(tx, line.variantId, Number(res.branchId), -line.baseQty);
    }
    await tx.update(reservations)
      .set({ status: "FULFILLED", fulfilledInvoiceId: sale.invoiceId })
      .where(eq(reservations.id, input.reservationId));
    await tx.insert(reservationEvents).values({
      reservationId: input.reservationId,
      eventType: "FULFILL",
      fromStatus: res.status,
      toStatus: "FULFILLED",
      note: JSON.stringify({ version: 1, note: `فاتورة ${sale.invoiceNumber}`,
        requestHash: idempotencyHash(conversionRequest(input, actor)), result: conversionResult }),
      userId: actor.userId,
    });

    return {
      result: conversionResult,
      notificationInput: {
        branchId: Number(res.branchId),
        customerId: res.customerId != null ? Number(res.customerId) : null,
      },
    };
  });

  // Match normal sale behaviour without allowing a notification outage to undo a committed sale.
  try {
    if (!result.notificationInput) return result.result;
    await notifySaleCustomerAfterCommit({
      branchId: result.notificationInput.branchId,
      customerId: result.notificationInput.customerId,
      sourceType: "ORDER",
      lines: [],
    }, result.result);
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : String(error), invoiceId: result.result.invoiceId }, "reservation: customer sale notification failed");
  }
  return result.result;
}
