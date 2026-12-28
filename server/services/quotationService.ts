import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { isSellableStockUsage } from "@shared/stockUsage";
import { and, asc, desc, eq, gte, inArray, like, lt, or, sql } from "drizzle-orm";
import {
  customers,
  externalPaymentAttempts,
  invoices,
  receipts,
  productUnits,
  productVariants,
  products,
  quotationItems,
  quotations,
  storefrontQuoteRequests,
} from "../../drizzle/schema";
import type { Tx } from "../db";
import { getDb } from "../db";
import { escLike } from "../lib/sqlLike";
import { computeInvoiceTotals, computeLineTotal } from "./billing";
import { localDayStart, localNextDayStart } from "./dateRange";
import { convertToBaseQuantity } from "./inventoryService";
import { money, round2, toDateStr, toDbMoney } from "./money";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import {
  isDiscountAmountWithinCap,
  isDiscountPercentWithinCap,
} from "@shared/atomicPermissions";
import { nextCounterValue } from "./numbering";
import {
  getUnitPrice,
  resolveEffectivePriceReference,
  resolveTier,
  tryGetUnitPrice,
  type AutomaticPriceSource,
  type PriceTier,
} from "./pricing";
import { resolveContractPrices } from "./contractPriceService";
import { createSaleInTx, notifySaleCustomerAfterCommit } from "./sale/create";
import { openShiftIdTx } from "./shiftService";
import {
  checkIdempotency,
  findIdempotentRefId,
  idempotencyHash,
  recordIdempotencyKey,
} from "./idempotency";
import { withTx, type Actor } from "./tx";
import { extractInsertId } from "../lib/insertId";
import { assertInboundPaymentMethodEnabled } from "./inboundPaymentPolicy";
import {
  assertExternalPaymentReplay,
  consumeConfirmedExternalPaymentAttemptTx,
  consumeExternalReceiptAllocationsTx,
  lockConfirmedExternalPaymentAttempt,
} from "./posExternalPayment";

export type QuotationPaymentMethod =
  | "CASH"
  | "CARD"
  | "CHECK"
  | "TRANSFER"
  | "WALLET"
  | "TELECOM";

type PaymentMethod = QuotationPaymentMethod;

export interface QuotationLineInput {
  variantId: number;
  productUnitId: number;
  quantity: string;
  unitPriceOverride?: string | null;
  discountPercent?: string | null;
  discountAmount?: string | null;
}

export interface CreateQuotationInput {
  branchId: number;
  customerId?: number | null;
  priceTier?: PriceTier | null;
  validUntil?: string | null; // YYYY-MM-DD
  lines: QuotationLineInput[];
  invoiceDiscount?: string | null;
  taxRatePercent?: string | null;
  notes?: string | null;
  /** طلب متجر مراجع يُربط بعرض رسمي واحد فقط؛ لا ينسخ سعراً أو حجزاً منه. */
  storefrontQuoteRequestId?: number | null;
  /** idempotency (F3): نفس المفتاح يُعيد عرض الإنشاء الأول (النقر المزدوج لا يُنشئ عرضين). */
  clientRequestId?: string | null;
}

export interface UpdateQuotationInput extends Omit<CreateQuotationInput, "branchId" | "clientRequestId"> {
  quotationId: number;
}

/**
 * أسبقية تسعير عرض السعر هي نفس البيع: تجاوزٌ يدوي صريح ← عقد العميل ← فئة السعر.
 * `catalogUnitPrice` يبقى لقطة سعر الفئة للتدقيق، بينما `referenceUnitPrice` يلتقط المرجع
 * الفعّال (عقد/فئة) و`priceSource` يثبت إن كان السعر آلياً أم تجاوزاً يدوياً.
 */
async function resolveQuotationLinePrice(
  tx: Tx,
  line: QuotationLineInput,
  tier: PriceTier,
  contractPrice: string | undefined,
) {
  const catalogUnitPrice = await tryGetUnitPrice(tx, line.productUnitId, tier);
  const hasOverride = line.unitPriceOverride != null && line.unitPriceOverride !== "";
  const effective = resolveEffectivePriceReference({
    catalogUnitPrice,
    contractUnitPrice: contractPrice,
  });
  let referenceUnitPrice = effective.unitPrice;
  let automaticSource: AutomaticPriceSource | null = effective.priceSource;
  // التجاوز اليدوي مسموح حتى إن لم يكن للمنتج سعر فئة؛ أمّا السعر الآلي فيبقى fail-closed.
  if (!hasOverride && referenceUnitPrice == null) {
    referenceUnitPrice = await getUnitPrice(tx, line.productUnitId, tier);
    automaticSource = "TIER";
  }
  const unitPrice = hasOverride ? money(line.unitPriceOverride!) : referenceUnitPrice!;
  return {
    unitPrice,
    catalogUnitPrice: catalogUnitPrice?.toFixed(2) ?? null,
    referenceUnitPrice: referenceUnitPrice?.toFixed(2) ?? null,
    priceSource: hasOverride ? "MANUAL" as const : automaticSource!,
  };
}

/** QUO-{فرع}-{YYYYMMDD}-{NNNNN} ترقيم ذرّي عبر عدّاد documentCounters لمنع سباقات التزامن. */
async function nextQuoteNumber(tx: Tx, branchId: number): Promise<string> {
  const ymd = toDateStr().replace(/-/g, "");
  const prefix = `QUO-${branchId}-${ymd}-`;
  const counterKey = `quotation_${branchId}_${ymd}`;
  const seq = await nextCounterValue(tx, counterKey);
  return prefix + String(seq).padStart(5, "0");
}

/** يُنشئ عرض سعر — مستند فقط، بلا أي أثر على المخزون أو الدفتر. */
export async function createQuotation(input: CreateQuotationInput, actor: Actor,
) {
  return withTx(async (tx) => {
    if (!input.lines.length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن حفظ عرض السعر",
          why: "قائمة الأصناف فارغة — عرض السعر يلزمه بند واحد على الأقل",
          doThis: "أضف صنفاً واحداً على الأقل من زر «إضافة بند» ثم أعد الحفظ",
        }),
      });

    // idempotency (F3): طلبٌ بنفس المفتاح يُعيد عرض الإنشاء الأول بلا إنشاء مكرّر. القيد الفريد
    // على (operation, key) يمنع سباق طلبَين متزامنين (الثاني يتلقّى ER_DUP_ENTRY فيُعيد الراوتر
    // المحاولة عبر retryOnDup ⇒ يجد المفتاح هنا فيُعيد الأول).
    if (input.clientRequestId) {
      const existingId = await findIdempotentRefId(tx, "quotation.create", input.clientRequestId,
      );
      if (existingId != null) {
        const prev = (
          await tx
            .select({ quoteNumber: quotations.quoteNumber, total: quotations.total,
            })
            .from(quotations)
            .where(eq(quotations.id, existingId))
            .limit(1)
        )[0];
        return {
          quotationId: existingId,
          quoteNumber: prev?.quoteNumber ?? "",
          total: prev?.total ?? "0",
          idempotentReplay: true as const,
        };
      }
    }

    let sourceRequest: {
      id: number;
      branchId: number;
      customerId: number | null;
      status: string;
      officialQuotationId: number | null;
    } | null = null;
    let supersededQuotation: {
      id: number;
      quoteNumber: string;
      status: string;
      notes: string | null;
    } | null = null;
    if (input.storefrontQuoteRequestId != null) {
      const source = (
        await tx
          .select({
            id: storefrontQuoteRequests.id,
            branchId: storefrontQuoteRequests.branchId,
            customerId: storefrontQuoteRequests.customerId,
            status: storefrontQuoteRequests.status,
            officialQuotationId: storefrontQuoteRequests.officialQuotationId,
          })
          .from(storefrontQuoteRequests)
          .where(eq(storefrontQuoteRequests.id, input.storefrontQuoteRequestId))
          .for("update")
          .limit(1)
      )[0];
      if (!source) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر إنشاء العرض الرسمي",
            why: "طلب عرض السعر المصدر غير موجود أو لم يعد متاحاً",
            doThis: "ارجع إلى طابور طلبات عروض الأسعار وافتح طلباً مراجعاً",
          }),
        });
      }
      sourceRequest = {
        id: Number(source.id),
        branchId: Number(source.branchId),
        customerId: source.customerId ? Number(source.customerId) : null,
        status: source.status,
        officialQuotationId: source.officialQuotationId ? Number(source.officialQuotationId) : null,
      };
      if (sourceRequest.branchId !== input.branchId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إنشاء العرض الرسمي",
            why: "طلب العرض يتبع فرعاً مختلفاً عن فرع العرض الرسمي",
            doThis: "افتح الطلب من الفرع الصحيح ولا تغيّر فرع العرض أثناء التحويل",
          }),
        });
      }
      if (sourceRequest.status !== "CONTACTED" && sourceRequest.status !== "QUOTED") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر إنشاء العرض الرسمي",
            why: "الطلب ليس في مرحلة المراجعة أو التسعير المسموح بها (مطلوب «تم التواصل» أو «مسعّر» لإعادة التسعير)",
            doThis: "حدّث حالة الطلب في طابور المتجر إلى «تم التواصل» ثم أعد المحاولة",
          }),
        });
      }
      if (sourceRequest.officialQuotationId != null) {
        const [prevQuote] = await tx
          .select({
            id: quotations.id,
            quoteNumber: quotations.quoteNumber,
            status: quotations.status,
            notes: quotations.notes,
          })
          .from(quotations)
          .where(eq(quotations.id, sourceRequest.officialQuotationId))
          .for("update")
          .limit(1);
        if (prevQuote?.status === "CONVERTED") {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر إعادة تسعير طلب المتجر",
              why: `العرض الرسمي السابق (${prevQuote.quoteNumber}) حُوِّل بالفعل إلى فاتورة مبيعات`,
              doThis: "افتح الفاتورة المرتبطة أو أنشئ عرض سعر مستقل جديد عند الحاجة",
            }),
          });
        }
        if (
          sourceRequest.status === "QUOTED" &&
          prevQuote != null &&
          prevQuote.status !== "EXPIRED" &&
          prevQuote.status !== "REJECTED"
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر إنشاء العرض الرسمي",
              why: `صدر للطلب عرض رسمي قائم بالفعل (${prevQuote.quoteNumber})`,
              doThis: "افتح العرض الرسمي المرتبط، أو أعد حالة الطلب إلى «تم التواصل» لإصدار عرض تسعير بديل",
            }),
          });
        }
        if (prevQuote) {
          supersededQuotation = {
            id: Number(prevQuote.id),
            quoteNumber: prevQuote.quoteNumber,
            status: prevQuote.status,
            notes: prevQuote.notes ?? null,
          };
        }
      }
      if (sourceRequest.customerId != null && input.customerId !== sourceRequest.customerId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر إنشاء العرض الرسمي",
            why: "العميل المختار لا يطابق عميل طلب عرض السعر",
            doThis: "أبقِ العميل المرتبط بالطلب أو حدّث بيانات العميل من ملفه أولاً",
          }),
        });
      }
    }

    // فئة السعر من العميل أو التجاوز اليدوي.
    let customerTier: PriceTier | null = null;
    if (input.customerId) {
      const c = await tx.select().from(customers).where(eq(customers.id, input.customerId)).limit(1);
      if (!c[0])
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر تسجيل عرض السعر",
            why: "العميل المرسل غير موجود (قد يكون حُذف أو دُمج)",
            doThis: "أعد اختيار العميل من قائمة العملاء، أو أنشئه من شاشة العملاء أوّلاً",
          }),
        });
      customerTier = c[0].defaultPriceTier as PriceTier;
    }
    const tier = resolveTier({ override: input.priceTier ?? null, customerTier,
    });
    await assertQuotationLinesEligibleTx(tx, input.lines);
    const contractPrices = input.customerId
      ? await resolveContractPrices(tx, input.customerId, input.lines.map((line) => line.productUnitId))
      : new Map<number, string>();

    const computed = [];
    for (const l of input.lines) {
      const { baseQuantity } = await convertToBaseQuantity(tx, l.productUnitId, l.quantity, l.variantId,
      );
      const { unitPrice, catalogUnitPrice, referenceUnitPrice, priceSource } = await resolveQuotationLinePrice(
        tx, l, tier, contractPrices.get(l.productUnitId),
      );
      const lineRes = computeLineTotal({
        unitPrice,
        quantity: money(l.quantity),
        discountPercent: l.discountPercent,
        discountAmount: l.discountAmount,
      });
      computed.push({
        variantId: l.variantId,
        productUnitId: l.productUnitId,
        baseQuantity,
        unitPrice: lineRes.unitPrice,
        catalogUnitPrice,
        referenceUnitPrice,
        priceSource,
        quantity: lineRes.quantity,
        discountAmount: lineRes.discountAmount,
        total: lineRes.total,
      });
    }

    const totals = computeInvoiceTotals({
      lineTotals: computed.map((c) => c.total),
      invoiceDiscount: input.invoiceDiscount,
      taxRatePercent: input.taxRatePercent,
    });

    const quoteNumber = await nextQuoteNumber(tx, input.branchId);
    const insRes = await tx.insert(quotations).values({
      quoteNumber,
      branchId: input.branchId,
      customerId: input.customerId ?? null,
      priceTier: tier,
      validUntil: input.validUntil ? new Date(input.validUntil) : null,
      subtotal: totals.subtotal,
      taxAmount: totals.taxAmount,
      taxRatePercent: round2(money(input.taxRatePercent ?? "0")).toFixed(2),
      discountAmount: totals.discountAmount,
      total: totals.total,
      status: "DRAFT",
      notes: input.notes ?? null,
      createdBy: actor.userId,
    });
    const quotationId = extractInsertId(insRes);

    for (const c of computed) {
      await tx.insert(quotationItems).values({
        quotationId,
        variantId: c.variantId,
        productUnitId: c.productUnitId,
        quantity: c.quantity,
        baseQuantity: c.baseQuantity,
        unitPrice: c.unitPrice,
        catalogUnitPrice: c.catalogUnitPrice,
        referenceUnitPrice: c.referenceUnitPrice,
        priceSource: c.priceSource,
        discountAmount: c.discountAmount,
        total: c.total,
      });
    }
    if (sourceRequest) {
      if (
        supersededQuotation &&
        supersededQuotation.status !== "EXPIRED" &&
        supersededQuotation.status !== "REJECTED"
      ) {
        const supersedeNote = `[استُبدل بإعادة التسعير ${quoteNumber}]`;
        const mergedNotes = [supersededQuotation.notes?.trim(), supersedeNote]
          .filter(Boolean)
          .join("\n");
        await tx
          .update(quotations)
          .set({ status: "EXPIRED", notes: mergedNotes })
          .where(eq(quotations.id, supersededQuotation.id));
      }
      await tx
        .update(storefrontQuoteRequests)
        .set({ status: "QUOTED", officialQuotationId: quotationId })
        .where(eq(storefrontQuoteRequests.id, sourceRequest.id));
    }
    // سجّل مفتاح الـidempotency بعد نجاح الكتابة (refId = معرّف العرض).
    if (input.clientRequestId) {
      await recordIdempotencyKey(tx, "quotation.create", input.clientRequestId, quotationId,
      );
    }
    return { quotationId, quoteNumber, total: totals.total };
  });
}

/** يعدّل مسودة عرض سعر ذرّياً. العروض المرسلة/المقبولة تبقى لقطة التزام لا تُطمس. */
export async function updateQuotation(input: UpdateQuotationInput, actor: Actor & { role?: string },
) {
  return withTx(async (tx) => {
    if (!input.lines.length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن حفظ عرض السعر",
          why: "قائمة الأصناف فارغة — عرض السعر يلزمه بند واحد على الأقل",
          doThis: "أضف صنفاً واحداً على الأقل من زر «إضافة بند» ثم أعد الحفظ",
        }),
      });

    const current = (
      await tx.select().from(quotations).where(eq(quotations.id, input.quotationId)).for("update").limit(1)
    )[0];
    if (!current)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر العثور على عرض السعر",
          why: "الرقم المرسل يشير إلى عرض محذوف أو غير موجود",
          doThis: "أعد تحميل قائمة عروض الأسعار — العرض قد يكون حُذف أو تغيّر رقمه",
        }),
      });
    assertQuotationBranchStrict(current, actor);
    if (current.status !== "DRAFT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن تعديل هذا العرض",
          why: `العرض غادر حالة المسوّدة (الحالة حالياً «${current.status}») — التعديل بعد إرساله يفسد لقطة الالتزام المرسلة للعميل`,
          doThis: "أنشئ نسخة جديدة من العرض بزر «نسخ لعرض جديد» ثم عدّل النسخة",
        }),
      });
    }

    let customerTier: PriceTier | null = null;
    if (input.customerId) {
      const customer = (await tx.select().from(customers).where(eq(customers.id, input.customerId)).limit(1))[0];
      if (!customer)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر تعديل عرض السعر",
            why: "العميل المرسل غير موجود (قد يكون حُذف أو دُمج بعد إنشاء العرض)",
            doThis: "أعد اختيار العميل من قائمة العملاء، أو أنشئه من شاشة العملاء أوّلاً",
          }),
        });
      customerTier = customer.defaultPriceTier as PriceTier;
    }
    const tier = resolveTier({ override: input.priceTier ?? null, customerTier,
    });
    await assertQuotationLinesEligibleTx(tx, input.lines);
    const contractPrices = input.customerId
      ? await resolveContractPrices(tx, input.customerId, input.lines.map((line) => line.productUnitId))
      : new Map<number, string>();

    const computed: Array<{
      variantId: number;
      productUnitId: number;
      baseQuantity: number;
      unitPrice: string;
      catalogUnitPrice: string | null;
      referenceUnitPrice: string | null;
      priceSource: "TIER" | "CONTRACT" | "MANUAL";
      quantity: string;
      discountAmount: string;
      total: string;
    }> = [];
    for (const line of input.lines) {
      const { baseQuantity } = await convertToBaseQuantity(
        tx,
        line.productUnitId,
        line.quantity,
        line.variantId,
      );
      const { unitPrice, catalogUnitPrice, referenceUnitPrice, priceSource } = await resolveQuotationLinePrice(
        tx, line, tier, contractPrices.get(line.productUnitId),
      );
      const result = computeLineTotal({
        unitPrice,
        quantity: money(line.quantity),
        discountPercent: line.discountPercent,
        discountAmount: line.discountAmount,
      });
      computed.push({
        variantId: line.variantId,
        productUnitId: line.productUnitId,
        baseQuantity,
        unitPrice: result.unitPrice,
        catalogUnitPrice,
        referenceUnitPrice,
        priceSource,
        quantity: result.quantity,
        discountAmount: result.discountAmount,
        total: result.total,
      });
    }

    const totals = computeInvoiceTotals({
      lineTotals: computed.map((line) => line.total),
      invoiceDiscount: input.invoiceDiscount,
      taxRatePercent: input.taxRatePercent,
    });

    await tx
      .update(quotations)
      .set({
        customerId: input.customerId ?? null,
        priceTier: tier,
        validUntil: input.validUntil ? new Date(input.validUntil) : null,
        subtotal: totals.subtotal,
        taxAmount: totals.taxAmount,
        taxRatePercent: round2(money(input.taxRatePercent ?? "0")).toFixed(2),
        discountAmount: totals.discountAmount,
        total: totals.total,
        notes: input.notes ?? null,
      })
      .where(eq(quotations.id, input.quotationId));

    await tx.delete(quotationItems).where(eq(quotationItems.quotationId, input.quotationId));
    await tx.insert(quotationItems).values(
      computed.map((line) => ({
        quotationId: input.quotationId,
        ...line,
      })),
    );

    return {
      quotationId: input.quotationId,
      quoteNumber: current.quoteNumber,
      total: totals.total,
    };
  });
}

async function assertQuotationLinesEligibleTx(
  tx: Tx,
  lines: ReadonlyArray<{ variantId: number; productUnitId: number }>,
): Promise<void> {
  const variantIds = Array.from(new Set(lines.map((l) => Number(l.variantId)))).sort((a, b) => a - b);
  if (!variantIds.length) return;
  const rows = await tx
    .select({
      variantId: productVariants.id,
      variantActive: productVariants.isActive,
      productName: products.name,
      productActive: products.isActive,
      isService: products.isService,
      productType: products.productType,
      stockUsage: products.stockUsage,
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(inArray(productVariants.id, variantIds))
    .orderBy(asc(products.id), asc(productVariants.id))
    .for("update");
  const byVariant = new Map(rows.map((r) => [Number(r.variantId), r]));
  for (const vid of variantIds) {
    const r = byVariant.get(vid);
    if (!r) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر حفظ عرض السعر",
          why: `المتغيّر #${vid} غير موجود`,
          doThis: "حدّث قائمة الأصناف واختر صنفاً موجوداً",
        }),
      });
    }
    if (!r.productActive || !r.variantActive || r.productType === "DIGITAL_CARD") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر إدراج الصنف «${r.productName}» في عرض السعر`,
          why: "الصنف أو متغيّره معطّل أو غير مسموح به في عروض الأسعار",
          doThis: "أزل الصنف غير النشط من عرض السعر ثم أعد الحفظ",
        }),
      });
    }
    if (!r.isService && !isSellableStockUsage(r.stockUsage)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر إدراج الصنف «${r.productName}» في عرض السعر`,
          why: "تصنيف استخدام الصنف المخزني (مادة خام أو مستلزم تشغيل) لا يسمح بعرضه للبيع",
          doThis: "اختر صنفاً قابلاً للبيع أو حدّث تصنيف استخدام الصنف أولاً",
        }),
      });
    }
  }
}

type QuoteStatus =
  | "DRAFT" | "SENT" | "ACCEPTED" | "REJECTED" | "CONVERTED" | "EXPIRED";

const ALLOWED_TRANSITIONS: Record<QuoteStatus, QuoteStatus[]> = {
  DRAFT: ["SENT", "ACCEPTED", "REJECTED", "EXPIRED"],
  SENT: ["ACCEPTED", "REJECTED", "EXPIRED"],
  ACCEPTED: ["REJECTED", "EXPIRED"], // التحويل يتم عبر convertQuotation لا هنا
  REJECTED: [],
  CONVERTED: [],
  EXPIRED: [],
};

/**
 * عزل الفرع للتعديل/التحويل (تدقيق ١٤/٦/٢٦): عرض السعر التزام سعري — إذن التعديل/
 * التحويل أصرم من سائر الكيانات. **admin فقط** يستطيع عبور الفروع لمنع مدير فرع
 * من تحويل عرض فرع آخر إلى فاتورة تُلزم الشركة قانونياً. مدير الفرع يبقى محصوراً
 * بفرعه على هذين الإجراءين (مختلف عن productionService الذي يعدّ manager مرتفعاً).
 */
function assertQuotationBranchStrict(q: { branchId: number | string | null }, actor: Actor & { role?: string },
) {
  if (actor.role === "admin") return;
  if (q.branchId == null || Number(q.branchId) !== Number(actor.branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "لا تستطيع العمل على هذا العرض",
        why: "العرض يخص فرعاً غير فرعك، وصلاحية عبور الفروع محصورة بالإدارة",
        doThis: "اطلب من مدير الفرع الذي يملك العرض تعديله أو تحويله، أو ارفع الطلب للإدارة",
      }),
    });
  }
}

/** يحدّث حالة عرض السعر (عدا CONVERTED الذي يتم عبر convertQuotation). */
export async function setQuotationStatus(quotationId: number, status: QuoteStatus, actor: Actor & { role?: string },
) {
  return withTx(async (tx) => {
    const q = (await tx.select().from(quotations).where(eq(quotations.id, quotationId)).for("update").limit(1))[0];
    if (!q)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تغيير حالة عرض السعر",
          why: "الرقم المرسل يشير إلى عرض محذوف أو غير موجود",
          doThis: "أعد تحميل قائمة العروض — العرض قد يكون حُذف أو تغيّر رقمه",
        }),
      });
    assertQuotationBranchStrict(q, actor);
    if (status === "CONVERTED")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن قلب الحالة إلى «محوَّل» يدوياً",
          why: "التحويل حدث مالي (يُنشئ فاتورة ومخزوناً ودفتراً) — لا يجوز إسناده بتغيير حالة",
          doThis: "استعمل زر «تحويل لفاتورة» على العرض المقبول، لا شاشة تغيير الحالة",
        }),
      });
    const allowed = ALLOWED_TRANSITIONS[q.status as QuoteStatus] ?? [];
    if (!allowed.includes(status)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "انتقال الحالة غير مسموح",
          why: `لا يمكن نقل عرض السعر من «${q.status}» إلى «${status}» — الانتقالات المسموحة محدَّدة بمصفوفة انتقالات ثابتة`,
          doThis: "اختر انتقالاً مسموحاً من قائمة الحالات المتاحة (مثلاً: DRAFT→SENT→ACCEPTED)",
        }),
      });
    }
    await tx.update(quotations).set({ status }).where(eq(quotations.id, quotationId));
    return { quotationId, status };
  });
}

export interface QuotationPaymentLegInput {
  amount: string;
  method: PaymentMethod;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
}

export interface ConvertQuotationInput {
  quotationId: number;
  payment?: QuotationPaymentLegInput | null;
  payments?: QuotationPaymentLegInput[] | null;
}

/** يحوّل عرض السعر إلى فاتورة فعلية (بيع كامل: مخزون + دفتر) مرة واحدة فقط. */
export async function convertQuotation(input: ConvertQuotationInput, actor: Actor & { role?: string },
) {
  const multiLegs =
    input.payments && input.payments.length > 0 ? input.payments : null;
  const rawLegs: QuotationPaymentLegInput[] = multiLegs
    ? multiLegs
    : input.payment
      ? [input.payment]
      : [];
  const seenAttemptIds = new Set<number>();
  for (const leg of rawLegs) {
    assertInboundPaymentMethodEnabled(leg.method);
    if (leg.method === "CASH") {
      if (
        leg.externalPaymentAttemptId != null ||
        leg.externalPaymentDeviceId?.trim()
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "طريقة الدفع لا تطابق البيانات المرسلة",
            why: "أرسلت معرّف محاولة دفع خارجية (بطاقة/محفظة) مع طريقة دفع CASH — الحقلان يتنافيان",
            doThis: "احذف حقول المحاولة الخارجية من طلب النقد، أو غيّر طريقة الدفع إلى غير نقدية",
          }),
        });
      }
    } else if (
      !leg.externalPaymentAttemptId ||
      !leg.externalPaymentDeviceId?.trim()
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "أكّد الدفع الخارجي قبل تحويل العرض",
          why: "الطرق غير النقدية (بطاقة/محفظة/تحويل) تحتاج محاولة دفع خارجية مؤكَّدة برقم ومعرّف جهاز قبل التحويل",
          doThis: "شغّل الدفع من الطرفية الخارجية وانتظر تأكيدها، ثم أعد التحويل ومعك رقم المحاولة",
        }),
      });
    } else {
      const aid = Number(leg.externalPaymentAttemptId);
      if (seenAttemptIds.has(aid)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تحويل العرض بدفعة مقسّمة",
            why: `محاولة الدفع الخارجي رقم ${aid} مكرّرة في أكثر من جزء`,
            doThis: "استخدم محاولة دفع مستقلة لكل شق غير نقدي",
          }),
        });
      }
      seenAttemptIds.add(aid);
    }
  }

  const conversionHash = idempotencyHash({
    quotationId: input.quotationId,
    payment: input.payment
      ? {
          amount: money(input.payment.amount).toFixed(2),
          method: input.payment.method,
          reference: input.payment.reference?.trim() || null,
          externalPaymentAttemptId:
            input.payment.externalPaymentAttemptId ?? null,
          externalPaymentDeviceId:
            input.payment.externalPaymentDeviceId?.trim() || null,
        }
      : null,
    ...(multiLegs
      ? {
          payments: multiLegs.map((leg) => ({
            amount: money(leg.amount).toFixed(2),
            method: leg.method,
            reference: leg.reference?.trim() || null,
            externalPaymentAttemptId: leg.externalPaymentAttemptId ?? null,
            externalPaymentDeviceId: leg.externalPaymentDeviceId?.trim() || null,
          })),
        }
      : {}),
  });

  const outcome = await withTx(
    async (tx) => {
      // العرض هو رأس الانتقال: قفله أولاً يجعل ACCEPTED→CONVERTED يتسلسل مع الرفض/الانتهاء،
      // ثم تبقى الفاتورة والمخزون والإيصال والرابط في معاملة مالية واحدة تحت بوابة الإقفال الشهرية.
      const q = (await tx
          .select().from(quotations).where(eq(quotations.id, input.quotationId)).for("update")
          .limit(1))[0];
      if (!q)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر تحويل عرض السعر",
            why: "الرقم المرسل يشير إلى عرض محذوف أو غير موجود",
            doThis: "أعد تحميل قائمة عروض الأسعار وابحث عن العرض المطلوب — قد يكون حُذف أو تغيّر رقمه",
          }),
        });

  // عزل الفرع (تدقيق ١٤/٦/٢٦): التحويل = إنشاء فاتورة تُلزم الشركة قانونياً. admin فقط
  // يعبُر الفروع — مدير فرع يبقى محصوراً بفرعه (لا يقدر يحوّل عرض فرع آخر).
  assertQuotationBranchStrict(q, actor);

      const storedConversion = await checkIdempotency(
        tx,
        "quotation.convert",
        String(input.quotationId),
        conversionHash,
        { requireStoredHash: true },
      );

      // idempotency على المستند نفسه: بعد قفل العرض، أي محوّل متزامن يرى الرابط الملتزم ويعيد
      // بيانات الفاتورة الحقيقية نفسها؛ الرابط المكسور يفشل مغلقاً ولا يزعم نجاحاً ناقصاً.
      if (q.status === "CONVERTED" && q.convertedInvoiceId) {
    const existing = (await tx
            .select({
              id: invoices.id,
              invoiceNumber: invoices.invoiceNumber,
              status: invoices.status,
            }).from(invoices).where(eq(invoices.id, Number(q.convertedInvoiceId)))
            .limit(1))[0];
        if (!existing) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "بيانات تحويل العرض تالفة",
              why: "العرض مُعلَّم كمحوَّل (CONVERTED) لكن الفاتورة المرتبطة بمعرّف convertedInvoiceId غير موجودة",
              doThis: "أوقف العملية وأبلغ التدقيق برقم العرض — يلزم مراجعة سلامة البيانات قبل أي تحويل جديد",
            }),
          });
        }
        if (
          storedConversion != null &&
          Number(storedConversion) !== Number(existing.id)
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعارض في إعادة محاولة تحويل العرض",
              why: "مفتاح idempotency المحفوظ يشير إلى فاتورة مختلفة عن الفاتورة المربوطة بالعرض الآن",
              doThis: "أوقف العملية وأبلغ التدقيق برقم العرض والفاتورة معاً — يلزم مراجعة سجل التحويل",
            }),
          });
        }
        for (const leg of rawLegs) {
          if (leg.method !== "CASH") {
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
              Number(existing.id),
              {
                branchId: Number(q.branchId),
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
        return {
          result: {
            quotationId: input.quotationId, invoiceId: Number(existing.id),
            invoiceNumber: existing.invoiceNumber, status: existing.status,
            alreadyConverted: true as const,
          },
          notification: null,
        };
  }
  if (q.status !== "ACCEPTED") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا يمكن تحويل هذا العرض إلى فاتورة",
        why: `التحويل لا يُقبل إلا على عرض مقبول (ACCEPTED)، ولا يُحوَّل عرضٌ قبل قبوله — وحالة العرض حالياً «${q.status}»`,
        doThis: "اطلب من العميل قبول العرض أوّلاً (يُغيَّر حالته إلى ACCEPTED)، ثم أعد التحويل",
      }),
    });
  }
  if (q.validUntil && toDateStr(new Date(q.validUntil as any)) < toDateStr()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا يمكن تحويل هذا العرض إلى فاتورة",
        why: `العرض منتهي الصلاحية (validUntil = ${toDateStr(new Date(q.validUntil as any))})، فلا يُلزم بالسعر بعد اليوم`,
        doThis: "استخدم زر «تمديد الصلاحية» لتحديد تاريخ صلاحية جديد، أو أنشئ عرضاً جديداً بأسعار اليوم",
      }),
    });
  }

  const items = await tx
        .select().from(quotationItems).where(eq(quotationItems.quotationId, input.quotationId));
      if (!items.length)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا يمكن تحويل هذا العرض إلى فاتورة",
            why: "بنود العرض غير موجودة في قاعدة البيانات — قد تكون حُذفت بعد الإنشاء",
            doThis: "أنشئ عرضاً جديداً ببنوده الكاملة، أو أبلغ التدقيق برقم العرض لمراجعة سلامة البنود",
          }),
        });

      // وردية النقد تُحلّ وتُقفل داخل المعاملة نفسها؛ بذلك لا تستطيع وردية أن تُغلق بين الفحص
      // وكتابة الإيصال، ويبقى سلوك createSaleInTx وحارس اليوم النقدي كما هو.
      let shiftId: number | null = null;
      const isCashPayment = rawLegs.some(
        (leg) => leg.method === "CASH" && money(leg.amount ?? "0").gt(0),
      );
      if (isCashPayment) {
        shiftId = await openShiftIdTx(tx, actor.userId, Number(q.branchId));
    if (shiftId == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن تحصيل الدفعة النقدية",
          why: "لا توجد وردية مفتوحة باسمك على هذا الفرع — النقد يلزمه درج مفتوح لاستقباله",
          doThis: "افتح وردية من شاشة الورديات ثم أعد التحويل، أو اختر طريقة دفع غير نقدية (بطاقة/تحويل)",
        }),
      });
    }
      }

      let converterAuthority: Awaited<
        ReturnType<typeof loadCurrentOperationalAuthorityTx>
      > | null = null;
      try {
        converterAuthority = await loadCurrentOperationalAuthorityTx(
          tx,
          actor.userId,
        );
      } catch (err) {
        if (
          !(
            err instanceof TRPCError &&
            err.message.includes("حساب منفذ العملية غير موجود في سجل المستخدمين")
          )
        ) {
          throw err;
        }
      }

      let sumLineDiscountsD = money(0);
      let grossBeforeLineDiscountsD = money(0);
      let maxLineDiscountPct = 0;
      for (const it of items) {
        const lineDiscD = round2(money(it.discountAmount ?? "0"));
        const lineGrossD = round2(
          money(it.quantity).times(money(it.unitPrice)),
        );
        sumLineDiscountsD = round2(sumLineDiscountsD.plus(lineDiscD));
        grossBeforeLineDiscountsD = round2(
          grossBeforeLineDiscountsD.plus(lineGrossD),
        );
        if (lineGrossD.gt(0) && lineDiscD.gt(0)) {
          const linePct = lineDiscD
            .div(lineGrossD)
            .times(100)
            .toDecimalPlaces(4)
            .toNumber();
          if (linePct > maxLineDiscountPct) maxLineDiscountPct = linePct;
        }
      }
      const headDiscountD = round2(money(q.discountAmount ?? "0"));
      const totalQuotationDiscountD = round2(
        sumLineDiscountsD.plus(headDiscountD),
      );
      const overallQuotationDiscountPct =
        grossBeforeLineDiscountsD.gt(0) && totalQuotationDiscountD.gt(0)
          ? totalQuotationDiscountD
              .div(grossBeforeLineDiscountsD)
              .times(100)
              .toDecimalPlaces(4)
              .toNumber()
          : 0;
      const effectiveQuotationDiscountPct = Math.max(
        maxLineDiscountPct,
        overallQuotationDiscountPct,
      );
      const explicitConverterCaps = converterAuthority?.explicitCaps;
      if (
        converterAuthority &&
        !converterAuthority.isOwner &&
        (totalQuotationDiscountD.gt(0) || effectiveQuotationDiscountPct > 0)
      ) {
        const pctOk =
          explicitConverterCaps?.maxDiscountPercent === undefined ||
          isDiscountPercentWithinCap(
            effectiveQuotationDiscountPct,
            explicitConverterCaps,
          );
        const amtOk =
          explicitConverterCaps?.maxDiscountAmountIqd === undefined ||
          isDiscountAmountWithinCap(
            toDbMoney(totalQuotationDiscountD),
            explicitConverterCaps,
          );
        if (!pctOk || !amtOk) {
          const whyMsg = !pctOk
            ? `نسبة الخصم في عرض السعر (${effectiveQuotationDiscountPct.toFixed(2)}%) تتجاوز السقف المسموح للمدير المحوِّل (${explicitConverterCaps?.maxDiscountPercent ?? 0}%)`
            : `مبلغ الخصم في عرض السعر (${totalQuotationDiscountD.toFixed(2)} د.ع) يتجاوز السقف المسموح للمدير المحوِّل (${explicitConverterCaps?.maxDiscountAmountIqd ?? "0.00"} د.ع)`;
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "خصم عرض السعر يتجاوز السقف التشغيلي للمدير المحوِّل",
              why: whyMsg,
              doThis:
                "اطلب تحويل العرض بحساب مالك نشط أو مدير يملك سقف خصم يغطي قيمة خصم العرض",
            }),
          });
        }
      }

      // (تدقيق ١٧/٧) نعيد نفس مدخلات الحساب المحفوظة كي يساوي إجمالي الفاتورة إجمالي العرض.
      const saleInput = {
      branchId: Number(q.branchId),
      shiftId,
      customerId: q.customerId ? Number(q.customerId) : null,
      priceTier: q.priceTier as PriceTier,
      sourceType: "ORDER" as const,
      clientRequestId: `QUO-${q.id}`,
      lines: items.map((it) => ({
        variantId: Number(it.variantId),
        productUnitId: Number(it.productUnitId),
        quantity: it.quantity,
        unitPriceOverride: it.unitPrice,
        discountAmount: it.discountAmount ?? null,
      })),
      invoiceDiscount: q.discountAmount ?? "0",
      taxRatePercent: q.taxRatePercent ?? "0",
      payment: input.payment
          ? {
              amount: input.payment.amount,
              method: input.payment.method,
              reference: input.payment.reference ?? null,
            }
          : null,
        notes: `محوّل من عرض السعر ${q.quoteNumber}`,
        // SALES-01/02: التحويل إجراء مدير (convert=managerProcedure)، لكن تخويل التجاوز يُقيَّد
        // بسقف الخصم الصريح للمدير المحوِّل عبر priceApprovedBy ما لم يكن مالكاً نشطاً.
        priceOverrideApproved: true,
        priceApprovedBy: converterAuthority ? actor.userId : undefined,
        attributeToUserId: q.createdBy != null ? Number(q.createdBy) : undefined,
    };
      let committedSaleInput: Parameters<typeof createSaleInTx>[1] = saleInput;
      let sale: Awaited<ReturnType<typeof createSaleInTx>>;
      if (multiLegs) {
        const lockedAttemptChannelByIdx = new Map<
          number,
          "POS" | "PRINT_POS" | "SALES_COLLECTION"
        >();
        const resolvedLegs: Array<{
          amount: string;
          method: PaymentMethod;
          reference: string | null;
        }> = [];
        for (let idx = 0; idx < multiLegs.length; idx++) {
          const leg = multiLegs[idx]!;
          if (leg.method !== "CASH") {
            const [attemptPreview] = await tx
              .select({ channel: externalPaymentAttempts.channel })
              .from(externalPaymentAttempts)
              .where(
                eq(
                  externalPaymentAttempts.id,
                  Number(leg.externalPaymentAttemptId),
                ),
              )
              .limit(1);
            const targetChannel =
              attemptPreview?.channel === "POS" ||
              attemptPreview?.channel === "PRINT_POS"
                ? attemptPreview.channel
                : "SALES_COLLECTION";
            const lockedAttempt = await lockConfirmedExternalPaymentAttempt(
              tx,
              {
                branchId: Number(q.branchId),
                channel: targetChannel,
                method: leg.method,
                amount: leg.amount,
                attemptId: leg.externalPaymentAttemptId,
                deviceId: leg.externalPaymentDeviceId,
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
        committedSaleInput = {
          ...saleInput,
          payment: null,
          payments: resolvedLegs,
        };
        sale = await createSaleInTx(tx, committedSaleInput, actor);
        if (lockedAttemptChannelByIdx.size > 0) {
          const createdReceiptIds =
            sale.createdReceiptIds ??
            (sale.createdReceiptId != null ? [sale.createdReceiptId] : []);
          const createdReceipts = createdReceiptIds.length
            ? await tx
                .select()
                .from(receipts)
                .where(inArray(receipts.id, createdReceiptIds))
            : [];
          const usedReceiptIds = new Set<number>();
          for (const [idx, targetChannel] of Array.from(
            lockedAttemptChannelByIdx.entries(),
          )) {
            const leg = multiLegs[idx]!;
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
                message:
                  "لم يُنشأ إيصال مطابق لمحاولة الدفع — تراجع تحويل العرض بالكامل",
              });
            }
            usedReceiptIds.add(Number(match.id));
            await consumeExternalReceiptAllocationsTx(
              tx,
              {
                branchId: Number(q.branchId),
                channel: targetChannel,
                method: leg.method,
                amount: leg.amount,
                attemptId: leg.externalPaymentAttemptId,
                deviceId: leg.externalPaymentDeviceId,
              },
              [Number(match.id)],
              actor,
            );
          }
        }
      } else {
        sale =
          input.payment && input.payment.method !== "CASH"
            ? await consumeConfirmedExternalPaymentAttemptTx(
                tx,
                {
                  branchId: Number(q.branchId),
                  channel: "SALES_COLLECTION",
                  method: input.payment.method,
                  amount: input.payment.amount,
                  attemptId: input.payment.externalPaymentAttemptId,
                  deviceId: input.payment.externalPaymentDeviceId,
                },
                actor,
                async (attempt) => {
                  committedSaleInput = {
                    ...saleInput,
                    payment: {
                      amount: input.payment!.amount,
                      method: input.payment!.method,
                      reference: attempt.externalReference,
                    },
                  };
                  const created = await createSaleInTx(
                    tx,
                    committedSaleInput,
                    actor,
                  );
                  const receipt = (
                    await tx
                      .select({
                        id: receipts.id,
                        amount: receipts.amount,
                        paymentMethod: receipts.paymentMethod,
                        referenceNumber: receipts.referenceNumber,
                      })
                      .from(receipts)
                      .where(
                        and(
                          eq(receipts.invoiceId, created.invoiceId),
                          eq(receipts.direction, "IN"),
                          eq(receipts.paymentMethod, input.payment!.method),
                        ),
                      )
                      .orderBy(desc(receipts.id))
                      .limit(1)
                  )[0];
                  if (
                    !receipt ||
                    !money(receipt.amount).eq(money(input.payment!.amount)) ||
                    (receipt.referenceNumber?.trim() || null) !==
                      attempt.externalReference.trim()
                  ) {
                    throw new TRPCError({
                      code: "INTERNAL_SERVER_ERROR",
                      message:
                        "لم يُنشأ إيصال مطابق لمحاولة الدفع — تراجع تحويل العرض بالكامل",
                    });
                  }
                  return {
                    invoiceId: created.invoiceId,
                    receiptId: Number(receipt.id),
                    value: created,
                  };
                },
              )
            : await createSaleInTx(tx, committedSaleInput, actor);
      }

      await tx
        .update(quotations)
    .set({ status: "CONVERTED", convertedInvoiceId: sale.invoiceId })
    .where(eq(quotations.id, input.quotationId));
      await recordIdempotencyKey(
        tx,
        "quotation.convert",
        String(input.quotationId),
        sale.invoiceId,
        conversionHash,
      );

      return {
        result: {
          quotationId: input.quotationId, invoiceId: sale.invoiceId, invoiceNumber: sale.invoiceNumber, status: sale.status, alreadyConverted: false as const,
        },
        notification: { input: committedSaleInput, result: sale },
      };
},
    { gate: "FINANCIAL_WRITER" },
  );

  // أثر خارجي بعد commit حصراً؛ فشله لا يرجع فاتورة/مخزوناً التزما بالفعل.
  if (outcome.notification) {
    try {
      await notifySaleCustomerAfterCommit(
        outcome.notification.input,
        outcome.notification.result,
      );
    } catch {
      // createSale العام يتعامل مع الإشعار بالطريقة نفسها: البيع حقيقة مالية لا تُسقَط بفشل الرسالة.
    }
  }
  return outcome.result;
}

/* ============================ قراءة ============================ */

export interface ListQuotationsInput {
  limit?: number;
  /** فترة على createdAt (YYYY-MM-DD) — «إلى» شاملاً عبر نصف مفتوح [from, to+يوم). */
  from?: string;
  to?: string;
  status?: "DRAFT" | "SENT" | "ACCEPTED" | "REJECTED" | "CONVERTED" | "EXPIRED";
  /** عزل الفرع (تدقيق ١٤/٦/٢٦): غير المرتفعين يُجبَرون على فرعهم. */
  branchId?: number | null;
  /** بحث نصّي خادمي: رقم العرض/اسم العميل/الملاحظات. */
  q?: string;
}


export async function listQuotations(input: ListQuotationsInput = {}) {
  const db = getDb();
  if (!db) return [];
  const conds = [];
  // نصف مفتوح [from, to+يوم) بمنتصف ليلٍ محلي (Date("YYYY-MM-DD") = UTC ⇒ انزياح +03:00).
  if (input.from) conds.push(gte(quotations.createdAt, localDayStart(input.from)));
  if (input.to) conds.push(lt(quotations.createdAt, localNextDayStart(input.to)));
  if (input.status) conds.push(eq(quotations.status, input.status));
  if (input.branchId != null) conds.push(eq(quotations.branchId, input.branchId));
  // بحث نصّي آمن (escLike + ESCAPE '!'): رقم العرض/اسم العميل/الملاحظات.
  if (input.q) {
    const pat = `%${escLike(input.q.trim())}%`;
    conds.push(
      or(
        sql`${quotations.quoteNumber} LIKE ${pat} ESCAPE '!'`,
        sql`${customers.name} LIKE ${pat} ESCAPE '!'`,
        sql`${quotations.notes} LIKE ${pat} ESCAPE '!'`,
      ) as any,
    );
  }
  return db
    .select({
      id: quotations.id,
      quoteNumber: quotations.quoteNumber,
      quoteDate: quotations.quoteDate,
      validUntil: quotations.validUntil,
      total: quotations.total,
      status: quotations.status,
      convertedInvoiceId: quotations.convertedInvoiceId,
      customerName: customers.name,
    })
    .from(quotations)
    .leftJoin(customers, eq(quotations.customerId, customers.id))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(quotations.id))
    .limit(input.limit ?? 100);
}

export async function getQuotation(quotationId: number) {
  const db = getDb();
  if (!db) return null;
  const q = (
    await db
      .select({
        id: quotations.id,
        quoteNumber: quotations.quoteNumber,
        branchId: quotations.branchId,
          customerId: quotations.customerId,
          customerName: customers.name,
          customerPhone: customers.phone,
        priceTier: quotations.priceTier,
        quoteDate: quotations.quoteDate,
        validUntil: quotations.validUntil,
        subtotal: quotations.subtotal,
        taxAmount: quotations.taxAmount,
        taxRatePercent: quotations.taxRatePercent,
        discountAmount: quotations.discountAmount,
        total: quotations.total,
        status: quotations.status,
        convertedInvoiceId: quotations.convertedInvoiceId,
        notes: quotations.notes,
      })
      .from(quotations)
      .leftJoin(customers, eq(quotations.customerId, customers.id))
      .where(eq(quotations.id, quotationId))
      .limit(1)
  )[0];
  if (!q) return null;
  const items = await db
    .select({
      id: quotationItems.id,
      variantId: quotationItems.variantId,
      productId: productVariants.productId,
      productUnitId: quotationItems.productUnitId,
      quantity: quotationItems.quantity,
      baseQuantity: quotationItems.baseQuantity,
      unitPrice: quotationItems.unitPrice,
      catalogUnitPrice: quotationItems.catalogUnitPrice,
      referenceUnitPrice: quotationItems.referenceUnitPrice,
      priceSource: quotationItems.priceSource,
      discountAmount: quotationItems.discountAmount,
      total: quotationItems.total,
      productName: products.name,
      sku: productVariants.sku,
      variantName: productVariants.variantName,
      color: productVariants.color,
      size: productVariants.size,
      colorHex: productVariants.colorHex,
      variantKind: productVariants.variantKind,
      costBase: productVariants.costPrice,
      unitName: productUnits.unitName,
      conversionFactor: productUnits.conversionFactor,
      barcode: productUnits.barcode,
    })
    .from(quotationItems)
    .leftJoin(productVariants, eq(quotationItems.variantId, productVariants.id))
    .leftJoin(products, eq(productVariants.productId, products.id))
    .leftJoin(productUnits, eq(quotationItems.productUnitId, productUnits.id))
    .where(eq(quotationItems.quotationId, quotationId));
  return {
    ...q,
    // لا نعيد حل العقد الحالي هنا: هذان الحقلان لقطة نيّة السطر وقت آخر حفظ.
    // NULL يعني سطر legacy ملتبس، فيتعامل معه العميل fail-safe كتجاوز صريح.
    items,
  };
}

/**
 * تمديد تاريخ صلاحية عرض سعر غير محوّل (`SENT` / `ACCEPTED` / `EXPIRED`) دون المساس ببنوده وأسعاره.
 * يزيل الباب المغلق عن العروض المقبولة التي تجاوزت `validUntil` قبل تحويلها إلى فاتورة.
 */
export async function extendQuotationValidity(
  quotationId: number,
  validUntil: string,
  actor: Actor & { role?: string },
  reason?: string | null,
) {
  const normalizedDate = validUntil.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ الصلاحية الجديد غير صالح",
        why: "يجب أن يكون التاريخ بصيغة YYYY-MM-DD",
        doThis: "اختر تاريخ صلاحية صالحاً من التقويم ثم أعد المحاولة",
      }),
    });
  }
  const parsed = new Date(`${normalizedDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== normalizedDate) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ الصلاحية غير موجود في التقويم",
        why: `القيمة «${normalizedDate}» لا تمثل يوماً صالحاً`,
        doThis: "اختر تاريخاً صحيحاً ثم أعد المحاولة",
      }),
    });
  }
  if (normalizedDate < toDateStr()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا يمكن التمديد إلى تاريخ منتهٍ",
        why: `التاريخ المطلوب (${normalizedDate}) يسبق تاريخ اليوم (${toDateStr()})`,
        doThis: "اختر تاريخ اليوم أو تاريخاً مستقبلياً لتمديد صلاحية العرض",
      }),
    });
  }
  return withTx(async (tx) => {
    const q = (
      await tx
        .select()
        .from(quotations)
        .where(eq(quotations.id, quotationId))
        .for("update")
        .limit(1)
    )[0];
    if (!q) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تمديد صلاحية عرض السعر",
          why: "عرض السعر غير موجود أو محذوف",
          doThis: "أعد تحميل قائمة عروض الأسعار واختر عرضاً قائماً",
        }),
      });
    }
    assertQuotationBranchStrict(q, actor);
    if (q.status === "CONVERTED" || q.convertedInvoiceId != null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تمديد صلاحية عرض سعر محوّل",
          why: "العرض تحوّل بالفعل إلى فاتورة بيع ولا يجوز تعديل صلاحيته",
          doThis: "افتح الفاتورة المرتبطة أو أنشئ عرض سعر جديداً",
        }),
      });
    }
    if (q.status === "REJECTED") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تمديد صلاحية عرض سعر مرفوض",
          why: "العرض مرفوض ولا يمكن تمديد صلاحيته مباشرة",
          doThis: "أنشئ عرض سعر جديداً بأسعار اليوم",
        }),
      });
    }
    const previousValidUntil = q.validUntil ? toDateStr(new Date(q.validUntil as string | Date)) : null;
    const previousStatus = q.status;
    // العرض الذي أُشير إليه كـ EXPIRED يعود إلى SENT عند تمديده ليتمكن العميل من قبوله ثم تحويله؛
    // أما العرض ACCEPTED أو SENT أو DRAFT فيحتفظ بحالته كما هي مع تحديث تاريخ الصلاحية.
    const nextStatus = q.status === "EXPIRED" ? "SENT" : q.status;
    const trimmedReason = reason?.trim();
    const noteLine = `[تمديد الصلاحية حتى ${normalizedDate}${trimmedReason ? `: ${trimmedReason}` : ""}]`;
    const mergedNotes = [q.notes?.trim(), noteLine].filter(Boolean).join("\n").slice(0, 5000);
    await tx
      .update(quotations)
      .set({
        validUntil: parsed,
        status: nextStatus,
        notes: mergedNotes,
      })
      .where(eq(quotations.id, quotationId));
    return {
      quotationId,
      previousValidUntil,
      validUntil: normalizedDate,
      previousStatus,
      status: nextStatus,
    };
  }, { gate: "NONE" });
}
