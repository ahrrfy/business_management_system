import type { ReceptionPaymentLeg, ReceptionPaymentMetadata } from "@shared/receptionPayments";
import type {CheckoutChargesInput,CheckoutChargesResult} from "../../../shared/checkoutCharges";
import {normalizeCheckoutChargesIntent,readCheckoutChargesMetadataTx} from "../checkoutCharges";
import { readReceptionSplitMetadata, splitPaymentError } from "./splitPayments";
// ش٣ — تثبيت المسوّدة: تصير فاتورةً (+أوامر شغل) بذرّيةٍ كاملة وidempotency ثلاثيّ الطبقات.
// docs/reception-cashier-system-design-2026-08-05.md §٧.٣:
//   (أ) version تفاؤليّ للتحرير · (ب) FOR UPDATE تشاؤميّ للتثبيت · (ج) commitRequestId
//   **الخادميّ** يصير sourceId `{uuid}-sale` فيصطدم بـuq_invoice_source حتى لو سقط القفلان.
// إعادة التشغيل (ملاحظة ٢.١٠): النتيجة **تُعاد بناؤها من مفاتيح idempotency** لا من أعمدة
// الرأس — نفس منطق isCompleteReplay القائم، فلا تعود workOrderIds فارغةً أبداً.
import { toWorkOrderChannel } from "@shared/receptionChannel";
import { recipeSelectionsSchema, stripRecipeSelectionMeta, type RecipeLineSelection } from "@shared/recipeVariantSelection";
import type { DraftMaterialInput } from "@shared/workOrderInvoiceContract";
import { formatDocumentNumber } from "@shared/documentNumber";
import { formatAddressWithGovernorate } from "@shared/governorates";
import { linkConversationToWorkOrderTx } from "../conversationService";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { z } from "zod";
import { and, asc, eq, inArray, like, notLike, sql } from "drizzle-orm";
import {
  customers,
  invoices,
  orderPayments,
  productUnits,
  productVariants,
  products,
  receipts,
  receptionDraftLines,
  receptionDrafts,
  workOrders as workOrdersTable,
} from "../../../drizzle/schema";
import { findIdempotentRefId, checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { appErrorMessage } from "@shared/errors";
import { money, round2, roundCashIQD, toDbMoney } from "../money";
import {
  checkoutReceptionInTx,
  type ReceptionCheckoutInput,
} from "../receptionCheckoutService";
import { type Actor, withTx } from "../tx";
import type { Tx } from "../../db";
import { mixedAwarePaymentMethod } from "../sale/payment";
import { allocateAtCommit, heldNetOfDraft, type AllocationTarget } from "../deposits";
import { assertReceptionLinesEligibleTx, decodeDraftNotes } from "./draft";

/**
 * صدق طريقة الدفع (١٨/٨) — يختم على كل فاتورة **مموَّلة من عربونٍ محتجَز** طريقةَ قبضها
 * الحقيقية المشتقّة من طرق القبضات المطبَّقة عليها (تعدّدٌ ⇒ MIXED، بنفس طيّ سائر المسارات).
 *
 * لماذا هنا: `checkoutReceptionInTx` لا يبني دفعةً لمالٍ قُبض سلفاً (إيصاله قائمٌ منذ قبضه —
 * I5)، فلولا هذا الختم لبقيت الفاتورة `paymentMethod = NULL` فتُقرأ «آجلة» وهي مقبوضة.
 * والكتابة **مشروطةٌ بـNULL** حصراً: لا تُلمَس فاتورةٌ ختمت طريقتها من نقدٍ جديد.
 */
async function stampDerivedPaymentMethods(
  tx: Tx,
  appliedPayments: Array<{ paymentId: number; appliedKind: "INVOICE" | "WORKORDER"; appliedId: number }>,
) {
  const invoiceTargets = appliedPayments.filter((p) => p.appliedKind === "INVOICE");
  if (!invoiceTargets.length) return;
  const methodRows = await tx
    .select({ id: orderPayments.id, method: orderPayments.method })
    .from(orderPayments)
    .where(inArray(orderPayments.id, Array.from(new Set(invoiceTargets.map((p) => p.paymentId)))));
  const methodOf = new Map(methodRows.map((r) => [Number(r.id), r.method]));

  const foldedByInvoice = new Map<number, string>();
  for (const p of invoiceTargets) {
    const method = methodOf.get(p.paymentId);
    if (!method) continue;
    foldedByInvoice.set(p.appliedId, mixedAwarePaymentMethod(foldedByInvoice.get(p.appliedId), method));
  }
  for (const [invoiceId, method] of Array.from(foldedByInvoice.entries())) {
    const [current] = await tx
      .select({ method: invoices.paymentMethod })
      .from(invoices)
      .where(eq(invoices.id, invoiceId));
    await tx
      .update(invoices)
      .set({ paymentMethod: mixedAwarePaymentMethod(current?.method, method) })
      .where(eq(invoices.id, invoiceId));
  }
}

async function assertWorkOrderCustomerReadyTx(tx: Tx, customerId: number) {
  const customer = (
    await tx
      .select({
        id: customers.id,
        isActive: customers.isActive,
      })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1)
  )[0];
  if (!customer || !customer.isActive) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "العميل غير موجود أو معطّل",
        why: "أمر الشغل المخصّص يشترط ربطه بعميل نشط مسجّل للتواصل والتسليم",
        doThis: "فعّل سجل العميل أو اختر عميلاً نشطاً ثم أعد تثبيت الطلب",
      }),
    });
  }
}

export interface CommitDraftInput extends CheckoutChargesInput {
  payments?: ReceptionPaymentLeg[];
  draftId: number;
  version: number;
  /** إجمالي ما رآه الموظّف (خام قبل تقريب IQD) — الخادم يعيد الحساب من الأسطر ويرفض الاختلاف:
   *  يمسك ما لا يمسكه version وحده (تحديث صفحةٍ بين العرض والنقر — §٦). */
  expectedTotal: string;
  shiftId: number;
  /** المقبوض الآن (طريقة واحدة للسلة — F7). غيابه جائز لسلّة تخصيصٍ خالصة (م٥: لا شرط عربون). */
  collectNow?: { amount: string; method: "CASH" | "CARD" | "TRANSFER" | "WALLET" | "TELECOM"; reference?: string | null;externalPaymentAttemptId?:number|null;externalPaymentDeviceId?:string|null } | null;
  cashRoundIQD?: boolean;
  priceOverrideApproved?: boolean;
  /** الاستقبال (٨/٨): تأكيد الموظّف توفّر الأصناف غير المجرودة فيزيائياً (بيع بالسالب لطلب COD في الافتتاح). */
  openingSellUnavailableConfirmed?: boolean;
  paymentMode?: ReceptionCheckoutInput["paymentMode"];
  /** ش٦ (§٩.٣): هويّة مُقِرّ تجاوز السعر — يمرّرها الراوتر حين priceOverrideApproved صادقة. */
  priceApprovedBy?: number | null;
  /** ش٦ (V15): أجرة توصيل الطلب المقبوضة الآن أمانةً للمندوب (نقداً في الدرج) — تُكتب مع
   *  الفاتورة الحاملة إيصالاً وقيد DELIVERY_FEE_HELD، وبها يُسنَد الطلب COUNTER بعد التثبيت. */
  deliveryFeeHeld?: string | null;
  deliveryFeeTender?: ReceptionCheckoutInput["deliveryFeeTender"];
  /** ش٧ (قرار المالك ٦/٨): إسناد الطلب لمندوبٍ **داخل معاملة التثبيت** — المتبقّي عهدةٌ عليه
   *  لا نقدٌ في الدرج ولا ذمّةٌ على زبونٍ عابر. */
  delivery?: ReceptionCheckoutInput["delivery"];
  attribution?: ReceptionCheckoutInput["attribution"];
  receptionistUserId?: number | null;
  salesRepId?: number | null;
}

export interface CommitDraftResult extends ReceptionPaymentMetadata,Partial<CheckoutChargesResult> {
  draftId: number;
  draftNumber: string;
  idempotentReplay: boolean;
  regularSale: { invoiceId: number; invoiceNumber: string; shiftId: number | null } | null;
  printSale: { invoiceId: number; invoiceNumber: string; shiftId: number | null } | null;
  /** deposit (ش٤): العربون الموزَّع على الأمر (P+N) — تطبعه التذكرة «مدفوعٌ مقدماً». */
  workOrders: Array<{ workOrderId: number; orderNumber: string; deposit: string }>;
  /** ش٤: تخصيصات المقبوض سلفاً على المستندات (I4) — للعرض والإثبات، لا لحساب لاحق. */
  appliedPayments: Array<{ paymentId: number; appliedKind: "INVOICE" | "WORKORDER"; appliedId: number; amount: string }>;
  /** ش٤: صافي المحتجز الذي طُبِّق في هذا التثبيت. */
  heldApplied: string;
  /** ش٧: الإرسالية المُنشأة في نفس المعاملة (إن أُسنِد الطلب لمندوب) — للطباعة والإشعار. */
  dispatch?: { consignmentNumber: string; codAmount: string; deliveryFee: string } | null;
}

/**
 * البيانات الوصفية اللازمة لبناء **مواد** أوامر الشغل من أسطر المسوّدة (مراجعة PR #495):
 *   • `conversionFactor` لوحدة البيع — بدونه يُستهلك «درزنان» بـ٢ وحداتٍ أساس لا ٢٤ ⇒ مخزونٌ
 *     مُبالَغ وCOGS منقوص (يخرق §٥: `baseQuantity = quantity × conversionFactor`).
 *   • `isService` — الخدمة الكتالوجية بلا مخزون: تسجيلُها مادةً يخلق صفّ `workOrderMaterials`
 *     كاذباً (والاستهلاك لاحقاً يبحث عن رصيد فرعٍ لا وجود له).
 * المسار المباشر في الواجهة يفعل هذا حرفياً منذ ٢٣/٦؛ مسار المسوّدة كان يفقده لأنّ السطر
 * المحفوظ لا يحمل إلا (variantId, productUnitId, quantity) ⇒ نُعيد الاستعلام هنا داخل المعاملة.
 */
export interface DraftLineMeta {
  /** productUnitId → معامل التحويل للوحدة الأساس. */
  factorByUnit: Map<number, number>;
  /** variantId → أهي خدمةٌ بلا مخزون؟ */
  serviceByVariant: Map<number, boolean>;
}

export async function loadDraftLineMeta(
  tx: Tx,
  lines: Array<typeof receptionDraftLines.$inferSelect>,
): Promise<DraftLineMeta> {
  const customs = lines.filter((l) => l.lineKind === "CUSTOM" && l.variantId != null);
  const unitIds = Array.from(new Set(customs.map((l) => Number(l.productUnitId)).filter((n) => Number.isFinite(n) && n > 0)));
  const variantIds = Array.from(
    new Set(
      lines
        .map((l) => (l.variantId != null ? Number(l.variantId) : NaN))
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  );
  const factorByUnit = new Map<number, number>();
  const serviceByVariant = new Map<number, boolean>();
  if (unitIds.length) {
    const rows = await tx
      .select({ id: productUnits.id, factor: productUnits.conversionFactor })
      .from(productUnits)
      .where(inArray(productUnits.id, unitIds));
    for (const r of rows) factorByUnit.set(Number(r.id), Number(r.factor) || 1);
  }
  if (variantIds.length) {
    const rows = await tx
      .select({ id: productVariants.id, isService: products.isService })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(inArray(productVariants.id, variantIds));
    for (const r of rows) serviceByVariant.set(Number(r.id), !!r.isService);
  }
  return { factorByUnit, serviceByVariant };
}

/** تجسيد أسطر المسوّدة إلى مدخل حدّ الالتزام القائم — كل الحرّاس القائمة تعمل كما هي. */
export function materialize(
  draft: typeof receptionDrafts.$inferSelect,
  lines: Array<typeof receptionDraftLines.$inferSelect>,
  input: CommitDraftInput,
  heldNet: ReturnType<typeof money>,
  meta: DraftLineMeta,
  heldHasNonCash = false,
): ReceptionCheckoutInput {
  const goods = lines.filter((l) => l.lineKind === "GOODS");
  const prints = lines.filter((l) => l.lineKind === "PRINT");
  const customs = lines.filter((l) => l.lineKind === "CUSTOM");

  const sum = (ls: typeof lines) =>
    round2(ls.reduce((s, l) => s.plus(money(l.lineTotal)), money("0")));

  // V1 (مرآة الواجهة حرفياً): عند سريان تقريب IQD (بيع مباشر خالص نقديّ) يُرسَل مبلغ البيع
  // **مقرَّباً** — أسطر المسوّدة خامٌ (سعر الحفظ) بينما الموظّف يقبض المقرَّب، وحارس التوزيع
  // في checkoutReceptionInTx يقارن بالمبالغ المُرسَلة ⇒ بلا هذا التقريب يُرفض «يتجاوز الإجمالي»
  // لكل مسوّدةٍ إجماليها ليس مضاعف ٢٥٠ (أمسكته الجولة الحيّة). createSaleInTx يعيد التقريب
  // بنفس الدالة فيتطابقان ويقيّد الفرق ADJUST.
  // ش٤: لو أنزل التقريبُ الإجماليَّ تحت المقبوض سلفاً (عربونٌ = الإجمالي الخام بالضبط + تقريبٌ
  // لأسفل) لَما وُجد للفارق مخرجٌ (ردٌّ قسريّ لـ<=125 ديناراً) — نتخطّى التقريب حينها.
  const roundingTender = input.payments
    ? { method: input.payments.every(l => l.method === "CASH") ? "CASH" : "CARD", amount: input.payments.reduce((sum, leg) => sum.plus(money(leg.amount)), money(0)).toFixed(2) }
    : input.collectNow;
  const hasDraftOrderDelivery = Boolean(input.delivery || decodeDraftNotes(draft.notes).orderDelivery);
  const roundingDisabled = heldHasNonCash || hasDraftOrderDelivery;
  const rawRound =
    !roundingDisabled &&
    input.cashRoundIQD === true &&
    roundingTender?.method === "CASH" &&
    (input.payments === undefined || money(roundingTender!.amount).plus(heldNet).gte(roundCashIQD(sum(goods)))) &&
    goods.length > 0 && prints.length === 0 && customs.length === 0;
  // `.lte` لا `.lt` (مراجعة ش٤): عند تساوي المحتجز مع المقرَّب بالضبط (عربون 5,000 على 5,100
  // تُقرَّب 5,000) كان التقريب يبقى فيصير applied=5,100 > 5,000 ⇒ طريقٌ نقديّ مسدود بلا مخرج.
  const roundActive = rawRound && !roundCashIQD(sum(goods)).lte(heldNet);
  let goodsAmount = roundActive ? roundCashIQD(sum(goods)) : sum(goods);
  let printAmount = sum(prints);

  // ش٦ — تقريب السلّة المختلطة: فرقُ تقريب السلّة **كلّها** (بضاعة+طباعة+تخصيص) يُحمَّل على
  // فاتورةٍ واحدةٍ حاملة (البيع المباشر ثم الطباعة) عبر cashRoundingOverride. شروطه:
  // نقديٌّ كامل الآن (المقبوض + المحتجز = المقرَّب بالضبط — دفعةٌ جزئية تجعل التقريب بلا معنى)،
  // وفاتورةٌ تحمل الفرق، وحاملُها لا ينقلب صفراً/سالباً، والمقرَّب فوق المحتجز (نفس مأزق ش٤).
  let mixedRoundTarget: "SALE" | "PRINT" | null = null;
  if (
    !roundingDisabled &&
    input.cashRoundIQD === true &&
    roundingTender?.method === "CASH" &&
    !rawRound &&
    (goods.length > 0 || prints.length > 0)
  ) {
    const grandAll = round2(sum(goods).plus(sum(prints)).plus(sum(customs)));
    const roundedAll = roundCashIQD(grandAll);
    const delta = roundedAll.minus(grandAll);
    const carrier = goods.length > 0 ? "SALE" as const : "PRINT" as const;
    const carrierRaw = carrier === "SALE" ? sum(goods) : sum(prints);
    const availableCash = round2(money(roundingTender!.amount).plus(heldNet));
    // Split legs carry raw tender, including change; legacy collectNow is already capped.
    const fullCashNow = input.payments ? availableCash.gte(roundedAll) : availableCash.eq(roundedAll);
    if (!delta.isZero() && fullCashNow && !roundedAll.lte(heldNet) && carrierRaw.plus(delta).gt(0)) {
      mixedRoundTarget = carrier;
      if (carrier === "SALE") goodsAmount = round2(carrierRaw.plus(delta));
      else printAmount = round2(carrierRaw.plus(delta));
    }
  }

  const draftSpecSchema = z.object({
    laborCost: z.string().optional(),
    priority: z.enum(["LOW", "NORMAL", "URGENT"]).optional(),
    hasDelivery: z.boolean().optional(),
    deliveryAddress: z.string().nullish(),
    deliveryPhone: z.string().nullish(),
    deliveryCost: z.string().optional(),
    deliveryFeeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).optional(),
    paymentReceiptUrl: z.string().nullish(),
    paymentReceiptImages: z.array(z.object({ dataUrl: z.string(), name: z.string().nullish() }).passthrough()).optional(),
    recipeSelections: recipeSelectionsSchema.optional(),
    materials: z
      .array(
        z
          .object({
            variantId: z.number().int().positive(),
            baseQuantity: z.number().positive(),
            productUnitId: z.number().int().positive().nullish(),
          })
          .passthrough(),
      )
      .optional(),
  }).passthrough();

  const parseDraftSpec = (printSpec: string | null | undefined, lineTitle?: string | null) => {
    if (!printSpec) return {};
    let raw: unknown;
    try {
      raw = JSON.parse(printSpec);
    } catch {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تثبيت المسودة بسبب تلف مواصفات السطر",
          why: `بيانات المواصفات للسطر (${lineTitle ?? "خدمة"}) ليست بصيغة JSON صالحة`,
          doThis: "افتح المسودة واعد حفظ مواصفات السطر المتضرر قبل التثبيت",
        }),
      });
    }
    const parsed = draftSpecSchema.safeParse(raw);
    if (!parsed.success || Array.isArray(raw)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تثبيت المسودة بسبب مواصفات غير صالحة",
          why: `بنية مواصفات السطر (${lineTitle ?? "خدمة"}) غير متوافقة مع عقد اوامر الشغل`,
          doThis: "افتح تعديل السطر في المسودة واحفظ المواصفات من جديد ثم اعد التثبيت",
        }),
      });
    }
    return parsed.data;
  };

  const parseRecipeSelections = (printSpec: string | null | undefined, lineTitle?: string | null): RecipeLineSelection[] | undefined => {
    if (!printSpec) return undefined;
    const parsed = parseDraftSpec(printSpec, lineTitle);
    if (!parsed.recipeSelections || parsed.recipeSelections.length === 0) return undefined;
    return stripRecipeSelectionMeta(parsed.recipeSelections);
  };

  const stripPoisonedColorHeader = (text: string | null | undefined): string | null => {
    if (!text) return null;
    const rawLines = text.split(/\r?\n/);
    if (!rawLines[0]?.startsWith("[الألوان/المواد] ")) return text;
    const rest = rawLines.slice(1);
    if (rest[0] === "---") rest.shift();
    const cleaned = rest.join("\n").trim();
    return cleaned || null;
  };

  const baseSaleLine = (l: (typeof lines)[number], allowRecipeSelections: boolean) => {
    const recipeSelections = allowRecipeSelections
      ? parseRecipeSelections(l.printSpec, l.title)
      : undefined;
    return {
      variantId: Number(l.variantId),
      productUnitId: Number(l.productUnitId),
      quantity: String(l.quantity),
      // سعر المسوّدة المخزَّن (الفعّال وقت الحفظ، والخصم اليدويّ مطويٌّ فيه) يُثبَّت صراحةً —
      // لا إعادة تسعيرٍ صامتة بين الحفظ والتثبيت (نفس عقيدة الالتقاط الأوفلاينيّ).
      unitPriceOverride: money(l.unitPrice).toFixed(2),
      ...(money(l.discountAmount).gt(0) ? { discountAmount: money(l.discountAmount).toFixed(2) } : {}),
      ...(recipeSelections ? { recipeSelections } : {}),
    };
  };

  const isServiceLine = (l: (typeof lines)[number]) =>
    l.variantId != null && meta.serviceByVariant.get(Number(l.variantId)) === true;

  const printSaleLine = (l: (typeof lines)[number]) => baseSaleLine(l, isServiceLine(l));

  const goodsSaleLine = (l: (typeof lines)[number]) => {
    const totalDisc = money(l.discountAmount ?? "0");
    const rawPromoDisc =
      l.promotionId != null && Number(l.promotionId) > 0 && l.promotionDiscount != null
        ? money(l.promotionDiscount)
        : money("0");
    const promoDisc = rawPromoDisc.gt(totalDisc)
      ? totalDisc
      : rawPromoDisc.lt(0)
        ? money("0")
        : round2(rawPromoDisc);
    return {
      ...baseSaleLine(l, isServiceLine(l)),
      ...(l.promotionId != null && Number(l.promotionId) > 0 && promoDisc.gt(0)
        ? {
            promotionId: Number(l.promotionId),
            promotionDiscount: promoDisc.toFixed(2),
          }
        : {}),
    };
  };

  const customCount = customs.length;
  /** CUSTOM: المواصفة الكاملة من printSpec (CustomizationData عدا الصور) + الصور من عمودها. */
  const workOrderOf = (l: (typeof lines)[number], index: number) => {
    const s = parseDraftSpec(l.printSpec, l.title);
    let images: Array<{ url: string; caption?: string | null; sortOrder?: number | null; kind?: string | null }> = [];
    if (l.designImages) {
      try {
        const parsedImgs = JSON.parse(l.designImages);
        if (!Array.isArray(parsedImgs)) throw new Error("not_array");
        images = parsedImgs;
      } catch {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر تثبيت المسودة بسبب تلف مرفقات التصميم",
            why: `بيانات الصور المرفقة للسطر (${l.title ?? "خدمة"}) غير صالحة`,
            doThis: "افتح المسودة واعد حفظ مرفقات السطر قبل التثبيت",
          }),
        });
      }
    }
    const receiptEntry = images.find((img) => img.kind === "PAYMENT_RECEIPT");
    const designOnly = images.filter((img) => img.kind !== "PAYMENT_RECEIPT");
    const resolvedReceiptUrl =
      receiptEntry?.url?.trim() ||
      (typeof s.paymentReceiptUrl === "string" ? s.paymentReceiptUrl.trim() : "") ||
      s.paymentReceiptImages?.[0]?.dataUrl?.trim() ||
      null;
    // مواد الأمر — **مرآة المسار المباشر حرفياً** (مراجعة PR #495): الخدمة الكتالوجية بلا مواد،
    // وغيرها يستهلك `الكمية × معامل التحويل` بالوحدة الأساس (§٥) لا كمية وحدة البيع الخام.
    const qtyInt = Math.max(1, Math.round(Number(l.quantity)));
    const variantId = l.variantId != null ? Number(l.variantId) : null;
    const isServiceVariant = variantId != null && meta.serviceByVariant.get(variantId) === true;
    const factor = l.productUnitId != null ? (meta.factorByUnit.get(Number(l.productUnitId)) ?? 1) : 1;
    const hasUnifiedDraftNumber = /^\d+$/.test(draft.draftNumber.trim());
    const hasRetail = goods.length > 0 || prints.length > 0;
    const orderNumber = hasUnifiedDraftNumber
      ? (customCount === 1 && !hasRetail)
        ? formatDocumentNumber(draft.draftNumber, 0)
        : formatDocumentNumber(draft.draftNumber, index + 1)
      : undefined;
    const rawParsedSelections = parseRecipeSelections(l.printSpec, l.title);
    const recipeSelections = isServiceVariant ? rawParsedSelections : undefined;
    const cleanCustomizationText =
      !isServiceVariant && rawParsedSelections?.length
        ? stripPoisonedColorHeader(l.customizationText)
        : (l.customizationText ?? null);
    const rawExplicitMats: readonly DraftMaterialInput[] =
      Array.isArray(l.materialsJson) && l.materialsJson.length > 0
        ? l.materialsJson
        : Array.isArray(s.materials)
          ? s.materials
          : [];
    const mergedMats = new Map<number, Decimal>();
    for (const m of rawExplicitMats) {
      const mVid = Number(m.variantId);
      if (!Number.isInteger(mVid) || mVid <= 0) continue;
      if (isServiceVariant && variantId != null && mVid === variantId) continue;
      const mQty = new Decimal(String(m.baseQuantity ?? 0)).toDecimalPlaces(
        4,
        Decimal.ROUND_HALF_UP,
      );
      if (mQty.lte(0)) continue;
      mergedMats.set(
        mVid,
        (mergedMats.get(mVid) ?? new Decimal(0))
          .plus(mQty)
          .toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
      );
    }
    if (variantId != null && !isServiceVariant) {
      const baseRequired = money(l.quantity)
        .times(money(factor))
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      const prevBase = mergedMats.get(variantId) ?? new Decimal(0);
      mergedMats.set(variantId, Decimal.max(prevBase, baseRequired));
    }
    const resolvedMaterials = Array.from(mergedMats.entries())
      .sort((a, b) => a[0] - b[0])
      .filter(([, q]) => q.gt(0))
      .map(([mVid, q]) => ({ variantId: mVid, baseQuantity: q.toNumber() }));
    const savedOrderDeliveryForWo = !hasRetail ? decodeDraftNotes(draft.notes).orderDelivery : null;
    const inheritOrderDelivery = !s.hasDelivery && Boolean(savedOrderDeliveryForWo);
    const effectiveWoHasDelivery = Boolean(s.hasDelivery) || inheritOrderDelivery;
    const effectiveWoDeliveryCost =
      s.hasDelivery && s.deliveryCost
        ? money(s.deliveryCost).toFixed(2)
        : inheritOrderDelivery && index === 0 && savedOrderDeliveryForWo?.fee
          ? money(savedOrderDeliveryForWo.fee).toFixed(2)
          : "0";
    const effectiveWoFeeCollection = s.hasDelivery
      ? (s.deliveryFeeCollection ?? "COURIER")
      : inheritOrderDelivery
        ? (savedOrderDeliveryForWo?.feeCollection ?? "COURIER")
        : "COURIER";
    return {
      orderNumber,
      baseVariantId: variantId,
      baseProductUnitId: l.productUnitId != null ? Number(l.productUnitId) : null,
      title: l.title ?? "خدمة / أمر شغل",
      customizationText: cleanCustomizationText,
      quantity: qtyInt,
      materials: resolvedMaterials,
      ...(recipeSelections ? { recipeSelections } : {}),
      laborCost: s.laborCost ? money(s.laborCost).toFixed(2) : "0",
      salePrice: money(l.lineTotal).toFixed(2),
      dueDate: l.dueDate ? new Date(l.dueDate).toISOString().slice(0, 10) : null,
      priority: s.priority ?? "NORMAL",
      assignedTo: l.assignedTo ?? undefined,
      deposit: "0.00", // العرابين الحقيقية على المسوّدة تُخصَّص في ش٤ (orderPayments/allocateAtCommit)
      paymentMethod: null,
      paymentReference: null,
      paymentReceiptUrl: resolvedReceiptUrl,
      draftId: Number(draft.id),
      receptionChannel: toWorkOrderChannel(draft.channel),
      channelHandle: draft.channelHandle ?? null,
      hasDelivery: effectiveWoHasDelivery,
      deliveryAddress:
        s.deliveryAddress ||
        (inheritOrderDelivery
          ? formatAddressWithGovernorate(
              savedOrderDeliveryForWo?.governorate,
              savedOrderDeliveryForWo?.address,
            )
          : null),
      deliveryPhone: s.deliveryPhone || (inheritOrderDelivery ? savedOrderDeliveryForWo?.recipientPhone || null : null),
      deliveryCost: effectiveWoDeliveryCost,
      deliveryFeeCollection: effectiveWoFeeCollection,
      designImages: designOnly.map((img, i) => ({ url: img.url, caption: img.caption ?? null, sortOrder: img.sortOrder ?? i })),
    };
  };

  const resolvedDelivery =
    input.delivery ??
    (() => {
      const savedOrderDelivery = decodeDraftNotes(draft.notes).orderDelivery;
      if (!savedOrderDelivery || (goods.length === 0 && prints.length === 0))
        return null;
      return {
        partyId: savedOrderDelivery.partyId,
        fee: savedOrderDelivery.fee || "0",
        feeCollection: savedOrderDelivery.feeCollection,
        recipientName: savedOrderDelivery.recipientName || undefined,
        recipientPhone: savedOrderDelivery.recipientPhone || undefined,
        address: savedOrderDelivery.address || undefined,
        governorate: savedOrderDelivery.governorate || undefined,
        externalTrackingRef: savedOrderDelivery.externalTrackingRef || undefined,
      };
    })();

  return {
    branchId: Number(draft.branchId),
    ...(normalizeCheckoutChargesIntent(draft.checkoutCharges)??{}),chargePayments:input.chargePayments,
    trackingNumber: /^\d+$/.test(draft.draftNumber.trim()) ? draft.draftNumber : null,
    shiftId: input.shiftId,
    customerId: draft.customerId != null ? Number(draft.customerId) : null,
    contactName: draft.customerId == null ? draft.contactName : null,
    contactPhone: draft.customerId == null ? draft.contactPhone : null,
    // صدق طريقة الدفع (١٨/٨): بلا قبضٍ الآن ⇒ **لا طريقة**. كان `?? "CASH"` يختلق «نقدي»
    // لتثبيتٍ صفريّ القبض (سلّة تخصيصٍ خالصة بلا عربون مسموحةٌ صراحةً) فتُقرأ الفاتورة مدفوعةً
    // نقداً وهي آجلة، وتسقط من فلتر «آجل» (paymentMethod IS NULL) — بلاغ المالك.
    ...(input.payments === undefined ? {} : { payments: input.payments }),
    paymentMethod: input.collectNow?.method ?? null,
    paymentReference: input.collectNow?.reference ?? null,
    ...(input.collectNow?.externalPaymentAttemptId != null ? {paymentExternalPaymentAttemptId:input.collectNow.externalPaymentAttemptId,paymentExternalPaymentDeviceId:input.collectNow.externalPaymentDeviceId} : {}),
    paidAmount: input.collectNow
      ? money(input.collectNow.amount).toFixed(2)
      : input.paymentMode === "COD" || input.paymentMode === "CREDIT"
        ? "0.00"
        : null,
    ...(input.paymentMode != null ? { paymentMode: input.paymentMode } : {}),
    ...((input.paymentMode === "COD" || input.paymentMode === "CREDIT") &&
    !resolvedDelivery &&
    (goods.length > 0 || prints.length > 0)
      ? { deferredDirect: true }
      : {}),
    // ش٤: صافي المحتجز على المسوّدة يدخل التوزيع أولاً — الإيصالات قائمة منذ القبض (I5).
    preCollected: heldNet.gt(0) ? { total: heldNet.toFixed(2) } : null,
    clientRequestId: draft.commitRequestId,
    priceTier: draft.priceTier as never,
    couponCode: null, // مرفوضٌ بنيوياً على مسار التثبيت في v1 (ملاحظة ١.٨ — ينسف expectedTotal)
    // العلم المُمرَّر هو المُشتقّ (roundActive) لا الخام — لو أُسقط التقريب لحماية المقبوض سلفاً
    // يجب ألّا يعيد createSaleInTx تقريبه من جهته فينحرف الطرفان.
    cashRoundIQD: roundActive,
    cashRoundingOverride: mixedRoundTarget,
    deliveryFeeHeld: input.deliveryFeeHeld ?? null,
    ...(input.deliveryFeeTender != null ? {deliveryFeeTender:input.deliveryFeeTender} : {}),
    delivery: resolvedDelivery,
    ...(input.attribution !== undefined ? { attribution: input.attribution } : {}),
    ...(input.receptionistUserId !== undefined ? { receptionistUserId: input.receptionistUserId } : {}),
    ...(input.salesRepId !== undefined ? { salesRepId: input.salesRepId } : {}),
    openingSellUnavailableConfirmed: input.openingSellUnavailableConfirmed === true,
    priceApprovedBy: input.priceApprovedBy ?? null,
    regularSale: goods.length ? { lines: goods.map(goodsSaleLine), amount: goodsAmount.toFixed(2) } : null,
    printSale: prints.length ? { lines: prints.map(printSaleLine), amount: printAmount.toFixed(2) } : null,
    workOrders: customs.map((l, i) => workOrderOf(l, i)),
    priceOverrideApproved: input.priceOverrideApproved === true,
  };
}

/** إعادة بناء نتيجة تثبيتٍ سبق التزامه — من مفاتيح idempotency لا من أعمدة الرأس (٢.١٠). */
async function rebuildResult(
  tx: Tx,
  draft: typeof receptionDrafts.$inferSelect,
  customCount: number,
): Promise<CommitDraftResult> {
  const bySource = async (suffix: string) => {
    const row = (
      await tx
        .select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber, shiftId: invoices.shiftId })
        .from(invoices)
        .where(eq(invoices.sourceId, `${draft.commitRequestId}${suffix}`))
        .limit(1)
    )[0];
    return row
      ? { invoiceId: Number(row.id), invoiceNumber: row.invoiceNumber, shiftId: row.shiftId == null ? null : Number(row.shiftId) }
      : null;
  };
  const regularSale = await bySource("-sale");
  const printSale = await bySource("-print");
  const workOrders: Array<{ workOrderId: number; orderNumber: string; deposit: string }> = [];
  for (let i = 0; i < customCount; i += 1) {
    const id = await findIdempotentRefId(tx, "workOrder.create", `${draft.commitRequestId}-wo-${i}`);
    if (id == null) break;
    const wo = (
      await tx
        .select({ orderNumber: workOrdersTable.orderNumber, deposit: workOrdersTable.deposit })
        .from(workOrdersTable)
        .where(eq(workOrdersTable.id, id))
        .limit(1)
    )[0];
    workOrders.push({ workOrderId: id, orderNumber: wo?.orderNumber ?? "", deposit: String(wo?.deposit ?? "0.00") });
  }
  // ش٤: التخصيصات المكتوبة فعلاً — النتيجة المُعادة مطابقة تماماً للأولى (I8).
  const appRows = await tx
    .select()
    .from(orderPayments)
    .where(and(eq(orderPayments.draftId, Number(draft.id)), eq(orderPayments.kind, "APPLICATION")))
    .orderBy(asc(orderPayments.id));
  const appliedPayments = appRows.map((r) => ({
    paymentId: Number(r.parentPaymentId),
    appliedKind: (r.appliedKind ?? "INVOICE") as "INVOICE" | "WORKORDER",
    appliedId: Number(r.appliedId),
    amount: String(r.amount),
  }));
  const heldApplied = toDbMoney(
    round2(appRows.reduce((s, r) => s.plus(money(r.amount)), money("0"))),
  );
  return {
    draftId: Number(draft.id),
    draftNumber: draft.draftNumber,
    idempotentReplay: true,
    regularSale,
    printSale,
    workOrders,
    appliedPayments,
    heldApplied,
  };
}

export async function commitDraft(input: CommitDraftInput, actor: Actor & { role?: string }) {
  return withTx(async (tx) => {
    if (input.payments !== undefined && input.collectNow != null) splitPaymentError("لا تجمع payments مع collectNow");
    // (ب) قفلٌ تشاؤميّ: تثبيتان متزامنان من جهازين ⇒ الثاني ينتظر ثم يجد COMMITTED فيُعيد
    // **نفس** النتيجة (I8) — لا مصفوفةً فارغة ولا مستندات مزدوجة.
    const draft = (
      await tx.select().from(receptionDrafts).where(eq(receptionDrafts.id, input.draftId)).for("update").limit(1)
    )[0];
    if (!draft) throw new TRPCError({ code: "NOT_FOUND", message: "المسوّدة غير موجودة" });
    // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران (owner مُطبَّع ⇒ admin)؛ المدير مقيَّدٌ بفرعه.
    const elevated = actor.role === "admin" || actor.isOwner === true;
    if (!elevated && (actor.branchId == null || Number(draft.branchId) !== Number(actor.branchId))) {
      throw new TRPCError({ code: "FORBIDDEN", message: "المسوّدة تخصّ فرعاً آخر" });
    }

    const lines = await tx
      .select()
      .from(receptionDraftLines)
      .where(eq(receptionDraftLines.draftId, input.draftId))
      .orderBy(asc(receptionDraftLines.sortOrder), asc(receptionDraftLines.id));

    const savedCharges=normalizeCheckoutChargesIntent(draft.checkoutCharges);
    if((input.serviceCharges!==undefined||input.approvedChargeAllocations!==undefined)&&idempotencyHash(normalizeCheckoutChargesIntent({serviceCharges:input.serviceCharges,approvedChargeAllocations:input.approvedChargeAllocations}))!==idempotencyHash(savedCharges))
      throw new TRPCError({code:"CONFLICT",message:appErrorMessage({what:"تغيرت أجور الطلب المحفوظ",why:"الأجور المرسلة لا تطابق نية الأجر المحفوظة تحت نسخة المسودة الحالية",doThis:"احفظ تعديل الأجور وحدّث نسخة الطلب ثم أعد التثبيت بنفس مفتاح القبض"})});
    const tenderFingerprint = idempotencyHash({
      fee:input.deliveryFeeHeld ?? null,tender:input.deliveryFeeTender ?? null,collectNow:input.collectNow ?? null,...(input.payments === undefined ? {} : {payments:input.payments}),
      ...(savedCharges?{checkoutCharges:savedCharges,chargePayments:input.chargePayments??null}:{}),
    });
    const tenderRecorded = await checkIdempotency(tx,"reception.draftFeeTender",draft.commitRequestId,tenderFingerprint,{requireStoredHash:true});
    if (draft.status !== "OPEN") {
      if (draft.status === "COMMITTED") {
        if (input.deliveryFeeTender != null && tenderRecorded == null) throw new TRPCError({code:"CONFLICT",message:appErrorMessage({
          what:"تعذّر تبديل وسيلة أجرة طلب مثبت",why:"التثبيت الأصلي لا يملك تخصيص قبض موثقاً بهذه الحمولة",doThis:"راجع إيصال الأجرة الأصلي ولا تؤكد عملية بطاقة جديدة لإعادة طلب قديم",
        })});
        const rebuilt = await rebuildResult(tx, draft, lines.filter((l) => l.lineKind === "CUSTOM").length);
        if (input.payments !== undefined) {
          const metadata = await readReceptionSplitMetadata(tx, draft.commitRequestId);
          if (!metadata) splitPaymentError("التثبيت الأصلي لا يملك دفعات مقسّمة موثقة");
          return { ...rebuilt, ...metadata,...(savedCharges?await readCheckoutChargesMetadataTx(tx,{branchId:Number(draft.branchId),clientRequestId:draft.commitRequestId},actor,"reception.draftCommit"):{}) };
        }
        return {...rebuilt,...(savedCharges?await readCheckoutChargesMetadataTx(tx,{branchId:Number(draft.branchId),clientRequestId:draft.commitRequestId},actor,"reception.draftCommit"):{})};
      }
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: draft.status === "CANCELLED" ? "المسوّدة أُلغيت — لا تُثبَّت" : "المسوّدة انقضت — أنشئ طلباً جديداً",
      });
    }
    if (lines.length === 0) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "المسوّدة فارغة — أضف بنوداً قبل التثبيت" });
    }
    // (أ) version: تحريرُ زميلٍ بين عرضك ونقرك ⇒ CONFLICT لا تثبيتُ ما لم تَرَه.
    if (Number(draft.version) !== input.version) {
      throw new TRPCError({ code: "CONFLICT", message: "حُدِّثت المسوّدة بعد عرضك — أُعيد تحميلها، راجع ثم ثبّت" });
    }
    await assertReceptionLinesEligibleTx(tx, lines);
    // expectedTotal: يُعاد الحساب من الأسطر (لا من عمود الرأس — ذاكرة عرض).
    const recomputed = round2(lines.reduce((s, l) => s.plus(money(l.lineTotal)), money("0")));
    if (!recomputed.eq(round2(money(input.expectedTotal)))) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `إجمالي المسوّدة تغيّر (${recomputed.toFixed(2)} لا ${money(input.expectedTotal).toFixed(2)}) — راجع الطلب ثم ثبّت`,
      });
    }
    // القاعدة ٧ (ش٤ — بالجمع الفعليّ من orderPayments تحت قفل المسوّدة): إجمالي المستند
    // المُعاد حسابه >= صافي المقبوض سلفاً، وإلا فالموظّف حذف/خفّض بعد القبض بما يجعل المال
    // بلا وعاء — يُردّ الفارق أولاً (refundDeposit) ثم يُثبَّت.
    // منع تثبيت الطلب المحفوظ ما دام يوجد طلب رد عربون غير نقدي معلّق بانتظار قرار المالك،
    // كي لا يُصرَف العربون نفسه مرّتين (مرّة عند التثبيت ومرّة عند اعتماد الرد).
    const pendingDraftRefunds = await tx
      .select({ id: receipts.id })
      .from(receipts)
      .where(
        and(
          eq(receipts.direction, "OUT"),
          eq(receipts.status, "PENDING"),
          eq(receipts.approvalStatus, "PENDING_APPROVAL"),
          like(
            receipts.internalNote,
            `WORK_ORDER_CUSTOMER_REFUND:DRAFT_DEPOSIT:${input.draftId}:%`,
          ),
        ),
      )
      .for("update")
      .limit(1);
    if (pendingDraftRefunds.length > 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تثبيت الطلب المحفوظ",
          why: "يوجد طلب رد عربون غير نقدي معلّق بانتظار اعتماد المالك على هذه المسوّدة",
          doThis: "اعتمد أو ارفض طلب رد العربون المعلّق أولاً ثم أعد تثبيت الطلب",
        }),
      });
    }
    // عند تثبيت المسوّدة فعلياً، تُغلق تلقائياً أي طلبات رد عربون غير نقدي مرفوضة سابقة على هذه المسوّدة
    // حتى لا تبقى عالقة في قائمة طلبات رد العربون بعد استهلاك العربون في الفاتورة/أمر الشغل.
    await tx
      .update(receipts)
      .set({
        internalNote: sql`CONCAT(${receipts.internalNote}, ':DISMISSED')`,
      })
      .where(
        and(
          eq(receipts.direction, "OUT"),
          eq(receipts.status, "FAILED"),
          eq(receipts.approvalStatus, "REJECTED"),
          like(
            receipts.internalNote,
            `WORK_ORDER_CUSTOMER_REFUND:DRAFT_DEPOSIT:${input.draftId}:%`,
          ),
          notLike(receipts.internalNote, "%:REPLACED_BY:%"),
          notLike(receipts.internalNote, "%:DISMISSED%"),
        ),
      );
    const heldNet = await heldNetOfDraft(tx, input.draftId);
    if (heldNet.gt(recomputed)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `المقبوض سلفاً (${heldNet.toFixed(2)}) يتجاوز إجمالي الطلب (${recomputed.toFixed(2)}) — رُدَّ الفارق أولاً (ردّ عربون) ثم ثبّت`,
      });
    }
    // صمّام عميل القبض (مراجعة ش٤ — يغلق أيّ بابٍ مستقبليّ يغيّر العميل من غير syncDraft):
    // قيود العربون مختومة بعميل لحظة القبض؛ تثبيتٌ لعميلٍ مغاير يفصم القيد عن فاتورته.
    if (heldNet.gt(0)) {
      const heldRows = await tx
        .select({ customerId: orderPayments.customerId })
        .from(orderPayments)
        .where(and(
          eq(orderPayments.draftId, input.draftId),
          eq(orderPayments.kind, "COLLECTION"),
          eq(orderPayments.status, "HELD"),
        ));
      const draftCustomer = draft.customerId != null ? Number(draft.customerId) : null;
      const mismatch = heldRows.some(
        (r) => (r.customerId != null ? Number(r.customerId) : null) !== draftCustomer,
      );
      if (mismatch) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "عرابين الطلب مقبوضة باسم طرفٍ يخالف عميله الحاليّ — رُدَّ العربون ثم أعد قبضه بالاسم الصحيح",
        });
      }
    }
    if (draft.customerId != null && lines.some((l) => l.lineKind === "CUSTOM")) {
      await assertWorkOrderCustomerReadyTx(tx, Number(draft.customerId));
    }
    // بضاعة/طباعة تُدفع كاملةً عند التثبيت: يلزم قبضٌ الآن **إلا إذا** غطّاها المحتجز سلفاً.
    const hasDirect = lines.some((l) => l.lineKind !== "CUSTOM");
    const directTotal = round2(
      lines.filter((l) => l.lineKind !== "CUSTOM").reduce((s, l) => s.plus(money(l.lineTotal)), money("0")),
    );
    // ش٧ (قرار المالك ٦/٨): طلبٌ يُسنَد لمندوبٍ **مُستثنى** — الزبون يدفع عند الاستلام، فلا
    // يُجبَر الكاشير على «قبض» مالٍ لم يستلمه (فائضُ درجٍ يُحاسَب عليه). المتبقّي عهدةُ مندوب.
    const hasEffectiveDelivery = Boolean(
      input.delivery || (hasDirect && decodeDraftNotes(draft.notes).orderDelivery),
    );
    const isCodReservation = input.paymentMode === "COD" && draft.customerId != null;
    if (!hasEffectiveDelivery && !isCodReservation && hasDirect && !input.collectNow && input.payments === undefined && heldNet.lt(directTotal)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: heldNet.gt(0)
          ? `المقبوض سلفاً (${heldNet.toFixed(2)}) لا يغطّي البضاعة/الطباعة (${directTotal.toFixed(2)}) — أدخل المبلغ المتبقّي ثم ثبّت`
          : "السلة فيها بضاعة/طباعة تُدفع الآن — أدخل المبلغ المقبوض ثم ثبّت",
      });
    }
    // مراجعة عدائية (٥/٨): أجرة «مقبوضة في الاستقبال» (COUNTER) على مسار المسوّدة —
    // createWorkOrderInTx يكتب إيصال IN بالأجرة **حتماً** بينما collectNow لا يستطيع شمولها
    // بنيوياً (الأجرة خارج grandTotal) ⇒ إيصالُ نقدٍ لم يُقبَض يمنع إغلاق الوردية. تُرفض هنا
    // حتى تعالجها ش٦ (deliveryFeeHeld على مستوى الطلب) — «المندوب يقبضها» و«على المكتبة» يمرّان.
    for (const l of lines) {
      if (l.lineKind !== "CUSTOM" || !l.printSpec) continue;
      let spec: { hasDelivery?: boolean; deliveryFeeCollection?: string; deliveryCost?: string };
      try {
        const rawSpec = JSON.parse(l.printSpec);
        if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) throw new Error("invalid_spec");
        spec = rawSpec as { hasDelivery?: boolean; deliveryFeeCollection?: string; deliveryCost?: string };
      } catch {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر تثبيت المسودة بسبب تلف مواصفات السطر",
            why: `بيانات المواصفات للسطر (${l.title ?? "تخصيص"}) غير صالحة`,
            doThis: "افتح المسودة واعد حفظ مواصفات السطر المتضرر قبل التثبيت",
          }),
        });
      }
      if (spec.hasDelivery && spec.deliveryFeeCollection === "COUNTER" && money(spec.deliveryCost ?? "0").gt(0)) {
        if(input.deliveryFeeTender!=null && money(input.deliveryFeeHeld??"0").gt(0))continue;
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `بند «${l.title ?? "تخصيص"}»: أجرة التوصيل «مقبوضة في الاستقبال» غير مدعومة على الطلب المحفوظ بعد — اختر «المندوب يقبضها من الزبون» أو «على المكتبة»، أو أتمّ الطلب من السلة مباشرةً`,
        });
      }
    }

    const heldMethodRows = await tx
      .select({ method: orderPayments.method })
      .from(orderPayments)
      .where(
        and(
          eq(orderPayments.draftId, input.draftId),
          eq(orderPayments.kind, "COLLECTION"),
          eq(orderPayments.status, "HELD"),
        ),
      );
    const heldHasNonCash =
      heldNet.gt(0) && heldMethodRows.some((r) => r.method !== "CASH");
    const lineMeta = await loadDraftLineMeta(tx, lines);
    const checkoutInput = materialize(draft, lines, input, heldNet, lineMeta, heldHasNonCash);
    const result = await checkoutReceptionInTx(tx, checkoutInput, actor,"reception.draftCommit");
    if ((input.deliveryFeeTender != null || input.payments !== undefined||savedCharges!=null) && tenderRecorded == null) {
      await recordIdempotencyKey(tx,"reception.draftFeeTender",draft.commitRequestId,Number(draft.id),tenderFingerprint);
    }

    // ش٤ (§٧.٣ خطوة ٦): تخصيص المحتجز على المستندات بنفس حصص الجشع الخادميّ (preSplit) —
    // صفوف APPLICATION + COLLECTION⇒APPLIED + ختم الإيصال أحاديّ الهدف بفاتورته.
    const targets: AllocationTarget[] = [];
    if (result.regularSale && money(result.preSplit.sale).gt(0)) {
      targets.push({ kind: "INVOICE", id: result.regularSale.invoiceId, preAmount: result.preSplit.sale });
    }
    if (result.printSale && money(result.preSplit.print).gt(0)) {
      targets.push({ kind: "INVOICE", id: result.printSale.invoiceId, preAmount: result.preSplit.print });
    }
    result.workOrders.forEach((w, i) => {
      const pre = result.preSplit.workOrders[i] ?? "0.00";
      if (money(pre).gt(0)) targets.push({ kind: "WORKORDER", id: w.workOrderId, preAmount: pre });
    });
    const { appliedPayments } = targets.length
      ? await allocateAtCommit(tx, { draftId: input.draftId, targets, actor })
      : { appliedPayments: [] };

    // صدق طريقة الدفع (١٨/٨) — فاتورةٌ مموَّلةٌ من عربونٍ محتجَز: `checkoutReceptionInTx` لا
    // يبني لها دفعةً (المال قُبض سابقاً وله إيصاله — I5) فتُختَم NULL. لكنّها **ليست آجلة**:
    // قُبضت فعلاً بطريقة العربون. نشتقّها الآن من طرق القبضات المطبَّقة عليها — بعد
    // allocateAtCommit حيث تُعرف الحصص — بنفس طيّ `mixedAwarePaymentMethod` (تعدّد ⇒ MIXED).
    await stampDerivedPaymentMethods(tx, appliedPayments);

    // ربط المحادثة بأمر الشغل **داخل معاملة التثبيت** (١٩/٨): إمّا (أمر شغل +
    // محادثةٌ مربوطة) وإمّا لا شيء — لا ظنٌّ لاحق يسقط إن انقطعت الشبكة.
    // والأوّل وحده: العمود علاقةٌ واحدٌ-لواحد، وسلّةٌ فيها أوامرُ عدّة خيطُها واحد.
    if (draft.conversationId != null && result.workOrders.length > 0) {
      await linkConversationToWorkOrderTx(
        tx,
        Number(draft.conversationId),
        Number(result.workOrders[0].workOrderId),
        actor,
      );
    }

    await tx
      .update(receptionDrafts)
      .set({
        status: "COMMITTED",
        committedInvoiceId: result.regularSale?.invoiceId ?? result.printSale?.invoiceId ?? null,
        committedPrintInvoiceId: result.printSale?.invoiceId ?? null,
        committedAt: new Date(),
        updatedBy: actor.userId,
      })
      .where(eq(receptionDrafts.id, input.draftId));

    return {
      ...(result.checkoutPaymentSummary?{checkoutPaymentSummary:result.checkoutPaymentSummary,checkoutReceipts:result.checkoutReceipts,chargeAllocations:result.chargeAllocations}:{}),
      ...(result.paymentSummary ? { paymentSummary: result.paymentSummary, paymentAllocations: result.paymentAllocations } : {}),
      draftId: Number(draft.id),
      draftNumber: draft.draftNumber,
      idempotentReplay: false,
      regularSale: result.regularSale
        ? {
            invoiceId: result.regularSale.invoiceId,
            invoiceNumber: result.regularSale.invoiceNumber,
            shiftId: result.regularSale.shiftId ?? null,
          }
        : null,
      printSale: result.printSale
        ? {
            invoiceId: result.printSale.invoiceId,
            invoiceNumber: result.printSale.invoiceNumber,
            shiftId: result.printSale.shiftId ?? null,
          }
        : null,
      workOrders: result.workOrders.map((w) => ({ workOrderId: w.workOrderId, orderNumber: w.orderNumber, deposit: w.deposit })),
      appliedPayments,
      heldApplied: toDbMoney(heldNet),
      dispatch: result.dispatch
        ? {
            consignmentNumber: result.dispatch.consignmentNumber,
            codAmount: result.dispatch.codAmount,
            deliveryFee: result.dispatch.deliveryFee,
          }
        : null,
    } satisfies CommitDraftResult;
  });
}
