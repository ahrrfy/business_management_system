/**
 * شبكة بطاقات نقطة البيع (ش٥) — القراءة الوحيدة المتاحة للكاشير على هذه الوحدة.
 *
 * **عقد أمنيّ صارم (§٨.٢ من وثيقة التصميم):** المخرَج **لا يحمل** تكلفة ولا حصة مزوّد ولا هامش
 * ولا رصيد محفظة ولا نمط تسوية. هذا حجبٌ في طبقة الاستعلام نفسه (لا CSS ولا تصفية عميل):
 * الحقول ببساطة لا تُقرأ من القاعدة، فلا تصل الشبكة أصلاً.
 *
 * الفرع يُفرَض خادمياً، والبطاقة غير المسموح بيعها في هذا الفرع لا تُعاد إطلاقاً.
 */
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  branches,
  customers,
  digitalCurrentPrices,
  digitalOfferingBranches,
  digitalOfferings,
  digitalPriceVersions,
  digitalProviders,
  digitalSaleIntentItems,
  digitalWallets,
  products,
  productUnits,
  productVariants,
  suppliers,
} from "../../../drizzle/schema";
import { normalizeDigitalSaleReference } from "../../../shared/digitalSale";
import { appErrorMessage } from "../../../shared/errors";
import type { DB } from "../../db";
import { getCustomerInTransitCodExposure } from "../delivery/inTransitCodExposure";
import { money, round2, sumMoney, toDbMoney } from "../money";
import { requireDb as requireServiceDb } from "../tx";
import { resolveDigitalOfferingImages } from "./imageHelpers";

export type CardCategory = "FAVORITES" | "TELECOM" | "GLOBAL" | "EDUCATIONAL" | "ALL";

/** «جاهز» = سعرٌ نافذ غير منتهٍ. ما عداه لا يُباع (الحارس النهائيّ خادميّ في prepare/finalize). */
export type CardAvailability = "READY" | "STALE_PRICE" | "NO_PRICE";
export type CardReferencePolicy = "REQUIRED" | "OPTIONAL" | "NONE";

export interface PosCard {
  offeringId: number;
  productId: number;
  variantId: number;
  productUnitId: number;
  name: string;
  providerId: number;
  providerName: string;
  offeringType: string;
  requiresStudentData: boolean;
  subscriptionDurationDays: number | null;
  faceValue: string | null;
  sellPrice: string | null;
  priceVersionId: number | null;
  imageUrl: string | null;
  cardColorToken: string | null;
  isFavorite: boolean;
  displayOrder: number;
  availability: CardAvailability;
  referencePolicy: CardReferencePolicy;
  walletAvailable: boolean;
  available: boolean;
  unavailableReason: string | null;
}

const CATEGORY_TO_TYPE: Record<Exclude<CardCategory, "FAVORITES" | "ALL">, string> = {
  TELECOM: "TELECOM_CARD",
  GLOBAL: "GLOBAL_CARD",
  EDUCATIONAL: "EDUCATIONAL_SUBSCRIPTION",
};

/** تطبيع خفيف للبحث العربي (همزات/تاء مربوطة/تشكيل/تطويل/أرقام عربية وفارسية). */
function norm(s: string): string {
  return s
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function walletIssueReason(issue: string | null | undefined): string | null {
  if (!issue) return null;
  if (issue === "NO_WALLET" || issue === "WALLET_MISMATCH") return "لا توجد محفظة مهيّأة للفرع";
  if (issue === "WALLET_INACTIVE") return "المحفظة معطّلة";
  if (issue === "INSUFFICIENT_BALANCE") return "رصيد المحفظة غير كافٍ";
  return "المحفظة غير متاحة";
}

export async function listCards(
  db: DB,
  input: { branchId: number; category?: CardCategory; providerId?: number; q?: string; now?: Date },
): Promise<PosCard[]> {
  const [branch] = await db
    .select({ id: branches.id, isActive: branches.isActive })
    .from(branches)
    .where(eq(branches.id, input.branchId))
    .limit(1);
  if (!branch || branch.isActive !== true) return [];

  const conds = [
    eq(digitalOfferingBranches.branchId, input.branchId),
    eq(digitalOfferingBranches.isActive, true),
    eq(branches.isActive, true),
    eq(digitalOfferings.isActive, true),
    eq(digitalProviders.isActive, true),
    eq(products.isActive, true),
    eq(products.productType, "DIGITAL_CARD"),
    eq(products.isService, true),
    eq(products.isBundle, false),
    eq(products.isConsignment, false),
    eq(productVariants.isActive, true),
    eq(productUnits.isActive, true),
    eq(productUnits.isBaseUnit, true),
  ];
  if (input.providerId != null) conds.push(eq(digitalOfferings.providerId, input.providerId));
  if (input.category && input.category !== "ALL" && input.category !== "FAVORITES") {
    conds.push(eq(digitalOfferings.offeringType, CATEGORY_TO_TYPE[input.category] as never));
  }
  if (input.category === "FAVORITES") conds.push(eq(digitalOfferingBranches.isFavorite, true));

  const rows = await db
    .select({
      offeringId: digitalOfferings.id,
      productId: digitalOfferings.productId,
      variantId: digitalOfferings.variantId,
      productUnitId: digitalOfferings.productUnitId,
      name: products.name,
      providerId: digitalOfferings.providerId,
      providerName: suppliers.name,
      offeringType: digitalOfferings.offeringType,
      requiresStudentData: digitalOfferings.requiresStudentData,
      subscriptionDurationDays: digitalOfferings.subscriptionDurationDays,
      faceValue: digitalOfferings.faceValue,
      cardColorToken: digitalOfferings.cardColorToken,
      priceValidityHours: digitalOfferings.priceValidityHours,
      isFavorite: digitalOfferingBranches.isFavorite,
      displayOrder: digitalOfferingBranches.displayOrder,
      // السعر فقط — لا providerShare ولا marginAmount (حجبٌ في الاستعلام لا في العرض).
      sellPrice: digitalPriceVersions.sellPrice,
      priceVersionId: digitalPriceVersions.id,
      validFrom: digitalPriceVersions.validFrom,
      validUntil: digitalPriceVersions.validUntil,
      offeringImageUrl: digitalOfferings.imageUrl,
      providerLogoUrl: digitalProviders.logoUrl,
      referencePolicy: digitalProviders.referencePolicy,
      // اشتقاق الجاهزية المالية في طبقة SQL دون إخراج providerShare أو currentBalance إلى الذاكرة.
      walletIssue: sql<string | null>`CASE
        WHEN ${digitalProviders.settlementMode} <> 'PREPAID' THEN NULL
        WHEN ${digitalOfferingBranches.walletId} IS NULL OR ${digitalWallets.id} IS NULL THEN 'NO_WALLET'
        WHEN ${digitalWallets.providerId} <> ${digitalProviders.id} OR ${digitalWallets.branchId} <> ${digitalOfferingBranches.branchId} THEN 'WALLET_MISMATCH'
        WHEN ${digitalWallets.isActive} <> 1 THEN 'WALLET_INACTIVE'
        WHEN ${digitalPriceVersions.id} IS NOT NULL AND (${digitalWallets.currentBalance} - ${digitalWallets.reservedBalance}) < ${digitalPriceVersions.providerShare} THEN 'INSUFFICIENT_BALANCE'
        ELSE NULL
      END`,
    })
    .from(digitalOfferings)
    .innerJoin(digitalOfferingBranches, eq(digitalOfferingBranches.offeringId, digitalOfferings.id))
    .innerJoin(branches, eq(digitalOfferingBranches.branchId, branches.id))
    .innerJoin(digitalProviders, eq(digitalOfferings.providerId, digitalProviders.id))
    .innerJoin(suppliers, eq(digitalProviders.supplierId, suppliers.id))
    .innerJoin(products, eq(digitalOfferings.productId, products.id))
    .innerJoin(
      productVariants,
      and(
        eq(digitalOfferings.variantId, productVariants.id),
        eq(productVariants.productId, products.id),
      ),
    )
    .innerJoin(
      productUnits,
      and(
        eq(digitalOfferings.productUnitId, productUnits.id),
        eq(productUnits.variantId, productVariants.id),
      ),
    )
    .leftJoin(
      digitalCurrentPrices,
      and(
        eq(digitalCurrentPrices.offeringId, digitalOfferings.id),
        eq(digitalCurrentPrices.branchId, input.branchId),
      ),
    )
    .leftJoin(digitalPriceVersions, eq(digitalCurrentPrices.priceVersionId, digitalPriceVersions.id))
    .leftJoin(digitalWallets, eq(digitalOfferingBranches.walletId, digitalWallets.id))
    .where(and(...conds))
    .orderBy(digitalOfferingBranches.displayOrder, digitalOfferings.id);

  const now = input.now ?? new Date();
  const tokens = input.q?.trim() ? norm(input.q).split(" ").filter(Boolean) : [];

  const cards: PosCard[] = [];
  for (const r of rows) {
    if (tokens.length > 0) {
      const haystack = `${norm(r.name)} ${norm(r.providerName)}`;
      if (!tokens.every((t) => haystack.includes(t))) continue;
    }

    let availability: CardAvailability;
    if (r.priceVersionId == null || r.sellPrice == null) {
      availability = "NO_PRICE";
    } else if (r.validUntil != null) {
      // نسخة أُغلق سريانها بنشرٍ لاحق لم يشملها (بطاقة عُطِّلت مؤقّتاً ثم أُعيدت) ⇒ آخر سعر معروف، منتهٍ.
      availability = "STALE_PRICE";
    } else if (r.priceValidityHours != null && r.validFrom != null) {
      const ageHours = (now.getTime() - new Date(r.validFrom).getTime()) / 3_600_000;
      availability = ageHours > r.priceValidityHours ? "STALE_PRICE" : "READY";
    } else {
      availability = "READY";
    }

    const walletAvailable = !r.walletIssue;
    const unavailableReason =
      availability === "NO_PRICE"
        ? "لا سعر منشور"
        : availability === "STALE_PRICE"
          ? "السعر يحتاج تحديثاً"
          : walletIssueReason(r.walletIssue);
    const rawPolicy = r.referencePolicy;
    const referencePolicy: CardReferencePolicy =
      rawPolicy === "OPTIONAL" || rawPolicy === "NONE" ? rawPolicy : "REQUIRED";

    cards.push({
      offeringId: Number(r.offeringId),
      productId: Number(r.productId),
      variantId: Number(r.variantId),
      productUnitId: Number(r.productUnitId),
      name: r.name,
      providerId: Number(r.providerId),
      providerName: r.providerName,
      offeringType: r.offeringType,
      requiresStudentData: r.requiresStudentData,
      subscriptionDurationDays: r.subscriptionDurationDays,
      faceValue: r.faceValue,
      sellPrice: r.sellPrice,
      priceVersionId: r.priceVersionId != null ? Number(r.priceVersionId) : null,
      imageUrl: resolveDigitalOfferingImages(
        Number(r.offeringId),
        r.offeringImageUrl,
        r.providerLogoUrl,
      ).effectiveImageUrl,
      cardColorToken: r.cardColorToken,
      isFavorite: r.isFavorite,
      displayOrder: r.displayOrder,
      availability,
      referencePolicy,
      walletAvailable,
      available: availability === "READY" && walletAvailable,
      unavailableReason,
    });
  }
  return cards;
}

/**
 * تأكيد سعر بطاقة قبل إضافتها للسلة — الخادم مصدر السعر الوحيد.
 * يمرّ بنفس منطق `listCards` (لا نسخة ثانية من اشتقاق الجاهزية) ويرفض غير الجاهزة،
 * فلا يدخل السلةَ سطرٌ بسعرٍ منتهٍ أو غير منشور.
 */
export async function confirmCard(
  db: DB,
  input: { branchId: number; offeringId: number },
): Promise<PosCard & { sellPrice: string; priceVersionId: number }> {
  const cards = await listCards(db, { branchId: input.branchId, category: "ALL" });
  const card = cards.find((c) => c.offeringId === input.offeringId);
  if (!card) {
    throw new TRPCError({ code: "NOT_FOUND", message: "البطاقة غير متاحة في هذا الفرع" });
  }
  if (card.availability === "NO_PRICE" || card.sellPrice == null || card.priceVersionId == null) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `«${card.name}» بلا سعر منشور لهذا الفرع — انشر سعر اليوم قبل البيع`,
    });
  }
  if (card.availability === "STALE_PRICE") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `سعر «${card.name}» انتهت صلاحيته — يحتاج تحديثاً من شاشة أسعار اليوم`,
    });
  }
  return { ...card, sellPrice: card.sellPrice, priceVersionId: card.priceVersionId };
}

/**
 * يمنع إعادة استعمال رقمٍ حُفظ سابقاً لدى المزوّد نفسه قبل إدخاله للسلة.
 * هذا فحصٌ داخليّ في قاعدة بياناتنا فقط؛ لا يوجد أي اتصال أو تحقق لدى المزوّد.
 * القيد الفريد داخل `prepare` يبقى الحارس النهائي ضد سباق نافذتين متزامنتين.
 */
export async function assertReferenceAvailable(
  db: DB,
  input: { branchId: number; offeringId: number; providerReference: string },
): Promise<{ providerReference: string }> {
  const card = await confirmCard(db, { branchId: input.branchId, offeringId: input.offeringId });
  if (card.referencePolicy === "NONE") {
    return { providerReference: "" };
  }
  const providerReference = normalizeDigitalSaleReference(input.providerReference);
  if (!providerReference) {
    if (card.referencePolicy === "OPTIONAL") {
      return { providerReference: "" };
    }
    throw new TRPCError({ code: "BAD_REQUEST", message: "أدخل رقم العملية أو رقم الاشتراك قبل الإضافة للسلة" });
  }
  if (providerReference.length > 120) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الرقم المرجعي أطول من الحد المسموح" });
  }

  const [used] = await db
    .select({ id: digitalSaleIntentItems.id })
    .from(digitalSaleIntentItems)
    .where(and(
      eq(digitalSaleIntentItems.providerId, card.providerId),
      eq(digitalSaleIntentItems.providerReference, providerReference),
    ))
    .limit(1);
  if (used) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "هذا الرقم محفوظ لعملية سابقة لدى المزوّد نفسه — طابقه مع جهاز المزوّد",
    });
  }
  return { providerReference };
}

/**
 * فحص قراءة مسبق (قبل سحب البطاقة المصرفية أو بدء الإعداد) يمنع احتجاز دفعة بطاقة
 * حين تكون محفظة المزوّد فارغة/معطّلة أو المرجع مكرراً أو سقف ائتمان العميل متجاوزاً.
 * لا يُخرج أي رقم تكلفة أو رصيد محفظة في رسائله حفاظاً على عقد سرّية التكلفة (§٨.٢).
 */
export async function preflightSale(
  db: DB,
  input: {
    branchId: number;
    paymentMethod: "CASH" | "CARD" | "CREDIT";
    customerId?: number | null;
    expectedTotal?: string | null;
    hasCreditOverride?: boolean;
    lines: Array<{
      offeringId: number;
      priceVersionId: number;
      expectedSellPrice: string;
      providerReference?: string | null;
      providerBasketKey?: string | null;
    }>;
  },
): Promise<{ ok: true; digitalSellTotal: string }> {
  if (!input.lines.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا توجد بطاقات رقمية في السلة",
        why: "أُرسل طلب فحص مسبق دون أي بطاقة أو اشتراك رقمي",
        doThis: "أضف بطاقة رقمية أو اشتراكاً إلى السلة أولاً ثم أعد المحاولة",
      }),
    });
  }
  const offeringIds = Array.from(new Set(input.lines.map((l) => l.offeringId)));
  const rows = await db
    .select({
      offeringId: digitalOfferings.id,
      name: products.name,
      isActive: digitalOfferings.isActive,
      providerId: digitalOfferings.providerId,
      providerActive: digitalProviders.isActive,
      settlementMode: digitalProviders.settlementMode,
      referencePolicy: digitalProviders.referencePolicy,
      branchActive: digitalOfferingBranches.isActive,
      catalogBranchActive: branches.isActive,
      walletId: digitalOfferingBranches.walletId,
      walletName: digitalWallets.name,
      walletActive: digitalWallets.isActive,
      walletProviderId: digitalWallets.providerId,
      walletBranchId: digitalWallets.branchId,
      walletBalance: digitalWallets.currentBalance,
      walletReserved: digitalWallets.reservedBalance,
      currentVersionId: digitalCurrentPrices.priceVersionId,
      sellPrice: digitalPriceVersions.sellPrice,
      providerShare: digitalPriceVersions.providerShare,
      validFrom: digitalPriceVersions.validFrom,
      validUntil: digitalPriceVersions.validUntil,
      priceValidityHours: digitalOfferings.priceValidityHours,
    })
    .from(digitalOfferings)
    .innerJoin(products, eq(digitalOfferings.productId, products.id))
    .innerJoin(digitalProviders, eq(digitalOfferings.providerId, digitalProviders.id))
    .innerJoin(
      digitalOfferingBranches,
      and(
        eq(digitalOfferingBranches.offeringId, digitalOfferings.id),
        eq(digitalOfferingBranches.branchId, input.branchId),
      ),
    )
    .innerJoin(branches, eq(digitalOfferingBranches.branchId, branches.id))
    .leftJoin(
      digitalCurrentPrices,
      and(
        eq(digitalCurrentPrices.offeringId, digitalOfferings.id),
        eq(digitalCurrentPrices.branchId, input.branchId),
      ),
    )
    .leftJoin(digitalPriceVersions, eq(digitalCurrentPrices.priceVersionId, digitalPriceVersions.id))
    .leftJoin(digitalWallets, eq(digitalOfferingBranches.walletId, digitalWallets.id))
    .where(inArray(digitalOfferings.id, offeringIds));

  const byOffering = new Map(rows.map((r) => [Number(r.offeringId), r]));
  const needByWallet = new Map<number, { name: string; available: ReturnType<typeof money>; shares: string[] }>();
  const seenBaskets = new Set<string>();
  const seenRefs = new Map<string, { providerId: number; ref: string }>();
  const sellPrices: string[] = [];

  for (const line of input.lines) {
    const r = byOffering.get(line.offeringId);
    if (!r) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "البطاقة غير متاحة في هذا الفرع",
          why: `تعذّر العثور على البطاقة #${line.offeringId} ضمن كتالوج الفرع الحالي`,
          doThis: "أزل البطاقة من السلة وأعد اختيارها من قائمة بطاقات الفرع الفعّالة",
        }),
      });
    }
    if (!r.isActive || !r.providerActive || !r.branchActive || !r.catalogBranchActive) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `«${r.name}» لم تعد متاحة للبيع`,
          why: "البطاقة أو المزوّد أو الفرع المرتبط بها عُطِّل قبل إتمام الدفع",
          doThis: "أزل البطاقة المعطّلة من السلة قبل تحصيل المبلغ من العميل",
        }),
      });
    }
    if (r.currentVersionId == null || r.sellPrice == null || r.providerShare == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `«${r.name}» بلا سعر منشور`,
          why: "لا يوجد سعر بيع نافذ منشور لهذه البطاقة في هذا الفرع",
          doThis: "اطلب من المدير نشر سعر اليوم للبطاقة قبل البيع",
        }),
      });
    }
    if (Number(r.currentVersionId) !== line.priceVersionId || !money(line.expectedSellPrice).eq(money(r.sellPrice))) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `تغيّر سعر «${r.name}»`,
          why: "نُشر سعر جديد للبطاقة بعد إضافتها إلى السلة",
          doThis: "احذف البطاقة من السلة وأعد إضافتها بالسعر المحدّث قبل الدفع",
        }),
      });
    }
    if (r.validUntil != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `انتهى سريان سعر «${r.name}»`,
          why: "نسخة تسعير البطاقة المحفوظة في السلة انتهت صلاحيتها",
          doThis: "حدّث السلة أو اطلب نشر أسعار اليوم من الإدارة قبل الدفع",
        }),
      });
    }
    if (r.priceValidityHours != null && r.validFrom != null) {
      const ageHours = (Date.now() - new Date(r.validFrom).getTime()) / 3_600_000;
      if (ageHours > r.priceValidityHours) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `سعر «${r.name}» يحتاج تحديثاً`,
            why: "تجاوز السعر المنشور مدة صلاحية التسعير المحدّدة للبطاقة",
            doThis: "اطلب تحديث أسعار اليوم من شاشة التسعير قبل تحصيل المبلغ",
          }),
        });
      }
    }
    sellPrices.push(r.sellPrice);

    const policy = r.referencePolicy ?? "REQUIRED";
    const rawRef = policy === "NONE" ? "" : normalizeDigitalSaleReference(line.providerReference ?? "");
    if (policy === "REQUIRED" && !rawRef) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `رقم العملية أو الاشتراك مطلوب للبطاقة «${r.name}»`,
          why: "سياسة المزوّد تلزم بتسجيل الرقم المرجعي للعملية قبل الدفع",
          doThis: "أدخل رقم العملية في سلة المزوّد ثم أعد المتابعة للدفع",
        }),
      });
    }
    const basketKey = line.providerBasketKey?.trim().toLowerCase() ?? null;
    const isFirstInBasket = basketKey == null || !seenBaskets.has(basketKey);
    if (basketKey != null) seenBaskets.add(basketKey);
    if (isFirstInBasket && rawRef) {
      const refKey = `${Number(r.providerId)}:${rawRef.toLocaleLowerCase("en")}`;
      if (seenRefs.has(refKey)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "رقم العملية مكرّر داخل السلة",
            why: `المرجع «${rawRef}» تكرّر لأكثر من سلة لدى المزوّد ذاته`,
            doThis: "راجع أرقام العمليات في السلة وتأكد من تفرّد كل عملية قبل الدفع",
          }),
        });
      }
      seenRefs.set(refKey, { providerId: Number(r.providerId), ref: rawRef });
    }

    if (r.settlementMode === "PREPAID") {
      if (
        r.walletId == null ||
        r.walletProviderId == null ||
        Number(r.walletProviderId) !== Number(r.providerId) ||
        Number(r.walletBranchId) !== input.branchId
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `«${r.name}» بلا محفظة مهيّأة لهذا الفرع`,
            why: "لم تُربط محفظة جهاز فعّالة بالمزوّد في هذا الفرع",
            doThis: "اطلب من مدير الفرع ربط محفظة المزوّد قبل سحب مبلغ من العميل",
          }),
        });
      }
      if (!r.walletActive) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `محفظة المزوّد للبطاقة «${r.name}» معطّلة حالياً`,
            why: "المحفظة المرتبطة بالبطاقة في حالة تعطيل ولا تقبل إصدار بطاقات",
            doThis: "لا تسحب مبلغ البطاقة المصرفية وراجع مدير الفرع لتفعيل المحفظة",
          }),
        });
      }
      const wId = Number(r.walletId);
      const entry = needByWallet.get(wId) ?? {
        name: r.walletName ?? "محفظة المزوّد",
        available: money(r.walletBalance ?? "0").minus(money(r.walletReserved ?? "0")),
        shares: [],
      };
      entry.shares.push(r.providerShare);
      needByWallet.set(wId, entry);
    }
  }

  for (const [, entry] of Array.from(needByWallet.entries())) {
    const required = sumMoney(entry.shares);
    if (entry.available.lt(required)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `رصيد «${entry.name}» لا يكفي لإصدار البطاقات المختارة`,
          why: "الرصيد المتاح في محفظة جهاز المزوّد أقل من المطلوب لهذه السلة",
          doThis: "اشحن محفظة المزوّد أولاً أو قلّل عدد البطاقات قبل سحب مبلغ من البطاقة المصرفية",
        }),
      });
    }
  }

  for (const { providerId, ref } of Array.from(seenRefs.values())) {
    const [used] = await db
      .select({ id: digitalSaleIntentItems.id })
      .from(digitalSaleIntentItems)
      .where(
        and(
          eq(digitalSaleIntentItems.providerId, providerId),
          eq(digitalSaleIntentItems.providerReference, ref),
        ),
      )
      .limit(1);
    if (used) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "الرقم المرجعي مستخدم مسبقاً",
          why: `الرقم المرجعي «${ref}» مسجّل في عملية سابقة لدى المزوّد نفسه`,
          doThis: "تحقق من رقم العملية على جهاز المزوّد وأدخل الرقم الصحيح قبل الدفع",
        }),
      });
    }
  }

  const digitalSellTotal = toDbMoney(sumMoney(sellPrices));
  if (input.paymentMethod === "CREDIT") {
    if (!input.customerId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر البيع الآجل للبطاقات الرقمية",
          why: "البيع الآجل للكروت والاشتراكات يتطلّب اختيار عميل مسجّل",
          doThis: "اختر العميل من سجل العملاء أولاً أو غيّر طريقة الدفع إلى نقدي أو بطاقة",
        }),
      });
    }
    const [cust] = await db
      .select({
        creditLimit: customers.creditLimit,
        currentBalance: customers.currentBalance,
        isActive: customers.isActive,
        deletedAt: customers.deletedAt,
      })
      .from(customers)
      .where(eq(customers.id, input.customerId))
      .limit(1);
    if (!cust) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "العميل غير موجود",
          why: `تعذّر العثور على سجل العميل رقم ${input.customerId}`,
          doThis: "حدّث قائمة العملاء واختر عميلاً مسجّلاً فعّالاً",
        }),
      });
    }
    if (cust.deletedAt != null || cust.isActive === false) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر البيع الآجل لهذا العميل",
          why: "حساب العميل معطّل أو محذوف ولا يُسمح بفتح ذمة آجلة عليه",
          doThis: "اختر عميلاً نشطاً أو راجع الإدارة لتفعيل حساب العميل",
        }),
      });
    }
    if (!input.hasCreditOverride && cust.creditLimit != null) {
      const limit = money(cust.creditLimit);
      const addAmount = money(input.expectedTotal ?? digitalSellTotal);
      let balance = money(cust.currentBalance ?? "0");
      if (limit.isZero() && addAmount.gt(0)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "العميل نقديٌّ فقط (حدّ ائتمانه صفر)",
            why: "لم يُحدَّد سقف ائتمان آجل لهذا العميل في ملفه",
            doThis: "اطلب اعتماد مدير لتجاوز الحد أو حصّل قيمة الفاتورة نقداً أو ببطاقة",
          }),
        });
      }
      if (balance.gt(0) && round2(balance.plus(addAmount)).gt(limit)) {
        const exposureMap = await getCustomerInTransitCodExposure(db as any, [input.customerId]);
        const freshCod = money(exposureMap.get(input.customerId)?.freshInTransitCod ?? "0");
        balance = round2(balance.minus(freshCod));
        if (balance.lt(0)) balance = money(0);
      }
      if (round2(balance.plus(addAmount)).gt(limit)) {
        const available = limit.minus(balance);
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تجاوز حدّ الائتمان المسموح للعميل",
            why: `الرصيد الائتماني المتاح للعميل ${available.lte(0) ? "0.00" : available.toFixed(2)} د.ع وهو أقل من قيمة العملية`,
            doThis: "اطلب اعتماد مدير لتجاوز السقف أو حصّل الفاتورة نقداً أو ببطاقة",
          }),
        });
      }
    }
  }

  return { ok: true, digitalSellTotal };
}

export async function preflightSaleWithDb(
  input: Parameters<typeof preflightSale>[1],
): Promise<{ ok: true; digitalSellTotal: string }> {
  return preflightSale(requireServiceDb(), input);
}
