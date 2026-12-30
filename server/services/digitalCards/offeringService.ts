/**
 * CRUD for digitalOfferings + digitalOfferingBranches.
 * Auto-creates a service product (isService, productType=DIGITAL_CARD) when no productId is supplied.
 */
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import {
  digitalProviders,
  digitalOfferings,
  digitalOfferingBranches,
  digitalWallets,
  products,
  productVariants,
  productUnits,
  productPrices,
  branches,
  suppliers,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { money, toDbMoney } from "../money";
import type { Actor } from "../tx";
import { logAuditTx } from "../auditService";
import { rethrowIfTransactionFatal } from "../../lib/txFatalError";
import { appErrorMessage } from "../../../shared/errors";
import {
  normalizeAndValidateImageDataUrl,
  resolveDigitalOfferingImages,
} from "./imageHelpers";

function offeringBindingError(why: string): string {
  return appErrorMessage({
    what: "تعذّر حفظ العرض الرقمي",
    why,
    doThis: "راجع المنتج ومتغيّره ووحدته والفروع النشطة، ثم أعد الحفظ",
  });
}

/* ────────── Enum validation ────────── */
const OFFERING_TYPES = ["TELECOM_CARD", "GLOBAL_CARD", "EDUCATIONAL_SUBSCRIPTION", "OTHER"] as const;
const PRICING_MODES = ["FIXED_MARGIN", "PERCENT_MARGIN", "FIXED_PLUS_PERCENT", "FIXED_SELL_PRICE"] as const;

function assertEnum<T extends string>(val: string, allowed: readonly T[], label: string): T {
  if (!allowed.includes(val as T)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `${label} غير صالح: ${val}` });
  }
  return val as T;
}

/** العرض الرقمي لا يكون صالحاً إلا إذا بقيت سلسلة الكتالوج كلها فعّالة ومتطابقة. */
async function assertDigitalCatalogLink(
  tx: Tx,
  link: { productId: number; variantId: number; productUnitId: number },
): Promise<void> {
  const [row] = await tx
    .select({
      productId: products.id,
      productType: products.productType,
      productActive: products.isActive,
      isService: products.isService,
      isBundle: products.isBundle,
      isConsignment: products.isConsignment,
      variantId: productVariants.id,
      variantProductId: productVariants.productId,
      variantActive: productVariants.isActive,
      unitId: productUnits.id,
      unitVariantId: productUnits.variantId,
      unitActive: productUnits.isActive,
      isBaseUnit: productUnits.isBaseUnit,
    })
    .from(products)
    .innerJoin(
      productVariants,
      and(
        eq(productVariants.id, link.variantId),
        eq(productVariants.productId, products.id),
      ),
    )
    .innerJoin(
      productUnits,
      and(
        eq(productUnits.id, link.productUnitId),
        eq(productUnits.variantId, productVariants.id),
      ),
    )
    .where(eq(products.id, link.productId))
    .limit(1);
  if (!row) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: offeringBindingError("ربط المنتج والمتغيّر ووحدة العرض الرقمي غير متطابق"),
    });
  }
  if (
    row.productType !== "DIGITAL_CARD" ||
    row.isService !== true ||
    row.isBundle === true ||
    row.isConsignment === true
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: offeringBindingError("العرض الرقمي يجب أن يرتبط بمنتج خدمي من نوع DIGITAL_CARD فقط"),
    });
  }
  if (
    row.productActive !== true ||
    row.variantActive !== true ||
    row.unitActive !== true ||
    row.isBaseUnit !== true
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: offeringBindingError("منتج العرض الرقمي أو متغيّره أو وحدة أساسه معطّل"),
    });
  }
}

/* ────────── Types ────────── */
export interface OfferingBranchInput {
  branchId: number;
  walletId?: number | null;
  isFavorite?: boolean;
  displayOrder?: number;
}

export interface CreateOfferingInput {
  providerId: number;
  offeringType: string;
  name: string;
  requiresStudentData?: boolean;
  subscriptionDurationDays?: number | null;
  faceValue?: string | null;
  faceCurrency?: string | null;
  pricingMode: string;
  fixedMargin?: string | null;
  marginPercent?: string | null;
  minimumMargin?: string | null;
  roundingStep?: string | null;
  priceValidityHours?: number | null;
  cardColorToken?: string | null;
  imageUrl?: string | null;
  categoryId?: number | null;
  productId?: number | null;
  branches: OfferingBranchInput[];
}

export interface UpdateOfferingInput {
  id: number;
  /** اسم العرض يعيش في `products.name` (لا عمود اسم في digitalOfferings) ⇒ يُحدَّث هناك. */
  name?: string;
  offeringType?: string;
  requiresStudentData?: boolean;
  subscriptionDurationDays?: number | null;
  faceValue?: string | null;
  faceCurrency?: string | null;
  pricingMode?: string;
  fixedMargin?: string | null;
  marginPercent?: string | null;
  minimumMargin?: string | null;
  roundingStep?: string | null;
  priceValidityHours?: number | null;
  cardColorToken?: string | null;
  imageUrl?: string | null;
  isActive?: boolean;
  branches?: OfferingBranchInput[];
}

export interface OfferingFilters {
  providerId?: number;
  offeringType?: string;
  isActive?: boolean;
  branchId?: number;
}

/* ────────── Audit helper ────────── */
async function auditLog(
  tx: Tx,
  actor: Actor,
  action: string,
  entityId: number,
  details: unknown,
): Promise<void> {
  try {
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId },
      {
        action,
        entityType: "digitalOffering",
        entityId: String(entityId),
        newValue: details,
      },
    );
  } catch (err) {
    rethrowIfTransactionFatal(err);
    // best-effort
  }
}

/* ────────── Auto-create product ────────── */
/**
 * Creates a minimal service product for a digital offering.
 * Direct Drizzle inserts to avoid coupling with the complex product creation pipeline.
 */
async function autoCreateProduct(
  tx: Tx,
  name: string,
  categoryId: number | null | undefined,
  actor: Actor,
): Promise<{ productId: number; variantId: number; productUnitId: number }> {
  // Insert product
  const prodResult = await tx.insert(products).values({
    name,
    productType: "DIGITAL_CARD",
    isService: true,
    isBundle: false,
    isConsignment: false,
    isFeatured: false,
    showInStore: false,
    showInReception: false,
    categoryId: categoryId ?? null,
    isActive: true,
  });
  const productId = extractInsertId(prodResult);

  // Insert default variant
  const varResult = await tx.insert(productVariants).values({
    productId,
    sku: `DC-${productId}`,
    variantName: "الافتراضي", // "الافتراضي"
    costPrice: "0",
    isActive: true,
  });
  const variantId = extractInsertId(varResult);

  // Insert base unit
  const unitResult = await tx.insert(productUnits).values({
    variantId,
    unitName: "بطاقة", // "بطاقة"
    conversionFactor: "1",
    isBaseUnit: true,
    isActive: true,
  });
  const productUnitId = extractInsertId(unitResult);

  // Insert placeholder RETAIL price (real price comes from digital pricing)
  await tx.insert(productPrices).values({
    productUnitId,
    priceTier: "RETAIL",
    price: "0",
  });

  return { productId, variantId, productUnitId };
}

/* ────────── Create ────────── */
export async function createOffering(
  tx: Tx,
  input: CreateOfferingInput,
  actor: Actor,
): Promise<{ offeringId: number; productId: number; variantId: number; productUnitId: number }> {
  const offeringType = assertEnum(input.offeringType, OFFERING_TYPES, "نوع العرض");
  const pricingMode = assertEnum(input.pricingMode, PRICING_MODES, "نمط التسعير");
  const name = input.name?.trim();
  if (!name) throw new TRPCError({ code: "BAD_REQUEST", message: "اسم العرض مطلوب" });

  if (!input.branches?.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "يجب تحديد فرع واحد على الأقل" });
  }
  if (offeringType === "EDUCATIONAL_SUBSCRIPTION") {
    if (!input.requiresStudentData) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "الاشتراك التعليمي يحتاج اسم الطالب وهاتفه عند البيع",
      });
    }
  }

  // 1. Verify provider exists and is active
  const [provider] = await tx
    .select({
      id: digitalProviders.id,
      isActive: digitalProviders.isActive,
      settlementMode: digitalProviders.settlementMode,
    })
    .from(digitalProviders)
    .where(eq(digitalProviders.id, input.providerId))
    .limit(1);
  if (!provider) {
    throw new TRPCError({ code: "NOT_FOUND", message: "المزوّد غير موجود" });
  }
  if (provider.isActive !== true) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "المزوّد معطَّل" });
  }

  // 2. Product: auto-create or link existing
  let productId: number;
  let variantId: number;
  let productUnitId: number;

  if (input.productId != null) {
    // Link to existing product — verify it's a service product
    const [prod] = await tx
      .select({
        id: products.id,
        isActive: products.isActive,
        isService: products.isService,
        isBundle: products.isBundle,
        productType: products.productType,
        isConsignment: products.isConsignment,
        consignorId: products.consignorId,
      })
      .from(products)
      .where(eq(products.id, input.productId))
      .limit(1);
    if (!prod) {
      throw new TRPCError({ code: "NOT_FOUND", message: "المنتج غير موجود" });
    }
    if (
      prod.productType !== "DIGITAL_CARD" ||
      prod.isService !== true ||
      prod.isBundle === true
    ) {
      throw new TRPCError({ code: "BAD_REQUEST", message: offeringBindingError("المنتج ليس بطاقة رقمية خدمية من نوع DIGITAL_CARD") });
    }
    if (prod.isActive !== true) {
      throw new TRPCError({ code: "BAD_REQUEST", message: offeringBindingError("منتج البطاقة الرقمية معطّل") });
    }
    if (prod.isConsignment || prod.consignorId != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن ربط عرض رقمي بمنتج أمانة؛ تسوية المزوّد الرقمي هي المصدر المالي الوحيد لهذا البيع",
      });
    }
    productId = prod.id;

    // Get the first variant
    const [variant] = await tx
      .select({ id: productVariants.id, isActive: productVariants.isActive })
      .from(productVariants)
      .where(
        and(
          eq(productVariants.productId, productId),
          eq(productVariants.isActive, true),
        ),
      )
      .orderBy(productVariants.id)
      .limit(1);
    if (!variant) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "المنتج بلا متغيّرات" });
    }
    variantId = variant.id;

    // Get the base unit
    const [unit] = await tx
      .select({ id: productUnits.id, isActive: productUnits.isActive })
      .from(productUnits)
      .where(and(
        eq(productUnits.variantId, variantId),
        eq(productUnits.isBaseUnit, true),
        eq(productUnits.isActive, true),
      ))
      .orderBy(productUnits.id)
      .limit(1);
    if (!unit) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "المنتج بلا وحدة أساس" });
    }
    productUnitId = unit.id;
    await assertDigitalCatalogLink(tx, { productId, variantId, productUnitId });
  } else {
    // Auto-create product
    const created = await autoCreateProduct(tx, name, input.categoryId, actor);
    productId = created.productId;
    variantId = created.variantId;
    productUnitId = created.productUnitId;
  }

  // Validate money fields
  const faceValue = input.faceValue != null ? toDbMoney(money(input.faceValue)) : null;
  const fixedMargin = toDbMoney(money(input.fixedMargin ?? "0"));
  const marginPercent = toDbMoney(money(input.marginPercent ?? "0"));
  const minimumMargin = toDbMoney(money(input.minimumMargin ?? "0"));
  const roundingStep = toDbMoney(money(input.roundingStep ?? "250"));
  const imageUrl = normalizeAndValidateImageDataUrl(input.imageUrl) ?? null;

  // 3. Insert digitalOfferings row
  const offeringResult = await tx.insert(digitalOfferings).values({
    providerId: input.providerId,
    productId,
    variantId,
    productUnitId,
    offeringType,
    requiresStudentData: input.requiresStudentData ?? false,
    subscriptionDurationDays:
      input.subscriptionDurationDays != null && Number(input.subscriptionDurationDays) > 0
        ? Math.max(1, Math.min(3650, Math.trunc(Number(input.subscriptionDurationDays))))
        : null,
    faceValue,
    faceCurrency: input.faceCurrency?.trim() || null,
    pricingMode,
    fixedMargin,
    marginPercent,
    minimumMargin,
    roundingStep,
    priceValidityHours: input.priceValidityHours ?? null,
    cardColorToken: input.cardColorToken?.trim() || null,
    imageUrl,
    isActive: true,
  });
  const offeringId = extractInsertId(offeringResult);

  // 4. Insert digitalOfferingBranches rows
  await insertOfferingBranches(tx, offeringId, input.providerId, input.branches, provider.settlementMode);

  // 5. Audit
  await auditLog(tx, actor, "digitalCards.offering.create", offeringId, {
    providerId: input.providerId,
    productId,
    offeringType,
    name,
    branchCount: input.branches.length,
    hasCustomImage: imageUrl !== null,
  });

  return { offeringId, productId, variantId, productUnitId };
}

/* ────────── Insert offering-branch rows ────────── */
async function insertOfferingBranches(
  tx: Tx,
  offeringId: number,
  providerId: number,
  branchInputs: OfferingBranchInput[],
  providerSettlementMode: string,
): Promise<void> {
  for (const b of branchInputs) {
    // Verify branch exists
    const [branch] = await tx
      .select({ id: branches.id, isActive: branches.isActive })
      .from(branches)
      .where(eq(branches.id, b.branchId))
      .limit(1);
    if (!branch) {
      throw new TRPCError({ code: "NOT_FOUND", message: `الفرع ${b.branchId} غير موجود` });
    }
    if (branch.isActive !== true) {
      throw new TRPCError({ code: "BAD_REQUEST", message: offeringBindingError(`الفرع ${b.branchId} معطّل`) });
    }

    if (providerSettlementMode === "PREPAID" && b.walletId == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `اختر محفظة المزوّد للفرع ${b.branchId}؛ البيع المسبق لا يعمل بلا محفظة`,
      });
    }

    // If walletId provided, verify it belongs to the right provider/branch and is usable.
    let walletId: number | null = null;
    if (b.walletId != null) {
      if (providerSettlementMode !== "PREPAID") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "لا يمكن ربط محفظة بعرض لمزوّد غير مسبق الدفع",
        });
      }
      const [wallet] = await tx
        .select({
          id: digitalWallets.id,
          providerId: digitalWallets.providerId,
          branchId: digitalWallets.branchId,
          isActive: digitalWallets.isActive,
        })
        .from(digitalWallets)
        .where(eq(digitalWallets.id, b.walletId))
        .limit(1);
      if (!wallet) {
        throw new TRPCError({ code: "NOT_FOUND", message: `المحفظة ${b.walletId} غير موجودة` });
      }
      if (Number(wallet.branchId) !== b.branchId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `المحفظة ${b.walletId} لا تنتمي للفرع ${b.branchId}`,
        });
      }
      if (Number(wallet.providerId) !== providerId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `المحفظة ${b.walletId} لا تتبع المزوّد المحدد`,
        });
      }
      if (wallet.isActive !== true) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `المحفظة ${b.walletId} معطّلة؛ فعّلها أو اختر محفظة أخرى`,
        });
      }
      walletId = b.walletId;
    }

    await tx.insert(digitalOfferingBranches).values({
      offeringId,
      branchId: b.branchId,
      walletId,
      isActive: true,
      isFavorite: b.isFavorite ?? false,
      displayOrder: b.displayOrder ?? 0,
    });
  }
}

/* ────────── Update ────────── */
export async function updateOffering(
  tx: Tx,
  input: UpdateOfferingInput,
  actor: Actor,
  branchScope?: number | null,
): Promise<void> {
  const [existing] = await tx
    .select({
      id: digitalOfferings.id,
      providerId: digitalOfferings.providerId,
      productId: digitalOfferings.productId,
      variantId: digitalOfferings.variantId,
      productUnitId: digitalOfferings.productUnitId,
      isActive: digitalOfferings.isActive,
      offeringType: digitalOfferings.offeringType,
      requiresStudentData: digitalOfferings.requiresStudentData,
      subscriptionDurationDays: digitalOfferings.subscriptionDurationDays,
      faceValue: digitalOfferings.faceValue,
      faceCurrency: digitalOfferings.faceCurrency,
      pricingMode: digitalOfferings.pricingMode,
      fixedMargin: digitalOfferings.fixedMargin,
      marginPercent: digitalOfferings.marginPercent,
      minimumMargin: digitalOfferings.minimumMargin,
      roundingStep: digitalOfferings.roundingStep,
      priceValidityHours: digitalOfferings.priceValidityHours,
      cardColorToken: digitalOfferings.cardColorToken,
      imageUrl: digitalOfferings.imageUrl,
    })
    .from(digitalOfferings)
    .where(eq(digitalOfferings.id, input.id))
    .limit(1);
  if (!existing) {
    throw new TRPCError({ code: "NOT_FOUND", message: "العرض غير موجود" });
  }

  if (branchScope != null) {
    const [linkedBranch] = await tx
      .select({ branchId: digitalOfferingBranches.branchId })
      .from(digitalOfferingBranches)
      .where(
        and(
          eq(digitalOfferingBranches.offeringId, input.id),
          eq(digitalOfferingBranches.branchId, branchScope),
        ),
      )
      .limit(1);
    if (!linkedBranch) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر تعديل البطاقة الرقمية",
          why: "البطاقة غير مرتبطة بفرعك الحالي",
          doThis: "راجع الادارة العامة لربط البطاقة بفرعك اولا",
        }),
      });
    }
    if (input.isActive !== undefined && input.isActive !== existing.isActive) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر تغيير حالة البطاقة المركزية",
          why: "تعطيل او تفعيل البطاقة في الكتالوج العام محصور بالادارة العامة او المالك",
          doThis: "اطلب من مسؤول النظام تعديل حالة البطاقة مركزيا",
        }),
      });
    }
    if (
      input.branches !== undefined &&
      input.branches.some((b) => Number(b.branchId) !== branchScope)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر تعديل تخصيصات فروع اخرى",
          why: "تحتوي القائمة المرسلة على فرع يقع خارج نطاق صلاحيتك",
          doThis: "اقتصر على تخصيص محفظة فرعك المسند فقط",
        }),
      });
    }
  }

  const effectiveActive = input.isActive ?? existing.isActive;
  if (effectiveActive === true) {
    if (input.branches !== undefined && input.branches.length === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: offeringBindingError("لا يمكن تفعيل عرض رقمي بلا فرع فعال"),
      });
    }
    await assertDigitalCatalogLink(tx, {
      productId: Number(existing.productId),
      variantId: Number(existing.variantId),
      productUnitId: Number(existing.productUnitId),
    });
    if (input.branches === undefined) {
      const assignments = await tx
        .select({
          branchId: digitalOfferingBranches.branchId,
          branchActive: digitalOfferingBranches.isActive,
          catalogBranchActive: branches.isActive,
        })
        .from(digitalOfferingBranches)
        .innerJoin(branches, eq(digitalOfferingBranches.branchId, branches.id))
        .where(eq(digitalOfferingBranches.offeringId, input.id));
      if (
        !assignments.length ||
        assignments.some(
          (assignment) =>
            assignment.branchActive !== true ||
            assignment.catalogBranchActive !== true,
        )
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: offeringBindingError("لا يمكن إبقاء العرض الرقمي فعالاً بلا فرع فعال"),
        });
      }
    }
  }

  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) throw new TRPCError({ code: "BAD_REQUEST", message: "اسم العرض مطلوب" });
    if (branchScope != null) {
      const [prod] = await tx
        .select({ name: products.name })
        .from(products)
        .where(eq(products.id, existing.productId))
        .limit(1);
      if (prod && prod.name !== name) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر تعديل اسم البطاقة المركزية",
            why: "بيانات تعريف البطاقة المشتركة بين الفروع تدار مركزيا من الادارة العامة",
            doThis: "احتفظ باسم البطاقة الحالي وعدل ربط محفظة فرعك فقط",
          }),
        });
      }
    } else {
      await tx.update(products).set({ name }).where(eq(products.id, existing.productId));
    }
  }

  // Fulfilment semantics are immutable. Existing intents/contracts depend on these
  // values and the current schema has no per-intent snapshot columns for them.
  // To change the kind or duration, create a new offering and deactivate this one.
  if (input.offeringType !== undefined) {
    const requested = assertEnum(input.offeringType, OFFERING_TYPES, "نوع العرض");
    if (requested !== existing.offeringType) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "لا يمكن تغيير نوع عرض منشأ؛ أنشئ عرضاً جديداً وعطّل القديم لحماية المبيعات السابقة",
      });
    }
  }
  if (input.requiresStudentData !== undefined && input.requiresStudentData !== existing.requiresStudentData) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "لا يمكن تغيير اشتراط بيانات الطالب بعد إنشاء العرض؛ أنشئ عرضاً جديداً",
    });
  }
  const set: Record<string, unknown> = {};
  if (input.subscriptionDurationDays !== undefined) {
    set.subscriptionDurationDays =
      input.subscriptionDurationDays == null
        ? null
        : Math.max(1, Math.min(3650, Math.trunc(Number(input.subscriptionDurationDays))));
  }
  if (input.faceValue !== undefined) {
    set.faceValue = input.faceValue != null ? toDbMoney(money(input.faceValue)) : null;
  }
  if (input.faceCurrency !== undefined) {
    set.faceCurrency = input.faceCurrency?.trim() || null;
  }
  if (input.pricingMode !== undefined) {
    set.pricingMode = assertEnum(input.pricingMode, PRICING_MODES, "نمط التسعير");
  }
  if (input.fixedMargin !== undefined) {
    set.fixedMargin = toDbMoney(money(input.fixedMargin ?? "0"));
  }
  if (input.marginPercent !== undefined) {
    set.marginPercent = toDbMoney(money(input.marginPercent ?? "0"));
  }
  if (input.minimumMargin !== undefined) {
    set.minimumMargin = toDbMoney(money(input.minimumMargin ?? "0"));
  }
  if (input.roundingStep !== undefined) {
    set.roundingStep = toDbMoney(money(input.roundingStep ?? "250"));
  }
  if (input.priceValidityHours !== undefined) {
    set.priceValidityHours = input.priceValidityHours;
  }
  if (input.cardColorToken !== undefined) {
    set.cardColorToken = input.cardColorToken?.trim() || null;
  }
  const normalizedImage = normalizeAndValidateImageDataUrl(input.imageUrl);
  if (normalizedImage !== undefined) {
    set.imageUrl = normalizedImage;
  }
  if (input.isActive !== undefined) {
    set.isActive = input.isActive;
  }

  if (branchScope != null) {
    const centralChanged =
      (set.subscriptionDurationDays !== undefined && (set.subscriptionDurationDays ?? null) !== (existing.subscriptionDurationDays ?? null)) ||
      (set.faceValue !== undefined && (set.faceValue == null ? existing.faceValue != null : existing.faceValue == null || !money(set.faceValue as string).eq(money(existing.faceValue)))) ||
      (set.faceCurrency !== undefined && (set.faceCurrency ?? null) !== (existing.faceCurrency ?? null)) ||
      (set.pricingMode !== undefined && set.pricingMode !== existing.pricingMode) ||
      (set.fixedMargin !== undefined && !money(set.fixedMargin as string).eq(money(existing.fixedMargin))) ||
      (set.marginPercent !== undefined && !money(set.marginPercent as string).eq(money(existing.marginPercent))) ||
      (set.minimumMargin !== undefined && !money(set.minimumMargin as string).eq(money(existing.minimumMargin))) ||
      (set.roundingStep !== undefined && !money(set.roundingStep as string).eq(money(existing.roundingStep))) ||
      (set.priceValidityHours !== undefined && (set.priceValidityHours ?? null) !== (existing.priceValidityHours ?? null)) ||
      (set.cardColorToken !== undefined && (set.cardColorToken ?? null) !== (existing.cardColorToken ?? null)) ||
      (set.imageUrl !== undefined && (set.imageUrl ?? null) !== (existing.imageUrl ?? null));
    if (centralChanged) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر تعديل قواعد البطاقة المركزية",
          why: "تعديل القيمة الاسمية وقواعد الهامش والصورة المشتركة محصور بالادارة العامة او المالك",
          doThis: "عدل تخصيص محفظة فرعك فقط او اطلب التعديل من مسؤول النظام",
        }),
      });
    }
  } else if (Object.keys(set).length > 0) {
    await tx.update(digitalOfferings).set(set).where(eq(digitalOfferings.id, input.id));
  }

  // Update branches if provided — branch-safe sync when branchScope is present
  if (input.branches !== undefined) {
    const [provider] = await tx
      .select({ settlementMode: digitalProviders.settlementMode })
      .from(digitalProviders)
      .where(eq(digitalProviders.id, existing.providerId))
      .limit(1);
    const settlementMode = provider?.settlementMode ?? "POSTPAID";

    const priorAssignments = await tx
      .select({
        branchId: digitalOfferingBranches.branchId,
        isFavorite: digitalOfferingBranches.isFavorite,
        displayOrder: digitalOfferingBranches.displayOrder,
      })
      .from(digitalOfferingBranches)
      .where(
        branchScope != null
          ? and(
              eq(digitalOfferingBranches.offeringId, input.id),
              eq(digitalOfferingBranches.branchId, branchScope),
            )
          : eq(digitalOfferingBranches.offeringId, input.id),
      );
    const priorByBranch = new Map(
      priorAssignments.map((a) => [
        Number(a.branchId),
        { isFavorite: a.isFavorite, displayOrder: a.displayOrder },
      ]),
    );

    if (branchScope != null) {
      if (input.branches.length === 0) {
        const otherActive = await tx
          .select({ branchId: digitalOfferingBranches.branchId })
          .from(digitalOfferingBranches)
          .where(
            and(
              eq(digitalOfferingBranches.offeringId, input.id),
              ne(digitalOfferingBranches.branchId, branchScope),
              eq(digitalOfferingBranches.isActive, true),
            ),
          )
          .limit(1);
        if (existing.isActive && otherActive.length === 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: offeringBindingError("لا يمكن الغاء ربط الفرع الوحيد لبطاقة فعالة"),
          });
        }
      }
      await tx
        .delete(digitalOfferingBranches)
        .where(
          and(
            eq(digitalOfferingBranches.offeringId, input.id),
            eq(digitalOfferingBranches.branchId, branchScope),
          ),
        );
    } else {
      await tx
        .delete(digitalOfferingBranches)
        .where(eq(digitalOfferingBranches.offeringId, input.id));
    }

    if (input.branches.length > 0) {
      const mergedBranches: OfferingBranchInput[] = input.branches.map((b) => {
        const prior = priorByBranch.get(Number(b.branchId));
        return {
          ...b,
          isFavorite: b.isFavorite ?? prior?.isFavorite ?? false,
          displayOrder: b.displayOrder ?? prior?.displayOrder ?? 0,
        };
      });
      await insertOfferingBranches(tx, input.id, existing.providerId, mergedBranches, settlementMode);
    }
  }

  const auditChanges = { ...set };
  if ("imageUrl" in auditChanges) {
    auditChanges.imageUrl = auditChanges.imageUrl ? "[REDACTED_IMAGE]" : null;
  }
  await auditLog(tx, actor, "digitalCards.offering.update", input.id, {
    changes: auditChanges,
    nameChanged: input.name !== undefined,
    branchesReplaced: input.branches !== undefined,
  });
}

/* ────────── Reorder (ترتيب العرض داخل شبكة الكاشير لفرع بعينه) ────────── */
export async function reorderOfferings(
  tx: Tx,
  input: { branchId: number; order: { offeringId: number; displayOrder: number }[] },
  actor: Actor,
): Promise<void> {
  for (const item of input.order) {
    await tx
      .update(digitalOfferingBranches)
      .set({ displayOrder: item.displayOrder })
      .where(
        and(
          eq(digitalOfferingBranches.offeringId, item.offeringId),
          eq(digitalOfferingBranches.branchId, input.branchId),
        ),
      );
  }
  await auditLog(tx, actor, "digitalCards.offering.reorder", input.branchId, {
    branchId: input.branchId,
    count: input.order.length,
  });
}

/* ────────── List ────────── */
export async function listOfferings(db: DB, filters?: OfferingFilters) {
  const conds = [];
  if (filters?.providerId != null) {
    conds.push(eq(digitalOfferings.providerId, filters.providerId));
  }
  if (filters?.offeringType != null) {
    conds.push(eq(digitalOfferings.offeringType, assertEnum(filters.offeringType, OFFERING_TYPES, "نوع العرض")));
  }
  if (filters?.isActive != null) {
    conds.push(eq(digitalOfferings.isActive, filters.isActive));
  }

  const rows = await db
    .select({
      id: digitalOfferings.id,
      providerId: digitalOfferings.providerId,
      providerType: digitalProviders.providerType,
      settlementMode: digitalProviders.settlementMode,
      supplierName: suppliers.name,
      productId: digitalOfferings.productId,
      productName: products.name,
      variantId: digitalOfferings.variantId,
      productUnitId: digitalOfferings.productUnitId,
      offeringType: digitalOfferings.offeringType,
      requiresStudentData: digitalOfferings.requiresStudentData,
      subscriptionDurationDays: digitalOfferings.subscriptionDurationDays,
      faceValue: digitalOfferings.faceValue,
      faceCurrency: digitalOfferings.faceCurrency,
      pricingMode: digitalOfferings.pricingMode,
      fixedMargin: digitalOfferings.fixedMargin,
      marginPercent: digitalOfferings.marginPercent,
      minimumMargin: digitalOfferings.minimumMargin,
      roundingStep: digitalOfferings.roundingStep,
      priceValidityHours: digitalOfferings.priceValidityHours,
      cardColorToken: digitalOfferings.cardColorToken,
      ownImageDataUrl: digitalOfferings.imageUrl,
      providerLogoDataUrl: digitalProviders.logoUrl,
      isActive: digitalOfferings.isActive,
      createdAt: digitalOfferings.createdAt,
      updatedAt: digitalOfferings.updatedAt,
    })
    .from(digitalOfferings)
    .innerJoin(digitalProviders, eq(digitalOfferings.providerId, digitalProviders.id))
    .innerJoin(suppliers, eq(digitalProviders.supplierId, suppliers.id))
    .innerJoin(products, eq(digitalOfferings.productId, products.id))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(digitalOfferings.id);

  const offeringIds = rows.map((r) => r.id);
  if (offeringIds.length === 0) return [];

  // The wallet code identifies the provider device/account, while its name is
  // the operator-facing wallet label. Return both with the branch so the list
  // can show every assignment without issuing one request per offering.
  const assignmentConds = [inArray(digitalOfferingBranches.offeringId, offeringIds)];
  if (filters?.branchId != null) {
    assignmentConds.push(eq(digitalOfferingBranches.branchId, filters.branchId));
  }
  const assignmentRows = await db
    .select({
      offeringId: digitalOfferingBranches.offeringId,
      branchId: digitalOfferingBranches.branchId,
      branchName: branches.name,
      walletId: digitalOfferingBranches.walletId,
      deviceCode: digitalWallets.code,
      walletName: digitalWallets.name,
      walletIsActive: digitalWallets.isActive,
      displayOrder: digitalOfferingBranches.displayOrder,
    })
    .from(digitalOfferingBranches)
    .innerJoin(branches, eq(digitalOfferingBranches.branchId, branches.id))
    .leftJoin(digitalWallets, eq(digitalOfferingBranches.walletId, digitalWallets.id))
    .where(and(...assignmentConds))
    .orderBy(asc(digitalOfferingBranches.branchId));

  const assignmentsByOffering = new Map<
    number,
    Array<Omit<(typeof assignmentRows)[number], "displayOrder"> & { displayOrder?: number }>
  >();
  for (const { displayOrder, ...assignment } of assignmentRows) {
    const assignments = assignmentsByOffering.get(assignment.offeringId) ?? [];
    assignments.push(
      displayOrder != null && displayOrder !== 0
        ? { ...assignment, displayOrder }
        : assignment,
    );
    assignmentsByOffering.set(assignment.offeringId, assignments);
  }

  const withAssignments = rows.map(({ ownImageDataUrl, providerLogoDataUrl, ...row }) => ({
    ...row,
    ...resolveDigitalOfferingImages(row.id, ownImageDataUrl, providerLogoDataUrl),
    assignments: assignmentsByOffering.get(row.id) ?? [],
  }));

  // A scoped branch must not learn that an offering exists only in another branch.
  return filters?.branchId == null
    ? withAssignments
    : withAssignments.filter((row) => row.assignments.length > 0);
}

/* ────────── Get single ────────── */
export async function getOffering(db: DB, id: number, branchId?: number | null) {
  const [row] = await db
    .select({
      id: digitalOfferings.id,
      providerId: digitalOfferings.providerId,
      providerType: digitalProviders.providerType,
      settlementMode: digitalProviders.settlementMode,
      supplierName: suppliers.name,
      productId: digitalOfferings.productId,
      productName: products.name,
      variantId: digitalOfferings.variantId,
      productUnitId: digitalOfferings.productUnitId,
      offeringType: digitalOfferings.offeringType,
      requiresStudentData: digitalOfferings.requiresStudentData,
      subscriptionDurationDays: digitalOfferings.subscriptionDurationDays,
      faceValue: digitalOfferings.faceValue,
      faceCurrency: digitalOfferings.faceCurrency,
      pricingMode: digitalOfferings.pricingMode,
      fixedMargin: digitalOfferings.fixedMargin,
      marginPercent: digitalOfferings.marginPercent,
      minimumMargin: digitalOfferings.minimumMargin,
      roundingStep: digitalOfferings.roundingStep,
      priceValidityHours: digitalOfferings.priceValidityHours,
      cardColorToken: digitalOfferings.cardColorToken,
      ownImageDataUrl: digitalOfferings.imageUrl,
      providerLogoDataUrl: digitalProviders.logoUrl,
      isActive: digitalOfferings.isActive,
      createdAt: digitalOfferings.createdAt,
      updatedAt: digitalOfferings.updatedAt,
    })
    .from(digitalOfferings)
    .innerJoin(digitalProviders, eq(digitalOfferings.providerId, digitalProviders.id))
    .innerJoin(suppliers, eq(digitalProviders.supplierId, suppliers.id))
    .innerJoin(products, eq(digitalOfferings.productId, products.id))
    .where(eq(digitalOfferings.id, id))
    .limit(1);
  if (!row) {
    throw new TRPCError({ code: "NOT_FOUND", message: "العرض غير موجود" });
  }

  if (branchId != null) {
    const [linked] = await db
      .select({ offeringId: digitalOfferingBranches.offeringId })
      .from(digitalOfferingBranches)
      .where(and(
        eq(digitalOfferingBranches.offeringId, id),
        eq(digitalOfferingBranches.branchId, branchId),
      ))
      .limit(1);
    if (!linked) {
      throw new TRPCError({ code: "FORBIDDEN", message: "العرض غير متاح في فرع المستخدم" });
    }
  }

  // Fetch branches with details
  const offeringBranches = await db
    .select({
      branchId: digitalOfferingBranches.branchId,
      branchName: branches.name,
      walletId: digitalOfferingBranches.walletId,
      walletName: digitalWallets.name,
      isActive: digitalOfferingBranches.isActive,
      isFavorite: digitalOfferingBranches.isFavorite,
      displayOrder: digitalOfferingBranches.displayOrder,
    })
    .from(digitalOfferingBranches)
    .innerJoin(branches, eq(digitalOfferingBranches.branchId, branches.id))
    .leftJoin(digitalWallets, eq(digitalOfferingBranches.walletId, digitalWallets.id))
    .where(and(
      eq(digitalOfferingBranches.offeringId, id),
      ...(branchId == null ? [] : [eq(digitalOfferingBranches.branchId, branchId)]),
    ))
    .orderBy(digitalOfferingBranches.displayOrder);

  const { ownImageDataUrl, providerLogoDataUrl, ...rest } = row;
  return {
    ...rest,
    ...resolveDigitalOfferingImages(rest.id, ownImageDataUrl, providerLogoDataUrl),
    branches: offeringBranches,
  };
}
