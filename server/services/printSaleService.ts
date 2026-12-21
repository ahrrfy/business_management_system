/**
 * printSaleService — بيع خدمات قسم الطباعة والاستنساخ (نقطة بيع الخدمات).
 *
 * يدعم بند الطباعة بصورتين تحت بطاقة واحدة:
 * - بند بلا مخزون: تُخصم مواد وصفته عند البيع وتُحتسب كلفتها كـCOGS.
 * - ناتج مخزني: يُخصم رصيد الناتج وتُحتسب كلفة المتوسط المرجّح؛ وصفته تعمل عند الإنتاج فقط.
 *
 * يحافظ حرفياً على كل ثوابت المحرّك المالي المُدقّق (saleService): ذرّية withTx، قيد SALE
 * (revenue صافٍ، cost = كلفة المواد)، تقريب نقدي IQD + قيد ADJUST، PAYMENT_IN + إيصال + ذمم AR،
 * idempotency عبر invoices.sourceId، قفل الوردية/العميل، وفحص حدّ الائتمان.
 *
 * سلامة المخزون: النواتج المخزنية ومواد البنود بلا مخزون تُباع بحركات OUT صارمة؛ نقص أي مادة
 * يرفض المعاملة كاملةً بدلاً من إنشاء رصيد سالب.
 */
import { TRPCError } from "@trpc/server";
import { syncInvoiceSadaqahInTx } from "./zakatSadaqah/invoiceHook";
import type {
  CheckoutChargesInput,
  CheckoutChargesResult,
} from "../../shared/checkoutCharges";
import {
  composeCheckoutChargesInTx,
  hasCheckoutCharges,
  type ExtraChargeExposure,
} from "./checkoutCharges";
import Decimal from "decimal.js";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  customers,
  invoiceItemServiceMaterials,
  invoiceItems,
  invoices,
  productVariants,
  products,
  receipts,
  shifts,
} from "../../drizzle/schema";
import {
  MANUAL_DISCOUNT_APPROVAL_THRESHOLD,
  computeInvoiceCost,
  computeInvoiceTotals,
  computeLineTotal,
  invoiceDiscountExceedsThreshold,
  isInvoiceBelowCost,
  lineDiscountExceedsThreshold,
} from "./billing";
import { applyMovement, convertToBaseQuantity } from "./inventoryService";
import { assertOfflineReplayNotDiscardedTx } from "./offline/replayStatus";
import { addQuantities } from "@shared/quantity";
import { lockInventoryVariants } from "./inventory/stockLock";
import { assertStockedOwnedMaterials } from "./inventory/materialEligibility";
import { adjustCustomerBalance, adjustSupplierBalance, computeInvoiceStatus, postEntry } from "./ledgerService";
import { autoSettleCustomerAccountTx } from "./reconciliation/autoSettlementService";
import { createPostingIntent, creditLine, debitLine, signedPostingLines } from "./accounting/postingEngine";
import { money, round2, roundCashIQD, toDbMoney } from "./money";
import { resolveInvoiceNumberTx } from "./sale/invoiceNumbering";
import { resolveContractPrices } from "./contractPriceService";
import { getUnitPrice, resolveTier, tryGetUnitPrice, type PriceTier } from "./pricing";
import { withTx, type Actor } from "./tx";
import { consumeApproval, validateApproval } from "./creditApprovalService";
import { assertCreditLimit } from "../lib/credit";
import { extractInsertId } from "../lib/insertId";
import { userNameSnapshot } from "./userSnapshot";
import { mixedAwarePaymentMethod } from "./sale/payment";
import { paymentAssetRole } from "./sale/paymentPosting";
import type { Tx } from "../db";
import { titleForChannel } from "@shared/productChannelTitles";
import { lockMaterializedCashReceiptSourceForWrite } from "./cash/cashAvailability";
import {
  assertExternalPaymentReplay,
  bindExternalPaymentAttempt,
  lockConfirmedExternalPaymentAttempt,
  type LockedExternalPaymentAttempt,
} from "./posExternalPayment";
import { assertPosPaymentMethodEnabled } from "./posPaymentPolicy";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "./idempotency";
import { appErrorMessage } from "@shared/errors";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import {
  isCreditSaleWithinCap,
  isDiscountAmountWithinCap,
  isDiscountPercentWithinCap,
} from "@shared/atomicPermissions";
import type { RecipeLineSelection } from "@shared/recipeVariantSelection";
import {
  assertNoUnexpectedRecipeSelections,
  discoverServiceRecipeDefinitions,
  exactRecipeMaterialQuantity,
  resolveRecipeLineSelections,
  SERVICE_RECIPE_CONSUMPTION_NOTE,
  serviceRecipeDefinitionsFingerprint,
  type ResolvedServiceRecipeLine,
} from "./serviceRecipeConsumption";

/** علامة عرض ومسار بيع لبنود الطباعة، سواء كانت بلا مخزون أم نواتج مخزنية. */
export const PRINT_SERVICE_TYPE = "PRINT_SERVICE";

/** رمز خادمي لا يمكن صياغته من حمولة tRPC؛ يفتح السالب لوقائع الطباعة الملتقطة أوفلاين فقط. */
export const OFFLINE_PRINT_REPLAY_CAPABILITY = Symbol("OFFLINE_PRINT_REPLAY_CAPABILITY");

function printServiceCatalogError(why: string): string {
  return appErrorMessage({
    what: "تعذّر حفظ بيع خدمات الطباعة",
    why,
    doThis: "حدّث الخدمات والوصفات ثم أعد إنشاء الفاتورة",
  });
}

type PaymentMethod =
  | "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET" | "TELECOM";

export interface PrintSalePaymentLegInput {
  amount: string;
  method: PaymentMethod;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
}

export interface PrintSaleLineInput {
  variantId: number;
  productUnitId: number;
  quantity: string;
  /** السعر اليدوي (سعر الخدمة قابل للتعديل من الكاشير). إن غاب يُؤخذ سعر الفئة. */
  unitPriceOverride?: string | null;
  discountPercent?: string | null;
  discountAmount?: string | null;
  recipeSelections?: RecipeLineSelection[] | null;
}

export interface CreatePrintSaleInput extends CheckoutChargesInput {
  branchId: number;
  /** رقم التتبع الموحّد للمعاملة (R1). */
  trackingNumber?: string | null;
  /** لاحقة الفهرس عند تعدد فواتير المعاملة الواحدة (e.g. 1, 2) */
  siblingIndex?: number | null;
  shiftId?: number | null;
  customerId?: number | null;
  /** ٥/٨ — زبونٌ عابر: اسمٌ/هاتفٌ مرجعيّان على الفاتورة بلا سجلّ عميل ولا ذمّة. */
  contactName?: string | null;
  contactPhone?: string | null;
  /** قناة وصول العميل (مباشر/واتساب/تليغرام/هاتف). */
  channel?: "WALK_IN" | "WHATSAPP" | "TELEGRAM" | "PHONE" | null;
  /** حجز الفاتورة وتجهيزها (استلام لاحقاً أو توصيل) — يقبل متبقياً لزبون عابر بهاتف/اسم. */
  isReservation?: boolean;
  priceTier?: PriceTier | null;
  lines: PrintSaleLineInput[];
  invoiceDiscount?: string | null;
  payment?: PrintSalePaymentLegInput | null;
  payments?: PrintSalePaymentLegInput[] | null;
  /** داخلي: printPosRouter وحده يفعّله؛ مسارات الاستقبال/الأوفلاين القديمة لا تتظاهر بتأكيد خارجي. */
  requireExternalPaymentAttempt?: boolean;
  /** كود محطة الطباعة للتطابق مع محاولة الدفع، حين يكون متاحاً. */
  deviceId?: string | null;
  /** ش٤ (§٧.٢) — مالٌ قُبض سلفاً (عرابين مسوّدة): يدخل paidAmount بلا إيصالٍ ثانٍ (I5) —
   *  مرآة CreateSaleInput.preCollected حرفياً. */
  preCollected?: { amount: string; receiptIds: number[] } | null;
  clientRequestId?: string | null;
  notes?: string | null;
  /** موافقة مدير على تجاوز حدّ الائتمان (يضبطها الراوتر بعد التحقّق).
   *  B5: إن كانت true يجب توفير creditApprovalId أو managerOverrideByUserId. */
  creditApproved?: boolean;
  /** تفويض داخلي من checkoutReception فقط؛ ليس حقلاً في printPosRouter. */
  receptionDeferredAuthorized?: boolean;
  /** B5: معرّف صفّ creditApprovals (سقف صريح + تاريخ انتهاء + single-use). */
  creditApprovalId?: number;
  /** B5: userId لمدير وُثِّقَت هويته خادمياً ⇒ تُنشأ Approval ذرّياً داخل withTx. */
  managerOverrideByUserId?: number;
  /** Verified manager/approver userId whose operational caps govern discount/price overrides. */
  priceApprovedBy?: number | null;
  dueDate?: string | null;
  /** تقريب نقدي عراقي للبيع النقدي الكامل (يضبطه POS). */
  cashRoundIQD?: boolean;
  /** ش٦ — تقريب السلّة المختلطة (يضبطه checkoutReception حصراً): هذه الفاتورة تحمل فرق تقريب
   *  السلّة كلّها حين لا بيعَ مباشرَ يحمله. مراجعة PR #495: القيمة = **مجموع بقيّة السلّة كما
   *  حسبه الخادم**، والفرق يُشتقّ هنا (لا مبلغَ من العميل). نفس عقيدة sale/create حرفياً. */
  cashRoundingBasketOthers?: string | null;
  /** ش٧ — متبقّي فاتورة التوصيل عهدةٌ على مندوبٍ تُرفع في نفس المعاملة (مرآة sale/create). */
  codDispatchPending?: boolean;
  /**
   * م١ (PR-1) — مرآة `CreateSaleInput.paymentMode`: `'COD'` يُتجاوز به سقفُ الائتمان في
   * `assertCreditLimit` (المال يأتي مع المندوب)، ويُختَم على الفاتورة. يمرّره `checkoutReception`
   * حين يحمل الطلبُ توصيلاً؛ غيابُه = `PREPAID` (السلوك القائم).
   */
  paymentMode?: "PREPAID" | "COD" | "CREDIT" | null;
  /** SALES-01/02 (قناة الطباعة): موافقة على بيع خدمة بأقل من تكلفة موادها (سعر/خصم تحت COGS).
   *  يضبطها الراوتر: مدير/أدمن ذاتياً، والكاشير بموافقة مدير مُتحقَّقة. */
  priceOverrideApproved?: boolean;
  /** أوفلاين (تعميم على كاشير الطباعة — داخليّ، لا يعرضه printPosRouter): بيانات التقاط بيعٍ
   *  جرى دون اتصال، يضبطها `offline.replayPrintSale` حصراً. تُوسَم بها الفاتورة (المنشأ +
   *  الرقم المؤقّت المطبوع + لحظة البيع الحقيقية) — قيود الدفتر تبقى بوقت الخادم (سلامة
   *  assertPeriodOpen)، تماماً كمسار البيع في sale/create. */
  offlineCapture?: { capturedAt: Date; offlineReceiptNumber: string; deviceId?: string | null;
  } | null;
  /** داخلي: تعرض الأجور غير المدفوعة عند الدفع الموحد. */
  extraChargeExposure?: ExtraChargeExposure | null;
  /** داخلي حصراً (يضبطه الراوتر): يفرض قيود سياق COD القادمة من العميل دون التأثير على نداءات الخدمة الداخلية. */
  enforceRouterCodContext?: boolean;
  /** يؤجّل التسوية التلقائية لحساب العميل عندما تتولى عملية أم موحّدة التسوية بعد اكتمال الفواتير. */
  deferCustomerSettlement?: boolean;
  /** داخلي حصراً (يضبطه مسار استرداد الأوفلاين للمدير/الأدمن): يسمح بالترحيل على وردية المحطة المفتوحة دون كسر حارس SHIFT-OWN الحيّ. */
  offlineRecoveryAuthorized?: boolean;
}

export interface CreatePrintSaleResult {
  checkoutReceipts?: CheckoutChargesResult["checkoutReceipts"];
  checkoutPaymentSummary?: CheckoutChargesResult["checkoutPaymentSummary"];
  chargeAllocations?: CheckoutChargesResult["chargeAllocations"];
  invoiceId: number;
  invoiceNumber: string;
  /** G3 (١١/٨): shiftId المُثبَّت على الفاتورة الفعليّة (سواء أُنشئت الآن أو idempotent replay).
   *  للإيصال المطبوع كي يحمل رقم الوردية الحقيقيّة، لا الحيّة عند الفاعل بعد إغلاق الأصليّة. */
  shiftId?: number | null;
  total: string;
  status: "PENDING" | "PARTIALLY_PAID" | "PAID";
  idempotentReplay?: boolean;
  /** SALES-01/02: صحيح إن باعت الفاتورة تحت التكلفة (طُبِّق بموافقة) — للتدقيق. */
  priceOverride?: boolean;
}

/** كمية مادة مستهلكة مُجمَّعة عبر كل أسطر الفاتورة (للخصم بحركة OUT واحدة لكل مادة). */
interface MaterialConsumption {
  variantId: number;
  baseQuantity: number; // عدد صحيح (وحدات أساس)
  unitCost: Decimal; // كلفة الوحدة الأساس (snapshot)
}

interface ServiceMaterialSnapshot {
  materialVariantId: number;
  baseQuantity: number;
  unitCost: string;
  lineCost: string;
}

export async function createPrintSaleInTx(
  tx: Tx,
  input: CreatePrintSaleInput,
  actor: Actor,
  capability?: typeof OFFLINE_PRINT_REPLAY_CAPABILITY,
): Promise<CreatePrintSaleResult> {
  if (hasCheckoutCharges(input)) {
    const {
      serviceCharges: _services,
      approvedChargeAllocations: _approved,
      chargePayments: _chargePayments,
      ...core
    } = input;
    const composed = await composeCheckoutChargesInTx(
      tx,
      input,
      actor,
      "PRINT_POS",
      async (resolved) => {
        const positiveLegs = resolved.payments?.filter((l) => money(l.amount).gt(0));
        const positiveSingle =
          resolved.payment && money(resolved.payment.amount).gt(0)
            ? resolved.payment
            : undefined;
        const result = await createPrintSaleInTx(
          tx,
          {
            ...core,
            payment: positiveLegs?.length ? undefined : positiveSingle,
            payments: positiveLegs?.length ? positiveLegs : undefined,
            extraChargeExposure: resolved.extraChargeExposure ?? null,
            requireExternalPaymentAttempt: false,
          } as CreatePrintSaleInput,
          actor,
          capability,
        );
        const preIds = new Set(input.preCollected?.receiptIds ?? []);
        const receiptIds = (
          await tx
            .select({ id: receipts.id })
            .from(receipts)
            .where(
              and(
                eq(receipts.invoiceId, result.invoiceId),
                eq(receipts.direction, "IN"),
              ),
            )
            .orderBy(receipts.id)
        )
          .map((r) => r.id)
          .filter((id) => !preIds.has(id));
        return { result, receiptIds };
      },
    );
    return {
      ...composed.result,
      checkoutReceipts: composed.checkoutReceipts,
      chargeAllocations: composed.chargeAllocations,
      checkoutPaymentSummary: composed.checkoutPaymentSummary,
    };
  }
  // Codex #1006 P1 — `paymentMode` مُشتقٌّ من وجود التوصيل (COD) لا معلومةٌ مستقلّة؛ إدراجُه في بصمة
    // idempotency يكسر تكرارَ بيع طباعةٍ التزم قبل نشر م١ (بصمتُه بلا paymentMode) بـCONFLICT بدل replay.
    // نستبعده من البصمة وحدها — نظير `createSaleInTx`.
    const {
      paymentMode: _fingerprintExcludedPaymentMode,
      priceApprovedBy: _fingerprintExcludedPriceApprovedBy,
      extraChargeExposure: _fingerprintExcludedExtraChargeExposure,
      enforceRouterCodContext: _fingerprintExcludedEnforceRouterCodContext,
      ...fingerprintInput
    } = input;
    const requestFingerprint = input.clientRequestId ? idempotencyHash(fingerprintInput) : null;
    const hasExplicitLegs = Array.isArray(input.payments) && input.payments.length > 0;
    const rawPaymentLegs = hasExplicitLegs
      ? input.payments!
      : input.payment
        ? [input.payment]
        : [];
    // حارس النواة لا وسم الراوتر: الاستقبال وتثبيت المسوّدة يستدعيان
    // هذه الخدمة مباشرةً بلا requireExternalPaymentAttempt؛ لذلك يُرفض غير النقدي قبل
    // idempotency أو أي قراءة/كتابة مالية أو مخزنية.
    for (const leg of rawPaymentLegs) {
      assertPosPaymentMethodEnabled(leg.method);
      if (hasExplicitLegs && money(leg.amount).lte(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تثبيت الدفعات المقسّمة",
            why: "مبلغ كل دفعة مقسّمة يجب أن يكون أكبر من صفر",
            doThis: "أدخل مبلغاً موجباً لكل دفعة أو احذف الدفعة الفارغة",
          }),
        });
      }
      if (
        leg.method !== "CASH"
        && !(leg.reference ?? "").trim()
        && leg.externalPaymentAttemptId == null
      ) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "مرجع عملية البطاقة/التحويل مطلوب" });
      }
    }
    const effectiveInvoicePaymentMethod = rawPaymentLegs.reduce<string | null>(
      (acc, leg) => mixedAwarePaymentMethod(acc, leg.method),
      null,
    );
    if (
      input.enforceRouterCodContext === true &&
      input.paymentMode === "COD" &&
      input.isReservation !== true &&
      input.codDispatchPending !== true &&
      input.receptionDeferredAuthorized !== true
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر اعتماد الدفع عند الاستلام (COD)",
          why: "الدفع عند الاستلام في خدمات الطباعة يتطلب أن يكون الطلب حجزاً أو مسنداً للتوصيل",
          doThis: "فعّل الحجز (isReservation) أو اختر وسيلة الدفع النقدي/الآجل المعتمد",
        }),
      });
    }
    // ١. Idempotency: أعِد الفاتورة القائمة لنفس clientRequestId (نقرة مزدوجة/إعادة إرسال).
    if (input.clientRequestId) {
      await checkIdempotency(tx, "printSale.create", input.clientRequestId, requestFingerprint);
      const existing = await tx
        .select()
        .from(invoices)
        .where(eq(invoices.sourceId, input.clientRequestId))
        .limit(1);
      if (existing[0]) {
        const ex = existing[0];
        // SALES-03 (قناة الطباعة): عزل الفرع — مفتاح idempotency لفرع آخر لا يَكشف فاتورته.
        if (Number(ex.branchId) !== input.branchId) {
          throw new TRPCError({ code: "CONFLICT", message: "مفتاح idempotency مستعمَل لبيع فرع آخر" });
        }
        // SALES-04b (تدقيق ٢/٧): قناة الطباعة كانت تُرجِع الفاتورة القديمة بلا أي فحص محتوى ⇒ إعادة
        // استعمال المفتاح ببيع مختلف تُصادَر بصمت. الآن نتحقّق من (العميل + طريقة الدفع + محتوى الأسطر).
        const requestedCustomerId = input.customerId ?? null;
        const storedCustomerId = ex.customerId != null ? Number(ex.customerId) : null;
        if (storedCustomerId !== requestedCustomerId) {
          throw new TRPCError({ code: "CONFLICT", message: "تعارض idempotency: المفتاح مستعمَل لبيع عميل مختلف" });
        }
        const requestedMethod = effectiveInvoicePaymentMethod;
        if ((ex.paymentMethod ?? null) !== requestedMethod) {
          throw new TRPCError({ code: "CONFLICT", message: "تعارض idempotency: المفتاح مستعمَل لبيع بطريقة دفع مختلفة" });
        }
        if (input.requireExternalPaymentAttempt && rawPaymentLegs.length > 0) {
          if (hasExplicitLegs) {
            const nonCashLegs = rawPaymentLegs.filter((l) => l.method !== "CASH");
            const preIds = new Set(input.preCollected?.receiptIds ?? []);
            const replayReceipts = (
              await tx
                .select({ id: receipts.id })
                .from(receipts)
                .where(
                  and(
                    eq(receipts.invoiceId, Number(ex.id)),
                    eq(receipts.direction, "IN"),
                    sql`${receipts.paymentMethod} <> 'CASH'`,
                  ),
                )
                .orderBy(receipts.id)
            ).filter((r) => !preIds.has(Number(r.id)));
            for (let i = 0; i < nonCashLegs.length; i++) {
              const leg = nonCashLegs[i];
              const expectedReceiptId = replayReceipts[i] ? Number(replayReceipts[i].id) : -1;
              await assertExternalPaymentReplay(tx, Number(ex.id), {
                branchId: input.branchId,
                channel: "PRINT_POS",
                method: leg.method,
                amount: leg.amount,
                attemptId: leg.externalPaymentAttemptId,
                deviceId: input.deviceId,
              }, actor, expectedReceiptId);
            }
          } else if (input.payment) {
            await assertExternalPaymentReplay(tx, Number(ex.id), {
              branchId: input.branchId,
              channel: "PRINT_POS",
              method: input.payment.method,
              amount: input.payment.amount,
              attemptId: input.payment.externalPaymentAttemptId,
              deviceId: input.deviceId,
            }, actor);
          }
        }
        const existingItems = await tx
          .select({
            variantId: invoiceItems.variantId,
            productUnitId: invoiceItems.productUnitId,
            quantity: invoiceItems.quantity,
          })
          .from(invoiceItems)
          .where(eq(invoiceItems.invoiceId, ex.id));
        const lineKey = (variantId: number | null, unitId: number | null, quantity: string) =>
          `${Number(variantId)}:${unitId == null ? "" : Number(unitId)}:${money(quantity).toFixed(3)}`;
        const existingKeys = existingItems
          .map((i) => lineKey(Number(i.variantId), i.productUnitId == null ? null : Number(i.productUnitId), i.quantity))
          .sort();
        const requestedKeys = input.lines.map((l) => lineKey(l.variantId, l.productUnitId, l.quantity)).sort();
        if (existingKeys.length !== requestedKeys.length) {
          throw new TRPCError({ code: "CONFLICT", message: "تعارض idempotency: المفتاح مستعمَل لبيع بعدد أصناف مختلف" });
        }
        if (existingKeys.some((k, i) => k !== requestedKeys[i])) {
          throw new TRPCError({ code: "CONFLICT", message: "تعارض idempotency: المفتاح مستعمَل لبيع بأصناف أو كميات مختلفة" });
        }
        return {
          invoiceId: Number(ex.id),
          invoiceNumber: ex.invoiceNumber,
          // G3: shiftId من الفاتورة الأصليّة (لا الحيّة عند الفاعل) للـidempotent replay.
          shiftId: ex.shiftId ?? null,
          total: ex.total,
          status: ex.status as CreatePrintSaleResult["status"],
          idempotentReplay: true,
        };
      }
      await assertOfflineReplayNotDiscardedTx(tx, input.clientRequestId);
    }

    if (!input.lines.length) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا يمكن إنشاء فاتورة بلا خدمات" });
    }

    // PRINT-CASH-SHIFT (تدقيق ٢/٧): بيع طباعة نقديّ بلا shiftId كان يكتب نقداً «يتيماً» لا يدخل تسوية
    // أي وردية (بعكس createSale الذي يشترط وردية للنقد). نفرض نفس البوّابة.
    const isCashPayment = rawPaymentLegs.some((leg) => leg.method === "CASH" && money(leg.amount ?? "0").gt(0));
    if (isCashPayment && input.shiftId == null) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "يَلزم وردية مفتوحة للبيع النقدي" });
    }

    // ٢. الوردية مفتوحة وتخصّ الفرع (قفل صفّ الوردية يُسلسِل البيع مع إغلاق الوردية).
    if (input.shiftId) {
      const s = await tx.select().from(shifts).where(eq(shifts.id, input.shiftId)).for("update").limit(1);
      if (!s[0] || Number(s[0].branchId) !== input.branchId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "الوردية غير مفتوحة أو لا تخص هذا الفرع" });
      }
      if (s[0].status !== "OPEN") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "الوردية غير مفتوحة أو لا تخص هذا الفرع",
            why: `وردية المحطة #${input.shiftId} مغلقة حالياً ولا تقبل حركات بيع جديدة`,
            doThis: "افتح وردية خدمات طباعة جديدة أو اطلب من المدير ترحيل العملية المعلّقة إلى وردية مفتوحة",
          }),
        });
      }
      // SHIFT-OWN (حظر انتحال الورديات - Fail-Closed): فرض ملكية الوردية للجميع بلا استثناء عند وجود دفع نقدي
      // إلا في مسار استرداد الأوفلاين الموثق من مدير/أدمن على وردية المحطة المفتوحة (CR-03).
      const role = actor.role;
      const managerOfflineRecoveryBypass =
        input.offlineCapture != null &&
        input.offlineRecoveryAuthorized === true &&
        (role === "admin" || role === "manager");
      if (!managerOfflineRecoveryBypass && (isCashPayment || (role !== "admin" && role !== "manager")) && Number(s[0].userId) !== Number(actor.userId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا تَستطيع التسجيل على وردية مستخدم آخر" });
      }
    }
    if (isCashPayment) {
      await lockMaterializedCashReceiptSourceForWrite(tx, {
        branchId: input.branchId,
        shiftId: input.shiftId,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
      });
    }

    // ٣. فئة التسعير الفعّالة + قفل العميل (يُسلسِل البيوع الآجلة فلا يتجاوز اثنان حدّ الائتمان معاً).
    //    فحصُ الحدّ نفسه في `assertCreditLimit` أدناه (يقرأ الصفّ المقفول بنفس المعاملة).
    let customerTier: PriceTier | null = null;
    let lockedCustomer: typeof customers.$inferSelect | null = null;
    if (input.customerId) {
      // قفل الفواتير المفتوحة أولاً بترتيب معرفاتها (invoices -> customers) لمنع ABBA deadlock
      // مع مسارات سداد الفواتير و autoSettleCustomerAccountTx التي تقفل الفواتير قبل العميل.
      await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(
          and(
            eq(invoices.customerId, input.customerId),
            sql`${invoices.status} IN ('PENDING', 'PARTIALLY_PAID')`,
          ),
        )
        .orderBy(asc(invoices.id))
        .for("update");
      const c = await tx.select().from(customers).where(eq(customers.id, input.customerId)).for("update").limit(1);
      if (!c[0]) throw new TRPCError({ code: "NOT_FOUND", message: "العميل غير موجود" });
      lockedCustomer = c[0];
      customerTier = c[0].defaultPriceTier as PriceTier;
    }
    const tier = resolveTier({ override: input.priceTier ?? null, customerTier });

    // ٤. ثبّت تصنيف المنتج قبل المتغيّر: القراءة الأولى لا تتخذ قراراً، بل تكشف آباء الأسطر
    //    كي تُقفل صفوف products أولاً. بعدها فقط يُبنى نوع السطر من الصفوف المقفلة، ثم يُقفل
    //    اتحاد المتغيّرات والمواد ويُعاد فحص حالة المتغيّر. هذا يمنع تبديل النوع/التفعيل بين
    //    التصنيف والخصم، ويحافظ على ترتيب products → variants المتفق عليه بين الكتّاب.
    const lineVarIds = Array.from(new Set(input.lines.map((l) => l.variantId)));
    const preparedLineRows = await tx
      .select({
        id: productVariants.id,
        productId: productVariants.productId,
        productType: products.productType,
        isService: products.isService,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(inArray(productVariants.id, lineVarIds));
    const preparedProductIdByVariant = new Map(
      preparedLineRows.map((row) => [Number(row.id), Number(row.productId)]),
    );
    function throwMissingPrintService(variantId: number | string): never {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: printServiceCatalogError(`الخدمة ${variantId} غير موجودة`),
      });
    }
    if (preparedProductIdByVariant.size !== lineVarIds.length) {
      const missing = lineVarIds.find((variantId) => !preparedProductIdByVariant.has(variantId));
      throwMissingPrintService(missing ?? "");
    }

    const discoveredNonStockVariantIds = preparedLineRows
      .filter((row) => row.isService === true)
      .map((row) => Number(row.id));
    let serviceRecipes = await discoverServiceRecipeDefinitions(
      tx,
      discoveredNonStockVariantIds,
    );
    const materialVarIds = Array.from(
      new Set(
        Array.from(serviceRecipes.values()).flatMap((recipe) =>
          recipe.lines.map((line) => line.inputVariantId),
        ),
      ),
    ).sort((a, b) => a - b);
    const selectedMaterialVarIds = Array.from(
      new Set(
        input.lines
          .flatMap((l) => (l.recipeSelections ?? []).map((s) => Number(s.variantId)))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    ).sort((a, b) => a - b);
    const fullScopeVariantIds = Array.from(
      new Set([...lineVarIds, ...materialVarIds, ...selectedMaterialVarIds]),
    ).sort((a, b) => a - b);
    const scopeRefs = await tx
      .select({ id: productVariants.id, productId: productVariants.productId })
      .from(productVariants)
      .where(inArray(productVariants.id, fullScopeVariantIds))
      .orderBy(productVariants.id);
    if (scopeRefs.length !== fullScopeVariantIds.length) {
      const foundScopeIds = new Set(scopeRefs.map((row) => Number(row.id)));
      const missingSelected = selectedMaterialVarIds.find((id) => !foundScopeIds.has(id));
      if (missingSelected != null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "متغيّر المادة المختار غير موجود",
            why: `تعذّر العثور على المتغيّر #${missingSelected} في الكتالوج`,
            doThis: "حدّث شاشة الطباعة واختر متغيّراً نشطاً",
          }),
        });
      }
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تثبيت نطاق مواد خدمات الطباعة",
          why: "مادة وصفة تغيّرت أو حُذفت أثناء تجهيز البيع",
          doThis: "حدّث شاشة الطباعة وأعد المحاولة",
        }),
      });
    }

    const lineProductIds = Array.from(
      new Set(scopeRefs.map((row) => Number(row.productId))),
    )
      .sort((a, b) => a - b);
    const lockedProducts = await tx
      .select({
        id: products.id,
        isActive: products.isActive,
        productType: products.productType,
        showInPrintPos: products.showInPrintPos,
        isBundle: products.isBundle,
        stockUsage: products.stockUsage,
        productName: products.name,
        invoiceLabel: products.invoiceLabel,
        shortTitle: products.shortTitle,
        isService: products.isService,
        isConsignment: products.isConsignment,
        consignorId: products.consignorId,
      })
      .from(products)
      .where(inArray(products.id, lineProductIds))
      .orderBy(products.id)
      .for("update");
    const lockedProductById = new Map(lockedProducts.map((product) => [Number(product.id), product]));
    if (lockedProductById.size !== lineProductIds.length) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تثبيت منتجات خدمات الطباعة",
          why: "أحد المنتجات غير موجود أو حُذف أثناء تجهيز البيع",
          doThis: "حدّث شاشة الطباعة واختر الخدمة مجدداً",
        }),
      });
    }

    function handleDisabledPrintService(variantId: number): void {
      if (input.offlineCapture && input.offlineRecoveryAuthorized) {
        // B2 (PR #6): السماح بترحيل استرداد أوفلايني معتمد من المدير لخدمة طباعة عُطّلت بعد الالتقاط.
        return;
      }
      if (input.offlineCapture) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `خدمة الطباعة ${variantId} معطلة حالياً — حُفظت العملية في طابور الاسترداد`,
            why: "تم تعطيل هذه الخدمة بعد التقاط العملية دون اتصال، ولا ترحّل تلقائياً دون مراجعة إدارية",
            doThis: "راجع طابور الاسترداد الأوفلايني لترحيلها بموافقة المدير أو إعادة تفعيل الخدمة",
          }),
        });
      }
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: printServiceCatalogError(`الخدمة ${variantId} معطّلة`),
      });
    }
    const throwDisabledPrintService = handleDisabledPrintService;
    function throwNonPrintService(): never {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: printServiceCatalogError("هذه الشاشة تبيع خدمات الطباعة فقط"),
      });
    }
    // فحص المنتج المقفول قبل تحميل وصفته يحافظ على رسالة القناة الصحيحة للصنف غير الصالح.
    for (const l of input.lines) {
      const product = lockedProductById.get(preparedProductIdByVariant.get(l.variantId)!);
      if (!product) throwMissingPrintService(l.variantId);
      if (product.isActive !== true) {
        throwDisabledPrintService(l.variantId);
      }
      if (product.isBundle || (product.productType !== PRINT_SERVICE_TYPE && product.showInPrintPos !== true)) {
        throwNonPrintService();
      }
      if (
        !(input.offlineCapture && input.offlineRecoveryAuthorized) &&
        !product.isService &&
        product.stockUsage != null &&
        product.stockUsage !== "SALE_ONLY" &&
        product.stockUsage !== "SALE_AND_MATERIAL"
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر بيع «${product.productName}» في شاشة الطباعة`,
            why: "تصنيف استخدام الصنف المخزني (مادة خام أو مستلزم تشغيل) لا يسمح ببيعه",
            doThis: "استخدم خدمة طباعة فورية أو صنفاً قابلاً للبيع",
          }),
        });
      }
      const wasService = discoveredNonStockVariantIds.includes(l.variantId);
      if ((product.isService === true) !== wasService) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: `تغيّر تصنيف خدمة الطباعة #${l.variantId} أثناء تجهيز البيع`,
            why: "تحول الصنف بين مخزني وخدمي بعد اكتشاف نطاق المواد",
            doThis: "حدّث شاشة الطباعة وأعد العملية",
          }),
        });
      }
    }

    // ٥. الوصفة عند البيع تخص البنود بلا مخزون فقط. وصفة الناتج المخزني ينفذها أمر الإنتاج.
    const nonStockVariantIds = discoveredNonStockVariantIds;
    await lockInventoryVariants(tx, fullScopeVariantIds);
    const currentServiceRecipes = await discoverServiceRecipeDefinitions(
      tx,
      nonStockVariantIds,
    );
    if (
      serviceRecipeDefinitionsFingerprint(serviceRecipes) !==
      serviceRecipeDefinitionsFingerprint(currentServiceRecipes)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: printServiceCatalogError("تغيّرت وصفة مواد خدمة الطباعة أثناء حفظ الفاتورة"),
      });
    }
    serviceRecipes = currentServiceRecipes;
    const resolvedLinesByInputIdx = new Map<number, ResolvedServiceRecipeLine[]>();
    const resolvedMaterialVarIdSet = new Set<number>(materialVarIds);
    for (let idx = 0; idx < input.lines.length; idx++) {
      const l = input.lines[idx]!;
      const product = lockedProductById.get(preparedProductIdByVariant.get(l.variantId)!);
      if (product?.isService !== true) {
        assertNoUnexpectedRecipeSelections(l.recipeSelections, `خدمة الطباعة #${l.variantId}`);
        continue;
      }
      const recipe = serviceRecipes.get(l.variantId);
      if (!recipe) {
        assertNoUnexpectedRecipeSelections(l.recipeSelections, `خدمة الطباعة #${l.variantId}`);
        continue;
      }
      const resolved = await resolveRecipeLineSelections(tx, recipe.lines, l.recipeSelections);
      resolvedLinesByInputIdx.set(idx, resolved);
      for (const rl of resolved) resolvedMaterialVarIdSet.add(rl.variantId);
    }
    const allResolvedMaterialVarIds = Array.from(resolvedMaterialVarIdSet).sort((a, b) => a - b);
    await assertStockedOwnedMaterials(
      tx,
      allResolvedMaterialVarIds,
      "مكوّن وصفة خدمة الطباعة",
      input.offlineCapture && input.offlineRecoveryAuthorized
        ? { allowInactiveVariantIds: allResolvedMaterialVarIds }
        : undefined,
    );
    const lockedLineRows = await tx
      .select({
        id: productVariants.id,
        productId: productVariants.productId,
        isActive: productVariants.isActive,
        costPrice: productVariants.costPrice,
      })
      .from(productVariants)
      .where(inArray(productVariants.id, lineVarIds))
      .orderBy(productVariants.id)
      .for("update");
    if (lockedLineRows.length !== lineVarIds.length) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تثبيت متغيّرات خدمات الطباعة",
          why: "أحد المتغيّرات لم يعد موجوداً أثناء تجهيز البيع",
          doThis: "حدّث شاشة الطباعة وراجع الخدمات ثم أعد المحاولة",
        }),
      });
    }
    const varRows = lockedLineRows.map((row) => {
      const id = Number(row.id);
      const productId = Number(row.productId);
      if (preparedProductIdByVariant.get(id) !== productId) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر تثبيت خدمة الطباعة",
            why: "تغيّر ارتباط المتغيّر بمنتجه أثناء تجهيز البيع",
            doThis: "حدّث شاشة الطباعة واختر الخدمة مجدداً ثم أعد المحاولة",
          }),
        });
      }
      const product = lockedProductById.get(productId);
      if (!product) {
        throwMissingPrintService(id);
      }
      return {
        id,
        isActive: row.isActive,
        productIsActive: product.isActive,
        isBundle: product.isBundle,
        showInPrintPos: product.showInPrintPos,
        productType: product.productType,
        productName: product.productName,
        invoiceLabel: product.invoiceLabel,
        shortTitle: product.shortTitle,
        isService: product.isService,
        isConsignment: Boolean(product.isConsignment),
        consignorId: product.consignorId != null ? Number(product.consignorId) : null,
        costPrice: String(row.costPrice ?? "0"),
      };
    });
    const varMap = new Map(varRows.map((variant) => [variant.id, variant]));
    for (const l of input.lines) {
      const variant = varMap.get(l.variantId);
      if (!variant) throwMissingPrintService(l.variantId);
      // NULL في قواعد قديمة لا يُعد تفعيلًا: لا فشلَ مفتوحاً بعد انتظار الأقفال.
      if (variant.isActive !== true || variant.productIsActive !== true) {
        throwDisabledPrintService(l.variantId);
      }
      if (variant.isBundle || (variant.productType !== PRINT_SERVICE_TYPE && variant.showInPrintPos !== true)) {
        throwNonPrintService();
      }
    }
    const matCostRows = allResolvedMaterialVarIds.length
      ? await tx.select({ id: productVariants.id, costPrice: productVariants.costPrice }).from(productVariants).where(inArray(productVariants.id, allResolvedMaterialVarIds))
      : [];
    const matCostMap = new Map(matCostRows.map((m) => [Number(m.id), money(m.costPrice)]));

    // ٦. سعّر/حوّل كل سطر + احسب كلفة مواده (COGS) واجمع استهلاك المواد.
    const computed: Array<{
      variantId: number;
      productUnitId: number;
      baseQuantity: number;
      unitPrice: string;
      quantity: string;
      total: string;
      unitCost: string; // لقطة كلفة الوحدة الأساس وقت البيع
      lineCost: string; // الكلفة الدقيقة الكاملة؛ لا يُعاد اشتقاقها من unitCost المدوّر
      isService: boolean;
      isConsignment: boolean;
      consignorId: number | null;
      serviceMaterials: ServiceMaterialSnapshot[];
      recipeSelections: Array<{ recipeLineId: number; variantId: number }> | null;
      invoiceName: string;
    }> = [];
    const materialAgg = new Map<number, { baseQuantity: number; unitCost: Decimal }>();
    const stockedAgg = new Map<number, number>();
    // H6 (انجراف القناتين): كانت قناة الطباعة تحرس **تحت التكلفة** وحدها، بينما مسار البيع يحرس
    // الانحراف عن السعر المرجعيّ أيضاً ⇒ سياستان مختلفتان لنفس القرار الماليّ على شاشتين. توحيدُهما
    // هنا يُغلق الباب الخلفيّ: تنازلٌ سعريّ كبيرٌ فوق التكلفة كان يمرّ بلا اعتمادٍ ولا وسمٍ تدقيقيّ.
    const contractPrices = input.customerId
      ? await resolveContractPrices(
          tx,
          input.customerId,
          input.lines.map((l) => l.productUnitId),
        )
      : new Map<number, string>();

    let manualDiscountGateTriggered = false;
    let maxManualLineDiscountPct = 0;
    let sumManualLineDiscountsD = money(0);
    let referenceGross = money(0);

    for (let idx = 0; idx < input.lines.length; idx++) {
      const l = input.lines[idx]!;
      const { baseQuantity } = await convertToBaseQuantity(
        tx,
        l.productUnitId,
        l.quantity,
        l.variantId,
        {
          allowInactive: Boolean(input.offlineCapture && input.offlineRecoveryAuthorized),
          inactiveErrorCode: input.offlineCapture ? "PRECONDITION_FAILED" : "BAD_REQUEST",
        },
      );
      const contractPriceStr = contractPrices.get(l.productUnitId);
      const contractRef = contractPriceStr != null ? money(contractPriceStr) : null;
      const listRef = contractRef ?? (await tryGetUnitPrice(tx, l.productUnitId, tier));
      const unitPrice =
        l.unitPriceOverride != null && l.unitPriceOverride !== ""
          ? money(l.unitPriceOverride)
          : (contractRef ?? listRef ?? (await getUnitPrice(tx, l.productUnitId, tier)));
      const lineRes = computeLineTotal({
        unitPrice,
        quantity: money(l.quantity),
        discountPercent: l.discountPercent ?? null,
        discountAmount: l.discountAmount ?? null,
      });
      const lineRefGross = round2((listRef ?? unitPrice).times(money(l.quantity)));
      referenceGross = referenceGross.plus(lineRefGross);
      const lineTotalD = round2(money(lineRes.total));
      if (listRef != null && lineRefGross.gt(0) && lineTotalD.lt(lineRefGross)) {
        const lineManualDisc = round2(lineRefGross.minus(lineTotalD));
        sumManualLineDiscountsD = sumManualLineDiscountsD.plus(lineManualDisc);
        const linePct = lineManualDisc
          .div(lineRefGross)
          .times(100)
          .toDecimalPlaces(4)
          .toNumber();
        if (linePct > maxManualLineDiscountPct) {
          maxManualLineDiscountPct = linePct;
        }
      }
      const variant = varMap.get(l.variantId)!;
      const isStocked = variant.isService !== true;
      if (lineDiscountExceedsThreshold(listRef ?? money(0), money(l.quantity), lineRes.total)) {
        manualDiscountGateTriggered = true;
      }

      let unitCost = round2(money(variant.costPrice));
      let lineCost = round2(unitCost.times(baseQuantity));
      let serviceMaterials: ServiceMaterialSnapshot[] = [];
      if (isStocked) {
        stockedAgg.set(l.variantId, (stockedAgg.get(l.variantId) ?? 0) + baseQuantity);
      } else {
        // للبند بلا مخزون: وسّع وصفته مرةً واحدة واحفظ الكلفة والمواد كلقطة السطر الحاكمة.
        let exactLineCost = new Decimal(0);
        const materialByVariant = new Map<number, {
          baseQuantity: number;
          unitCost: string;
          lineCost: Decimal;
        }>();
        const resolvedLines = resolvedLinesByInputIdx.get(idx);
        if (resolvedLines) {
          for (const rl of resolvedLines) {
            const consumed = exactRecipeMaterialQuantity(
              rl.qtyPerOutputBase,
              baseQuantity,
              `مادة الوصفة #${rl.variantId}`,
            );
            const materialUnitCost = round2(matCostMap.get(rl.variantId) ?? new Decimal(0));
            const materialLineCost = round2(materialUnitCost.times(consumed));
            exactLineCost = exactLineCost.plus(materialLineCost);
            const current = materialByVariant.get(rl.variantId) ?? {
              baseQuantity: 0,
              unitCost: materialUnitCost.toFixed(2),
              lineCost: money(0),
            };
            current.baseQuantity = addQuantities(current.baseQuantity, consumed);
            current.lineCost = current.lineCost.plus(materialLineCost);
            materialByVariant.set(rl.variantId, current);
          }
        }
        lineCost = round2(exactLineCost);
        unitCost = baseQuantity > 0 ? round2(lineCost.div(baseQuantity)) : new Decimal(0);
        serviceMaterials = Array.from(materialByVariant.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([materialVariantId, snapshot]) => ({
            materialVariantId,
            baseQuantity: snapshot.baseQuantity,
            unitCost: snapshot.unitCost,
            lineCost: round2(snapshot.lineCost).toFixed(2),
          }));
        // الخصم الإجمالي مشتق من اللقطات نفسها التي ستُحفظ للعكس، لا من وصفة حيّة ثانية.
        for (const snapshot of serviceMaterials) {
          const agg = materialAgg.get(snapshot.materialVariantId) ?? {
            baseQuantity: 0,
            unitCost: money(snapshot.unitCost),
          };
          agg.baseQuantity = addQuantities(agg.baseQuantity, snapshot.baseQuantity);
          materialAgg.set(snapshot.materialVariantId, agg);
        }
      }
      computed.push({
        variantId: l.variantId,
        productUnitId: l.productUnitId,
        baseQuantity,
        unitPrice: lineRes.unitPrice,
        quantity: lineRes.quantity,
        total: lineRes.total,
        unitCost: unitCost.toFixed(2),
        lineCost: lineCost.toFixed(2),
        isService: !isStocked,
        isConsignment: isStocked && variant.isConsignment && variant.consignorId != null,
        consignorId: isStocked && variant.isConsignment && variant.consignorId != null ? variant.consignorId : null,
        serviceMaterials,
        recipeSelections: l.recipeSelections?.length
          ? l.recipeSelections.map((s) => ({
              recipeLineId: Number(s.recipeLineId),
              variantId: Number(s.variantId),
            }))
          : null,
        invoiceName: titleForChannel({ name: variant.productName, invoiceLabel: variant.invoiceLabel, shortTitle: variant.shortTitle }, "invoice"),
      });
    }

    // ٧. الإجماليات + COGS. lineCost هو المصدر الحاكم؛ unitCost مدوّر للعرض وقد لا يعيد إنتاجه.
    const totals = computeInvoiceTotals({
      lineTotals: computed.map((c) => c.total),
      invoiceDiscount: input.invoiceDiscount ?? null,
    });
    const invoiceNet = money(totals.subtotal).minus(money(totals.discountAmount));
    if (invoiceDiscountExceedsThreshold(referenceGross, invoiceNet)) {
      manualDiscountGateTriggered = true;
    }
    const costTotal = money(computeInvoiceCost(computed));

    // ٧.b SALES-01/02 (قناة الطباعة) — بوّابة البيع تحت تكلفة المواد. كاشير الطباعة يضبط سعر
    //     الخدمة يدوياً ⇒ نَمنع سعراً/خصماً يَنزل بالخدمة/الفاتورة تحت كلفة موادها بلا موافقة مدير.
    //     المنطق مشترك في billing.isInvoiceBelowCost (نفس سياسة saleService)؛ خدمات بلا وصفة (تكلفة=صفر)
    //     تَبقى مسموحة بأي سعر.
    const loadOptionalPrintAuthorityTx = async (uid: number) => {
      try {
        return await loadCurrentOperationalAuthorityTx(tx, uid);
      } catch (err) {
        if (
          err instanceof TRPCError &&
          err.message.includes("حساب منفذ العملية غير موجود في سجل المستخدمين")
        ) {
          return null;
        }
        throw err;
      }
    };
    const sellerAuthority = await loadOptionalPrintAuthorityTx(actor.userId);
    const verifiedOverrideManagerId =
      input.managerOverrideByUserId ?? input.priceApprovedBy ?? null;
    const signingManagerAuthority =
      verifiedOverrideManagerId != null &&
      Number(verifiedOverrideManagerId) !== Number(actor.userId)
        ? await loadOptionalPrintAuthorityTx(Number(verifiedOverrideManagerId))
        : verifiedOverrideManagerId != null
          ? sellerAuthority
          : null;
    const governingDiscountAuthority =
      signingManagerAuthority ??
      (input.priceOverrideApproved && sellerAuthority?.role === "cashier"
        ? null
        : sellerAuthority);
    const explicitDiscountCaps = governingDiscountAuthority?.explicitCaps;

    const totalManualDiscountD = Decimal.max(
      sumManualLineDiscountsD,
      money(totals.discountAmount),
      Decimal.max(money(0), round2(referenceGross.minus(round2(invoiceNet)))),
    );
    const overallManualDiscountPct =
      referenceGross.gt(0) && totalManualDiscountD.gt(0)
        ? totalManualDiscountD
            .div(referenceGross)
            .times(100)
            .toDecimalPlaces(4)
            .toNumber()
        : 0;
    const effectiveManualDiscountPct = Math.max(
      maxManualLineDiscountPct,
      overallManualDiscountPct,
    );
    const hasAnyManualDiscount =
      totalManualDiscountD.gt(0) || effectiveManualDiscountPct > 0;
    const discountPctWithinCap =
      !hasAnyManualDiscount ||
      !governingDiscountAuthority ||
      governingDiscountAuthority.isOwner ||
      explicitDiscountCaps?.maxDiscountPercent === undefined ||
      isDiscountPercentWithinCap(
        effectiveManualDiscountPct,
        explicitDiscountCaps,
      );
    const discountAmtWithinCap =
      !hasAnyManualDiscount ||
      !governingDiscountAuthority ||
      governingDiscountAuthority.isOwner ||
      explicitDiscountCaps?.maxDiscountAmountIqd === undefined ||
      isDiscountAmountWithinCap(
        toDbMoney(totalManualDiscountD),
        explicitDiscountCaps,
      );

    if (hasAnyManualDiscount && (!discountPctWithinCap || !discountAmtWithinCap)) {
      const whyMsg = !discountPctWithinCap
        ? `نسبة الخصم اليدوي (${effectiveManualDiscountPct.toFixed(2)}%) تتجاوز السقف المسموح (${explicitDiscountCaps?.maxDiscountPercent ?? 0}%)`
        : `مبلغ الخصم اليدوي (${totalManualDiscountD.toFixed(2)} د.ع) يتجاوز السقف المسموح (${explicitDiscountCaps?.maxDiscountAmountIqd ?? "0.00"} د.ع)`;
      throw new TRPCError({
        code: input.offlineCapture ? "PRECONDITION_FAILED" : "FORBIDDEN",
        message: appErrorMessage({
          what: "قيمة الخصم تتجاوز السقف التشغيلي — يتطلب موافقة مدير",
          why: whyMsg,
          doThis: signingManagerAuthority
            ? "استعن بحساب مالك او مدير اعلى سقفا لاعتماد هذا الخصم او خفض قيمة الخصم"
            : "اطلب موافقة مدير يملك سقف خصم كافيا او خفض الخصم ضمن السقف المسموح",
        }),
      });
    }

    const belowCost = isInvoiceBelowCost(computed, totals.subtotal, totals.discountAmount, costTotal);
    const manualGate = manualDiscountGateTriggered && !input.offlineCapture;
    if ((belowCost || manualGate) && !input.priceOverrideApproved) {
      throw new TRPCError({
        code: input.offlineCapture ? "PRECONDITION_FAILED" : "FORBIDDEN",
        message: belowCost
          ? "بيع خدمة بأقل من تكلفة موادها يتطلب موافقة مدير."
          : `خصمٌ يتجاوز ${Math.round(MANUAL_DISCOUNT_APPROVAL_THRESHOLD * 100)}٪ عن السعر المرجعيّ يتطلب موافقة مدير.`,
      });
    }

    // ٨. تقريب نقدي IQD للبيع النقدي الكامل فقط (عندما تكون جميع أرجل الدفع نقدية):
    const hasCashLeg = rawPaymentLegs.some((leg) => leg.method === "CASH");
    const allCashLegs = rawPaymentLegs.length > 0 && rawPaymentLegs.every((leg) => leg.method === "CASH");
    const roundCash = !!input.cashRoundIQD && allCashLegs;
    const grandTotalD = money(totals.total);
    // ش٦ — تقريب السلّة المختلطة: الفرق مُشتقٌّ خادمياً (نفس منطق sale/create حرفياً — PR #495).
    let overrideD: ReturnType<typeof money> | null = null;
    if (input.cashRoundingBasketOthers != null && allCashLegs) {
      const basketRawD = round2(grandTotalD.plus(money(input.cashRoundingBasketOthers)));
      const deltaD = roundCashIQD(basketRawD).minus(basketRawD);
      const cand = round2(grandTotalD.plus(deltaD));
      if (cand.gt(0)) overrideD = cand;
    }
    const effectiveTotalD = overrideD ?? (roundCash ? roundCashIQD(grandTotalD) : grandTotalD);
    const cashRoundingAdj = effectiveTotalD.minus(grandTotalD);
    const tendered = rawPaymentLegs.reduce(
      (sum, leg) => sum.plus(round2(money(leg.amount))),
      money(0),
    );
    const nonCashTenderedD = rawPaymentLegs.reduce(
      (sum, leg) =>
        leg.method === "CASH" ? sum : sum.plus(round2(money(leg.amount))),
      money(0),
    );
    // ش٤ (§٧.٢): المقبوض سلفاً يدخل الحساب قبل حرّاس الآجل/الائتمان (مرآة sale/create — حاصرة ١.١).
    const preCollectedD = round2(money(input.preCollected?.amount ?? "0"));
    if (preCollectedD.gt(effectiveTotalD)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `المقبوض سلفاً (${preCollectedD.toFixed(2)}) يتجاوز مستحق الفاتورة (${effectiveTotalD.toFixed(2)}) — خلل توزيع، راجع الطلب المحفوظ.`,
      });
    }
    // SALES-05 (تدقيق ٢/٧): كنفس إصلاح saleService — التقريب على الإجمالي دائماً، لكن paidNow=الإجمالي
    // المقرّب فقط عند دفعٍ كامل فعلاً؛ الدفعة الجزئية تُسجَّل بالمبلغ المُسلَّم والباقي ذمّة.
    if (
      (!hasCashLeg && preCollectedD.plus(tendered).gt(effectiveTotalD)) ||
      (hasCashLeg && preCollectedD.plus(nonCashTenderedD).gt(effectiveTotalD))
    ) {
      const offendingAmount = hasCashLeg
        ? preCollectedD.plus(nonCashTenderedD)
        : preCollectedD.plus(tendered);
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `المبلغ المدفوع (${offendingAmount.toFixed(2)}) يتجاوز مستحق الفاتورة (${effectiveTotalD.toFixed(2)}).`,
      });
    }
    // ما زاد نقداً هو باقي للعميل، وليس دفعة أو نقداً باقياً في الدرج.
    // paidNow = المسدَّد كلّه (سلفاً + الآن)؛ الإيصال الجديد للجزء الجديد وحده (I5).
    const totalTenderedD = preCollectedD.plus(tendered);
    const paidNow = totalTenderedD.gt(effectiveTotalD) ? effectiveTotalD : totalTenderedD;
    const newMoneyD = round2(paidNow.minus(preCollectedD));
    const unpaid = effectiveTotalD.minus(paidNow);
    const extraNewServiceUnpaid = round2(
      money(input.extraChargeExposure?.newServiceUnpaid ?? "0"),
    );
    const extraTotalUnpaid = round2(
      money(input.extraChargeExposure?.totalUnpaid ?? "0"),
    );
    const cumulativeCreditExposure = round2(unpaid.plus(extraNewServiceUnpaid));
    const lockedAttemptsByLegIdx = new Map<number, LockedExternalPaymentAttempt>();
    if (input.requireExternalPaymentAttempt && rawPaymentLegs.length > 0) {
      const seenAttemptIds = new Set<number>();
      for (const leg of rawPaymentLegs) {
        if (leg.method === "CASH") {
          if (leg.externalPaymentAttemptId != null) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "الدفع النقدي لا يحمل محاولة دفع خارجية" });
          }
        } else if (leg.externalPaymentAttemptId != null) {
          if (seenAttemptIds.has(leg.externalPaymentAttemptId)) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "تعذّر إتمام الدفع المقسّم",
                why: `إثبات الدفع الخارجي رقم ${leg.externalPaymentAttemptId} مكرّر في أكثر من دفعة داخل نفس الفاتورة`,
                doThis: "أكّد لكل دفعة غير نقدية إثبات عملية مستقلّاً من جهاز الدفع",
              }),
            });
          }
          seenAttemptIds.add(leg.externalPaymentAttemptId);
        }
      }
      const nonCashLegs = rawPaymentLegs
        .map((leg, idx) => ({ leg, idx }))
        .filter((x) => x.leg.method !== "CASH" && round2(money(x.leg.amount)).gt(0))
        .sort((a, b) => (a.leg.externalPaymentAttemptId ?? 0) - (b.leg.externalPaymentAttemptId ?? 0));
      for (const { leg, idx } of nonCashLegs) {
        const locked = await lockConfirmedExternalPaymentAttempt(tx, {
          branchId: input.branchId,
          channel: "PRINT_POS",
          method: leg.method,
          amount: toDbMoney(hasExplicitLegs ? round2(money(leg.amount)) : newMoneyD),
          attemptId: leg.externalPaymentAttemptId,
          deviceId: input.deviceId,
        }, actor);
        lockedAttemptsByLegIdx.set(idx, locked);
      }
    }
    // ش٧: متبقّي فاتورة التوصيل عهدةُ مندوبٍ تُرفع في نفس المعاملة (مرآة sale/create حرفياً).
    if (unpaid.gt(0) && !input.customerId && !input.codDispatchPending && !input.isReservation) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "البيع الآجل يتطلب عميلاً محدداً" });
    }
    if (input.isReservation && !input.customerId && !input.contactName?.trim() && !input.contactPhone?.trim()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر حفظ وحجز الفاتورة",
          why: "لم يتم تحديد هوية العميل أو بيانات الاتصال للطلب المحجوز",
          doThis: "أدخل اسم العميل أو رقم هاتفه لحفظ الحجز في قائمة الانتظار",
        }),
      });
    }
    // B5 (١٩/٦/٢٦): الموافقة لم تعد blanket — تحتاج (أ) creditApprovalId أو (ب) managerOverrideByUserId.
    let effectivePrintApprovalId = input.creditApprovalId;
    if (cumulativeCreditExposure.gt(0) && input.customerId) {
      if (input.receptionDeferredAuthorized === true) {
        // التفويض لا يأتي من printPosRouter؛ checkoutReception وحدها تضبطه بعد قفل هوية العميل.
      } else if (input.creditApproved) {
        if (!input.creditApprovalId && !input.managerOverrideByUserId) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "تجاوز السقف يحتاج موافقة مُسجَّلة (creditApprovalId) أو هوية مدير مُتحقَّق منها.",
          });
        }
        if (!effectivePrintApprovalId && input.managerOverrideByUserId) {
          const created = await (await import("./creditApprovalService")).createApproval(tx, {
            customerId: input.customerId,
            branchId: input.branchId,
            maxAmount: cumulativeCreditExposure.toFixed(2),
            approvedBy: input.managerOverrideByUserId,
            ttlMinutes: 5,
            notes: "manager-verified override via print-sale router (auto-generated)",
          });
          effectivePrintApprovalId = created.id;
        }
        const validatedApproval = await validateApproval(tx, effectivePrintApprovalId!, input.customerId, cumulativeCreditExposure, {
          branchId: input.branchId,
          consumerUserId: actor.userId,
        });
        if (
          input.paymentMode !== "COD" &&
          !input.codDispatchPending &&
          !input.isReservation
        ) {
          const creditApproverAuthority =
            signingManagerAuthority &&
            Number(validatedApproval.approvedBy) ===
              Number(verifiedOverrideManagerId)
              ? signingManagerAuthority
              : await loadOptionalPrintAuthorityTx(
                  Number(validatedApproval.approvedBy),
                );
          const explicitApproverCaps = creditApproverAuthority?.explicitCaps;
          if (
            creditApproverAuthority &&
            !creditApproverAuthority.isOwner &&
            explicitApproverCaps?.maxCreditSaleLimitIqd !== undefined &&
            !isCreditSaleWithinCap(
              toDbMoney(cumulativeCreditExposure),
              explicitApproverCaps,
            )
          ) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تجاوز سقف البيع الاجل للمدير المعتمد — تلزم موافقة مدير اعلى",
                why: `الذمة المتبقية (${cumulativeCreditExposure.toFixed(2)} د.ع) تتجاوز سقف البيع الاجل المسموح للمدير المعتمد (${explicitApproverCaps.maxCreditSaleLimitIqd ?? "0.00"} د.ع)`,
                doThis: "اطلب اعتماد مالك او مدير بسقف ائتماني اعلى او حصل المبلغ نقدا",
              }),
            });
          }
        }
      } else {
        const explicitSellerCaps = sellerAuthority?.explicitCaps;
        if (
          input.paymentMode !== "COD" &&
          !input.codDispatchPending &&
          !input.isReservation &&
          !input.receptionDeferredAuthorized &&
          sellerAuthority &&
          !sellerAuthority.isOwner &&
          explicitSellerCaps?.maxCreditSaleLimitIqd !== undefined &&
          !isCreditSaleWithinCap(toDbMoney(cumulativeCreditExposure), explicitSellerCaps)
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تجاوز سقف البيع الاجل — تلزم موافقة مدير",
              why: `الذمة المتبقية (${cumulativeCreditExposure.toFixed(2)} د.ع) تتجاوز سقف البيع الاجل المسموح لحسابك (${explicitSellerCaps.maxCreditSaleLimitIqd ?? "0.00"} د.ع)`,
              doThis: "اطلب من المدير اعتماد التجاوز بسقف صريح او حصل كامل المبلغ نقدا",
            }),
          });
        }
        // م١ (PR-1) — جذرُ «عميلٌ جديد يُرفض توصيلُه من الاستقبال ويُقبل من المتجر»: كان الفحص
        // هنا نسخةً محلّية **بلا فرع COD**، فحدّ «0» (افتراض كلّ عميلٍ جديد) يحجب طلبَ توصيلٍ لا
        // يترك ديناً أصلاً. الحارس الواحد `assertCreditLimit` (server/lib/credit.ts): null = بلا
        // حدّ، 0 = نقديّ فقط، موجب = فحص الإسقاط، وCOD يعبر — نفس سلوك الحالات الثلاث بلا نسخةٍ
        // ثانية تنجرف (يحرسه `saleDeliveryDispatch.test.ts`).
        // ⚠️ Codex #1006 P1 — عقدُ الرمز لقناة المطبعة: `PrintPOS.tsx` يفتح حوارَ اعتماد المدير فقط
        // على `PRECONDITION_FAILED` (أو رسالةٍ فيها «موافقة مدير»)، و`assertCreditLimit` يرمي
        // `FORBIDDEN` ⇒ يصير الرفضُ نهائياً بلا مسار اعتماد. نُبقي الحارسَ الواحد (وعبورَ COD)
        // ونترجم حجبَه إلى `PRECONDITION_FAILED` كي يُتاح إعادةُ المحاولة بموافقة مدير مُتحقَّقة.
        if (
          lockedCustomer &&
          (lockedCustomer.deletedAt != null || lockedCustomer.isActive === false)
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذر البيع الاجل او الحجز للعميل",
              why: "حساب العميل معطل او محذوف ولا يسمح بفتح ذمة او حجز غير مدفوع عليه",
              doThis: "فعل حساب العميل اولا من ملف العملاء او اتمم العملية نقدا لعميل فعال",
            }),
          });
        }
        const effectivePrintPaymentMode =
          input.enforceRouterCodContext !== true ||
          input.isReservation ||
          input.codDispatchPending ||
          input.receptionDeferredAuthorized
            ? (input.paymentMode ?? (input.isReservation ? "COD" : undefined))
            : input.paymentMode === "PREPAID"
              ? "PREPAID"
              : input.customerId != null
                ? "CREDIT"
                : undefined;
        try {
          await assertCreditLimit(tx, input.customerId, cumulativeCreditExposure, input.branchId, effectivePrintPaymentMode);
        } catch (creditErr) {
          if (creditErr instanceof TRPCError && creditErr.code === "FORBIDDEN") {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تجاوز حدّ الائتمان — تلزم موافقة مدير",
                why: creditErr.message,
                doThis: "اطلب من المدير اعتماد التجاوز بسقفٍ صريح، أو حصّل كامل المبلغ نقداً",
              }),
            });
          }
          throw creditErr;
        }
      }
    }

    // ٩. رأس الفاتورة بالرقم الموحّد للمعاملة.
    const invoiceNumber = await resolveInvoiceNumberTx(tx, {
      trackingNumber: input.trackingNumber,
      siblingIndex: input.siblingIndex,
    });
    let status = computeInvoiceStatus(toDbMoney(effectiveTotalD), toDbMoney(paidNow));
    const salespersonNameSnapshot = await userNameSnapshot(tx, actor.userId);
    const insRes = await tx.insert(invoices).values({
      invoiceNumber,
      sourceType: "POS",
      // TX-01: clientRequestId فارغ يُخزَّن null لا "" (تفادي اصطدام uq_invoice_source).
      sourceId: input.clientRequestId || null,
      branchId: input.branchId,
      shiftId: input.shiftId ?? null,
      customerId: input.customerId ?? null,
      priceTier: tier,
      dueDate: input.dueDate ? new Date(input.dueDate) : null,
      subtotal: totals.subtotal,
      taxAmount: totals.taxAmount,
      discountAmount: totals.discountAmount,
      total: toDbMoney(effectiveTotalD),
      costTotal: toDbMoney(costTotal),
      cashRoundingAdjustment: toDbMoney(cashRoundingAdj),
      status,
      paidAmount: toDbMoney(paidNow),
      paymentMethod: effectiveInvoicePaymentMethod,
      // م١ (PR-1): يُختَم COD حين يمرّره الاستقبال مع توصيل (مرآة sale/create) — كان يبقى PREPAID دائماً.
      // ⚠️ Codex #1006 P2 — فاتورةُ المطبعة في السلّة المختلطة تُدفَع كاملةً عمداً لتكون الفاتورةُ
      // العاديّة حاملةَ COD وحدها؛ فمتى لا متبقٍّ تحمله الإرساليّة فهي PREPAID لا COD (نشتقّه من المتبقّي).
      paymentMode:
        ((input.paymentMode ?? (input.isReservation ? "COD" : undefined)) === "COD" ||
          input.paymentMode === "CREDIT") &&
        unpaid.lte(0) &&
        !extraTotalUnpaid.gt(0)
          ? "PREPAID"
          : (input.paymentMode ?? (input.isReservation ? "COD" : "PREPAID")),
      paymentDate: paidNow.gt(0) ? new Date() : null,
      notes: [input.channel ? `[قناة: ${input.channel}]` : null, input.notes?.trim()].filter(Boolean).join(" - ") || null,
      // ٥/٨ — زبونٌ عابر: مرجعٌ نصّيّ على الفاتورة بلا إنشاء عميل (customerId يبقى NULL ⇒ لا AR).
      contactName: input.contactName?.trim() || null,
      contactPhone: input.contactPhone?.trim() || null,
      // أوفلاين: وسم المنشأ + الرقم المؤقّت المطبوع + لحظة الالتقاط الحقيقية (مرآة sale/create).
      originatedOffline: !!input.offlineCapture,
      offlineReceiptNumber: input.offlineCapture?.offlineReceiptNumber ?? null,
      capturedAt: input.offlineCapture?.capturedAt ?? null,
      posDeviceId: input.offlineCapture?.deviceId ?? null,
      salespersonNameSnapshot,
      createdBy: actor.userId,
    });
    const invoiceId = extractInsertId(insRes);

    // B5: استهلاك الموافقة (single-use، يربطها بالفاتورة الفعلية).
    if (effectivePrintApprovalId) {
      await consumeApproval(tx, effectivePrintApprovalId, invoiceId);
    }

    // ١٠. أصناف الفاتورة بلقطة كلفتها وقت البيع.
    for (const c of computed) {
      const itemInsRes = await tx.insert(invoiceItems).values({
        invoiceId,
        variantId: c.variantId,
        productUnitId: c.productUnitId,
        quantity: c.quantity,
        baseQuantity: c.baseQuantity,
        unitPrice: c.unitPrice,
        unitCost: c.unitCost,
        lineCost: c.lineCost,
        serviceMaterialsSnapshotted: c.isService,
        total: c.total,
        itemNameSnapshot: c.invoiceName,
        recipeSelections: c.recipeSelections,
      });
      const invoiceItemId = extractInsertId(itemInsRes);
      for (const material of c.serviceMaterials) {
        await tx.insert(invoiceItemServiceMaterials).values({
          invoiceItemId,
          materialVariantId: material.materialVariantId,
          baseQuantity: material.baseQuantity,
          unitCost: material.unitCost,
          lineCost: material.lineCost,
        });
      }
    }

    // النواتج المخزنية: خصم الناتج نفسه. لا تُنفّذ الوصفة هنا؛ الوصفة تخص أمر الإنتاج فقط.
    const allowOfflinePrintNegative =
      capability === OFFLINE_PRINT_REPLAY_CAPABILITY ||
      (input.offlineRecoveryAuthorized === true && input.offlineCapture != null);
    for (const [variantId, baseQuantity] of Array.from(stockedAgg.entries()).sort((a, b) => a[0] - b[0])) {
      if (baseQuantity <= 0) continue;
      await applyMovement(tx, {
        variantId,
        branchId: input.branchId,
        baseQuantity,
        movementType: "OUT",
        referenceType: "PRINT_SALE",
        referenceId: invoiceId,
        documentNumber: invoiceNumber,
        createdBy: actor.userId,
        allowNegative: allowOfflinePrintNegative,
      });
    }

    // ١١. خصم مواد البنود بلا مخزون — حركة OUT صارمة واحدة لكل مادة وبترتيب variantId حتمي.
    //     أي نقص يرمي فتُرجَع الفاتورة وبنودها وحركاتها كلها مع المعاملة.
    const materials: MaterialConsumption[] = Array.from(materialAgg.entries())
      .map(([variantId, m]) => ({ variantId, baseQuantity: m.baseQuantity, unitCost: m.unitCost }))
      .sort((a, b) => a.variantId - b.variantId);
    for (const m of materials) {
      if (m.baseQuantity <= 0) continue;
      await applyMovement(tx, {
        variantId: m.variantId,
        branchId: input.branchId,
        baseQuantity: m.baseQuantity,
        movementType: "OUT",
        referenceType: "PRINT_SALE",
        referenceId: invoiceId,
        documentNumber: invoiceNumber,
        createdBy: actor.userId,
        notes: SERVICE_RECIPE_CONSUMPTION_NOTE,
        // مادة الخدمة الحيّة ليست «بيعاً بالطلب» حتى لو حمل منتجها ذلك الوسم؛ يلزم رصيد فعلي.
        respectProductBackorder: false,
        // الواقعة الملتقطة أوفلاين حدثت فعلاً، فيُسجَّل عجزها بدلاً من إسقاطها عند الإعادة.
        allowNegative: allowOfflinePrintNegative,
      });
    }

    // ١٢. قيد البيع (revenue = صافٍ قبل الضريبة، cost = كلفة المواد المملوكة فقط؛ حصة الأمانة في 2632).
    const revenue = money(totals.subtotal).minus(money(totals.discountAmount));
    const byConsignor = new Map<number, Decimal>();
    let ownedCostTotal = money(0);
    let hasServiceOrNonConsignment = false;
    for (const c of computed) {
      if (c.isConsignment && c.consignorId != null) {
        const share = round2(money(c.lineCost));
        if (share.gt(0)) {
          byConsignor.set(c.consignorId, round2((byConsignor.get(c.consignorId) ?? money(0)).plus(share)));
        }
      } else {
        hasServiceOrNonConsignment = true;
        ownedCostTotal = round2(ownedCostTotal.plus(money(c.lineCost)));
      }
    }
    const saleProfile =
      byConsignor.size > 0
        ? ownedCostTotal.gt(0) || hasServiceOrNonConsignment
          ? "SALE_MIXED"
          : "SALE_CONSIGNMENT"
        : "SALE_SERVICE";
  const salePostingSource = {
    roleDebits: { AR: money(totals.total), OTHER_LIABILITY: preCollectedD, COGS: ownedCostTotal },
    roleCredits: { AR: preCollectedD, SALES_PRINT: revenue, TAX_PAYABLE: money(totals.taxAmount), INVENTORY: ownedCostTotal },
  };
  await postEntry(tx, {
      entryType: "SALE",
      dedupeKey: `SALE:${invoiceId}`,
      branchId: input.branchId,
      invoiceId,
      customerId: input.customerId ?? null,
      revenue,
      cost: ownedCostTotal,
      profit: revenue.minus(ownedCostTotal),
      taxAmount: money(totals.taxAmount),
      amount: money(totals.total),
      createdBy: actor.userId,
      createdByNameSnapshot: salespersonNameSnapshot,
    postingIntent: createPostingIntent(saleProfile, "SALE", [debitLine("AR", money(totals.total)), creditLine("SALES_PRINT", revenue), ...(money(totals.taxAmount).isZero() ? [] : [creditLine("TAX_PAYABLE", money(totals.taxAmount))]), ...(ownedCostTotal.isZero() ? [] : [debitLine("COGS", ownedCostTotal), creditLine("INVENTORY", ownedCostTotal)]), ...(preCollectedD.isZero() ? [] : [debitLine("OTHER_LIABILITY", preCollectedD), creditLine("AR", preCollectedD)])], salePostingSource),
    postingSourceComponents: salePostingSource,
  });
  // ١٢.أ بضاعة الأمانة ضمن خدمات الطباعة (2632): قفل المورّدين تصاعدياً لمنع deadlock.
  for (const cId of Array.from(byConsignor.keys()).sort((a, b) => a - b)) {
    const share = round2(byConsignor.get(cId)!);
    if (share.lte(0)) continue;
    await postEntry(tx, {
      entryType: "PURCHASE",
      supplierId: cId,
      invoiceId,
      branchId: input.branchId,
      amount: share,
      revenue: money(0),
      cost: share,
      profit: share.neg(),
      dedupeKey: `CONSIG:${invoiceId}:${cId}`,
      notes: `استحقاق أمانة (خدمات الطباعة)؛ COGS=${toDbMoney(share)}`,
      postingIntent: createPostingIntent(
        "PURCHASE_CONSIGNMENT",
        "PURCHASE",
        [debitLine("COGS", share), creditLine("CONSIGNMENT_PAYABLE", share)],
        {
          roleDebits: { COGS: share },
          roleCredits: { CONSIGNMENT_PAYABLE: share },
        },
      ),
      postingSourceComponents: {
        roleDebits: { COGS: share },
        roleCredits: { CONSIGNMENT_PAYABLE: share },
      },
    });
    await adjustSupplierBalance(tx, cId, share);
  }

    // ١٢.b تسوية التقريب النقدي.
    // G15 (١٩/٦/٢٦): dedupeKey حارس ضدّ تكرار ADJUST لو حدثت إعادة محاولة بعد ER_DUP_ENTRY
    // على SALE (نفس معالجة G6 لمسار saleService). UNIQUE على dedupeKey يضمن قيد ADJUST واحد لكل فاتورة.
    if (!cashRoundingAdj.isZero()) {
      await postEntry(tx, {
        entryType: "ADJUST",
        dedupeKey: `ADJUST:IQD:${invoiceId}`,
        branchId: input.branchId,
        invoiceId,
        customerId: input.customerId ?? null,
        revenue: cashRoundingAdj,
        profit: cashRoundingAdj,
        amount: cashRoundingAdj,
        notes: "تقريب نقدي IQD",
      postingIntent: createPostingIntent("ADJUST_ROUNDING", "ADJUST", signedPostingLines("AR", "ROUNDING_DIFF", cashRoundingAdj)),
    });
    }

    // ١٣. الدفع + الذمم — ش٤ (I5): الإيصال والقيد للجزء الجديد وحده (مرآة sale/create).
    if (newMoneyD.gt(0) && rawPaymentLegs.length > 0) {
      let remainingNonCashBudget = newMoneyD.lt(nonCashTenderedD)
        ? newMoneyD
        : nonCashTenderedD;
      const rawCashBudget = round2(newMoneyD.minus(remainingNonCashBudget));
      let remainingCashBudget = rawCashBudget.gt(0) ? rawCashBudget : money(0);
      for (let legIdx = 0; legIdx < rawPaymentLegs.length; legIdx++) {
        const leg = rawPaymentLegs[legIdx]!;
        const legTenderedD = round2(money(leg.amount));
        if (legTenderedD.lte(0)) continue;
        let legRecordedD: ReturnType<typeof money>;
        if (leg.method === "CASH") {
          legRecordedD = legTenderedD.lt(remainingCashBudget)
            ? legTenderedD
            : remainingCashBudget;
          remainingCashBudget = round2(remainingCashBudget.minus(legRecordedD));
        } else {
          legRecordedD = legTenderedD.lt(remainingNonCashBudget)
            ? legTenderedD
            : remainingNonCashBudget;
          remainingNonCashBudget = round2(
            remainingNonCashBudget.minus(legRecordedD),
          );
        }
        if (legRecordedD.lte(0)) continue;
        const lockedAttempt = lockedAttemptsByLegIdx.get(legIdx) ?? null;
        const rRes = await tx.insert(receipts).values({
          invoiceId,
          branchId: input.branchId,
          shiftId: input.shiftId ?? null,
          // CASH-BUCKET (تدقيق ٢/٧، حرج): كان هذا الإيصال يُدرَج **بلا cashBucket** بينما إغلاق الوردية
          // يحسب النقد المتوقَّع بفلتر cashBucket='DRAWER' ⇒ كل نقد مبيعات الطباعة يختفي من تسوية الصندوق
          // ومن رصيد الخزينة (منفذ اختلاس + عجز/فائض مزوّر). الآن مطابق تماماً لمسار البيع العادي.
          cashBucket: leg.method === "CASH" ? "DRAWER" : null,
          direction: "IN",
          amount: toDbMoney(legRecordedD),
          paymentMethod: leg.method,
          referenceNumber: lockedAttempt?.externalReference ?? (leg.reference?.trim() || null),
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          createdBy: actor.userId,
        });
        const receiptId = extractInsertId(rRes);
        if (lockedAttempt) {
          await bindExternalPaymentAttempt(tx, Number(lockedAttempt.id), invoiceId, receiptId);
        }
        const paymentRole = paymentAssetRole(leg.method, leg.method === "CASH" ? "DRAWER" : null, "IN");
        const paymentPostingSource = {
          roleDebits: { [paymentRole]: legRecordedD },
          roleCredits: { AR: legRecordedD },
        };
        await postEntry(tx, {
          entryType: "PAYMENT_IN",
          branchId: input.branchId,
          invoiceId,
          receiptId,
          customerId: input.customerId ?? null,
          amount: legRecordedD,
          paymentMethod: leg.method, // دلو النقد للدفتر المزدوج (لا يُخزَّن)
          postingIntent: createPostingIntent("PAYMENT_IN_CUSTOMER", "PAYMENT_IN", [debitLine(paymentRole, legRecordedD), creditLine("AR", legRecordedD)], paymentPostingSource),
          postingSourceComponents: paymentPostingSource,
        });
      }
    }
    for (const preReceiptId of input.preCollected?.receiptIds ?? []) {
      await tx
        .update(receipts)
        .set({ invoiceId })
        .where(and(eq(receipts.id, preReceiptId), sql`${receipts.invoiceId} IS NULL`));
    }
    if (input.customerId) {
      await adjustCustomerBalance(tx, input.customerId, effectiveTotalD.minus(paidNow));
      if (effectiveTotalD.gt(paidNow) && !input.deferCustomerSettlement) {
        const settled = await autoSettleCustomerAccountTx(tx, input.customerId, actor, input.paymentMode === "COD" ? { excludeInvoiceIds: [invoiceId] } : undefined);
        if (money(settled.totalSettledAmount).gt(0)) {
          const [current] = await tx
            .select({
              total: invoices.total,
              paid: invoices.paidAmount,
              returned: invoices.returnedTotal,
            })
            .from(invoices)
            .where(eq(invoices.id, invoiceId));
          if (current) {
            status = computeInvoiceStatus(
              current.total,
              current.paid,
              current.returned ?? "0",
            );
          }
        }
      }
    }
    await syncInvoiceSadaqahInTx(tx, invoiceId, actor.userId);
    if (input.clientRequestId && requestFingerprint) {
      await recordIdempotencyKey(tx, "printSale.create", input.clientRequestId, invoiceId, requestFingerprint);
    }

    // الوسم يشمل التنازل فوق التكلفة أيضاً (مرآة saleService) — وإلّا بقي تنازلٌ معتمَدٌ بلا أثرٍ رقابيّ.
    return { invoiceId, invoiceNumber, shiftId: input.shiftId ?? null, total: toDbMoney(effectiveTotalD), status, priceOverride: belowCost || manualDiscountGateTriggered };
}

/** Public wrapper for callers that need a standalone atomic print sale. */
export async function createPrintSale(
  input: CreatePrintSaleInput,
  actor: Actor,
  capability?: typeof OFFLINE_PRINT_REPLAY_CAPABILITY,
): Promise<CreatePrintSaleResult> {
  return withTx((tx) => createPrintSaleInTx(tx, input, actor, capability));
}
