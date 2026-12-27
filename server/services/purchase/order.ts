// دورة حياة أمر الشراء قبل الاستلام: الإنشاء (بالدينار أو بتثبيت دولاري) والإلغاء.
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, desc, eq, inArray, like, sql } from "drizzle-orm";
import {
  branches,
  productVariants,
  products,
  purchaseOrderControlRequests,
  purchaseOrderItems,
  purchaseOrders,
  shifts,
  suppliers,
} from "../../../drizzle/schema";
import {
  isWithinPriceDecimals,
  priceDecimalsMessage,
  type PriceCurrency,
} from "../../../shared/moneyPrecision";
import { appErrorMessage } from "../../../shared/errors";
import {
  assessUnitCostAnomaly,
  assessUsdRateSanity,
  USD_RATE_SANITY,
} from "../../../shared/balanceTrail";
import { extractInsertId } from "../../lib/insertId";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { convertToBaseQuantity } from "../inventoryService";
import { money, round2, sumMoney, toDateStr, toDbMoney } from "../money";
import {
  removeVariantsFromActiveOpeningStocktakes,
  restoreVariantsToActiveOpeningStocktakes,
} from "../stocktake/openingEligibility";
import type { Tx } from "../../db";
import type { DB } from "../../db";
import { withTx, type Actor } from "../tx";
import { assertPurchaseBranch } from "./internal";
import type {
  ConfirmPurchaseOrderInput,
  CreatePurchaseOrderInput,
  PurchaseCashSourceInput,
  PurchaseDocumentInput,
  PurchaseSettlementType,
  UpdatePurchaseOrderInput,
} from "./types";
import {
  computeCashPurchaseShortageSummaryTx,
  requestPurchaseOrderControlTx,
  submitPurchaseOrderForApproval,
} from "./controls";
import { replacePurchaseOrderRevisionAllocationsTx } from "./requisitions";
import {
  appendPurchaseOrderEventTx,
  createPurchaseOrderRevisionTx,
} from "./revisions";
import { openShiftIdTx } from "../shiftService";
import { PETTY_CASH_LIMIT_IQD } from "../expenseService";
import { nextCounterValue } from "../numbering";
import { recordedPurchaseShippingPaymentTx } from "./shippingPayment";
import { recognizeShippingAndCustomsInTx } from "./automaticInvoicePosting";
import {
  readDeclaredPurchaseCashSourceTx,
  type DeclaredPurchaseCashSource,
} from "./supplierPayments";
import { capturePurchaseTenderTx, readPurchaseTenderTx } from "./tender";
import { loadPurchasePaymentEvidence } from "./paymentEvidence";
import type { PurchaseTenderInput } from "@shared/purchaseTender";

async function captureOrderCashSourceTx(
  tx: Tx,
  settlementType: PurchaseSettlementType,
  cashSourceInput: PurchaseCashSourceInput | null | undefined,
  actor: Actor,
  branchId: number,
  previous?: typeof purchaseOrders.$inferSelect,
): Promise<DeclaredPurchaseCashSource | null> {
  if (settlementType !== "CASH") {
    if (cashSourceInput != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر حفظ مصدر الصرف النقدي",
          why: "فاتورة الشراء الآجلة تسجّل ذمة على الحساب ولا تقبل مصدر صرف نقدي فوري",
          doThis:
            "احذف مصدر النقد للفاتورة الآجلة، أو حوّل نوع التسوية إلى نقدي",
        }),
      });
    }
    return null;
  }
  const creatorId = Number(previous?.createdBy ?? actor.userId);
  if (cashSourceInput == null) {
    if (previous && previous.settlementType === "CASH") {
      const prevDeclared = await readDeclaredPurchaseCashSourceTx(
        tx,
        Number(previous.id),
        previous.currentRevisionId == null
          ? null
          : Number(previous.currentRevisionId),
      );
      if (prevDeclared != null && prevDeclared.explicit !== false) {
        return prevDeclared;
      }
      if (prevDeclared?.mode === "DRAWER" && prevDeclared.shiftId != null) {
        const [prevShift] = await tx
          .select({
            id: shifts.id,
            branchId: shifts.branchId,
            userId: shifts.userId,
            status: shifts.status,
          })
          .from(shifts)
          .where(eq(shifts.id, prevDeclared.shiftId))
          .limit(1);
        if (
          prevShift &&
          prevShift.status === "OPEN" &&
          Number(prevShift.branchId) === branchId &&
          Number(prevShift.userId) === creatorId
        ) {
          return prevDeclared;
        }
      }
    }
    const openShiftId = await openShiftIdTx(tx, creatorId, branchId);
    return openShiftId != null
      ? {
          mode: "DRAWER",
          shiftId: openShiftId,
          payerUserId: creatorId,
          explicit: false,
        }
      : null;
  }
  if (cashSourceInput.mode === "TREASURY") {
    if (cashSourceInput.shiftId != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر حفظ مصدر الصرف من الخزينة",
          why: "الخزينة الرئيسية لا تقبل رقم وردية",
          doThis:
            "اختر الخزينة الرئيسية دون رقم وردية، أو اختر درج الوردية المفتوحة",
        }),
      });
    }
    return {
      mode: "TREASURY",
      shiftId: null,
      payerUserId: creatorId,
      explicit: true,
    };
  }
  if (cashSourceInput.mode !== "DRAWER") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر حفظ مصدر الصرف النقدي",
        why: "مصدر الصرف المرسل غير مدعوم لفاتورة الشراء النقدية",
        doThis:
          "اختر درج الوردية المفتوحة أو الخزينة الرئيسية كمصدر للصرف النقدي",
      }),
    });
  }
  const shiftId =
    cashSourceInput.shiftId ?? (await openShiftIdTx(tx, creatorId, branchId));
  const [shift] =
    shiftId == null
      ? []
      : await tx.select().from(shifts).where(eq(shifts.id, shiftId)).limit(1);
  if (
    !shift ||
    shift.status !== "OPEN" ||
    Number(shift.branchId) !== branchId ||
    Number(shift.userId) !== creatorId
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذر حفظ مصدر صرف الفاتورة النقدية من الدرج",
        why: "لا توجد وردية مفتوحة تخص منشئ الفاتورة في هذا الفرع",
        doThis:
          "افتح وردية صالحة أولاً، أو اختر الخزينة الرئيسية ليعتمدها المالك النشط",
      }),
    });
  }
  return {
    mode: "DRAWER",
    shiftId: Number(shift.id),
    payerUserId: creatorId,
    explicit: true,
  };
}

async function captureShippingSourceTx(
  tx: Tx,
  input: PurchaseDocumentInput,
  actor: Actor,
  branchId: number,
  previous?: typeof purchaseOrders.$inferSelect,
) {
  const source =
    input.shippingFundingSource ?? previous?.shippingFundingSource ?? "ACCRUAL";
  const requestedShift =
    source === "DRAWER"
      ? (input.shippingShiftId ?? previous?.shippingFundingShiftId ?? null)
      : null;
  const sourceUnchanged =
    previous &&
    source === previous.shippingFundingSource &&
    requestedShift === previous.shippingFundingShiftId &&
    money(input.shippingCost ?? "0").eq(money(previous.shippingCost ?? "0")) &&
    money(input.customsCost ?? "0").eq(money(previous.customsCost ?? "0"));
  if (previous?.shippingFundingSource === "DRAWER") {
    const recorded = await recordedPurchaseShippingPaymentTx(tx, {
      purchaseOrderId: Number(previous.id),
      branchId,
      creatorId: Number(previous.createdBy),
      amount: toDbMoney(
        money(previous.shippingCost ?? "0").plus(
          money(previous.customsCost ?? "0"),
        ),
      ),
      shiftId: previous.shippingFundingShiftId,
    });
    if (recorded != null) {
      if (!sourceUnchanged)
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تعديل الشحن المدفوع",
            why: "مبلغ الشحن ومصدره مثبتان بإيصال وقيد نقدي فعلي",
            doThis:
              "اترك الشحن المدفوع كما هو؛ عالج أي استرداد من مسار تصحيح المصروف المرتبط",
          }),
        });
      return {
        shippingFundingSource: "DRAWER" as const,
        shippingFundingShiftId: previous.shippingFundingShiftId,
      };
    }
  }
  if (
    previous &&
    Number(previous.createdBy) !== actor.userId &&
    !sourceUnchanged
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر تعديل تصريح دفع الشحن",
        why: "تصريح الدفع ومصدره ومبلغه تخص منشئ الفاتورة، لا المحرر أو المعتمد",
        doThis: "اترك تصريح المنشئ كما هو، أو اطلب منه مراجعة الدفع ومصدره",
      }),
    });
  if (source === "ACCRUAL") {
    if (input.shippingShiftId != null)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر حفظ مصدر الشحن",
          why: "الشحن غير المدفوع لا يملك وردية صرف",
          doThis: "اختر غير مدفوع دون وردية، أو صرح بالدفع النقدي من درجك",
        }),
      });
    return {
      shippingFundingSource: "ACCRUAL" as const,
      shippingFundingShiftId: null,
    };
  }
  const amount = round2(
    money(input.shippingCost ?? "0").plus(money(input.customsCost ?? "0")),
  );
  if (!amount.gt(0) || amount.gte(PETTY_CASH_LIMIT_IQD))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر حفظ دفع الشحن من الدرج",
        why: "مبلغ الشحن يجب أن يكون موجباً وأقل من سقف النثرية",
        doThis:
          "صحح أجرة الشحن، أو استخدم مسار الصرف الإداري للمبلغ المتجاوز للسقف",
      }),
    });
  const creatorId = Number(previous?.createdBy ?? actor.userId);
  const shiftId =
    requestedShift ?? (await openShiftIdTx(tx, creatorId, branchId));
  const [shift] =
    shiftId == null
      ? []
      : await tx
          .select()
          .from(shifts)
          .where(eq(shifts.id, shiftId))
          .for("update")
          .limit(1);
  if (
    !shift ||
    shift.status !== "OPEN" ||
    Number(shift.branchId) !== branchId ||
    Number(shift.userId) !== creatorId
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذر توثيق دفع الشحن من الدرج",
        why: "مصدر الدفع ليس وردية مفتوحة تخص منشئ الفاتورة في فرعها",
        doThis:
          "حدد درجك الفعلي المفتوح؛ لا تستخدم درج المعتمد ولا تحول الدفع للخزينة تلقائياً",
      }),
    });
  }
  return {
    shippingFundingSource: "DRAWER" as const,
    shippingFundingShiftId: Number(shift.id),
  };
}

/** تسلسل سعر ضمني لعمود decimal(15,4) — نظير toDbRate في exchangeHouseService. */
const toDbRate = (x: Decimal): string =>
  x.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);

/**
 * حارس الأصناف القابلة للشراء — بكج أو صنف أمانة يُرفَض عند الإدخال لا عند الاستلام.
 * مُستخرَجٌ كي يحرس **الإنشاء والتعديل** معاً: تعديلٌ يُدخل بكجاً كان سيتجاوز حارس الإنشاء
 * ويتعثّر لاحقاً في `applyMovement` بعد جهد إدخالٍ كامل (بضاعةٌ على الرصيف بلا AP).
 */
async function assertPurchasableVariants(
  tx: Tx,
  uniqueVariantIds: number[],
): Promise<void> {
  if (!uniqueVariantIds.length) return;
  const flags = await tx
    .select({
      isBundle: products.isBundle,
      isService: products.isService,
      isConsignment: products.isConsignment,
      productType: products.productType,
      productName: products.name,
      sku: productVariants.sku,
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(inArray(productVariants.id, uniqueVariantIds));
  for (const f of flags) {
    if (f.isService || f.productType === "DIGITAL_CARD") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `تعذّر إدراج الصنف «${f.productName} — ${f.sku}» في أمر الشراء`,
          why: "لا يُشترى صنف خدمي أو بطاقة رقمية بأمر شراء مخزني",
          doThis: "أزل الصنف الخدمي أو البطاقة الرقمية واختر صنفاً مخزنياً مملوكاً",
        }),
      });
    }
    if (f.isBundle) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `لا يُشترى بكج مباشرةً: «${f.productName} — ${f.sku}». اشترِ مكوّناته فرادى.`,
      });
    }
    // بضاعة الأمانة: صنف أمانة يُستلم بسند إيداع لا بأمر شراء (يمنع ازدواج AP).
    if (f.isConsignment) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `صنف أمانة: «${f.productName} — ${f.sku}» — يُستلم بسند إيداع لا بأمر شراء.`,
      });
    }
  }
}

/**
 * تسمية صنفٍ مقروءة للرسائل — تُستدعى **في مسار الخطأ وحده** (استعلامٌ واحد لصنفٍ واحد) كي يعرف
 * المستخدم أيّ سطرٍ يُصحّح بدل رسالةٍ عامّة. تعذّر القراءة ⇒ المعرّف الخام (لا نُفشل رسالة خطأ).
 */
async function variantLabel(tx: Tx, variantId: number): Promise<string> {
  try {
    const [row] = await tx
      .select({ name: products.name, sku: productVariants.sku })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(eq(productVariants.id, variantId))
      .limit(1);
    if (!row) return `الصنف #${variantId}`;
    return row.sku ? `${row.name} — ${row.sku}` : String(row.name);
  } catch {
    return `الصنف #${variantId}`;
  }
}

/**
 * ضابط **مطابقة فاتورة المورّد**: القيمة المُعلَنة على ورقة المورّد يجب أن تساوي الإجماليَّ
 * المشتقّ من البنود بالضبط، وإلّا رُفض الحفظ.
 *
 * **الجذر (بلاغ المالك ١٧/٨/٢٦):** كانت الرسالة الوحيدة «إجمالي فاتورة المورد بالدولار لا يطابق
 * مجموع البنود» — بلا الرقمين ولا الفرق ولا سببٍ محتمل، فلا يعرف الموظّف أين يُصحّح؛ حتى إنّ
 * الشاشتين امتنعتا عن إرسال القيمة أصلاً هرباً من الرفض، فضاع الضابط كلّه وصار الأمر يُحفَظ بلا
 * أيّ تحقّقٍ من مستنده. الرسالة الآن **تشخيصيّة**: الرقمان والفرق واتّجاهه وسببه المعتاد.
 */
export async function readReferenceUsdRateTx(
  dbOrTx: DB | Tx,
  branchId: number,
  excludePurchaseOrderId?: number,
): Promise<string | null> {
  const recentBranch = await dbOrTx
    .select({
      id: purchaseOrders.id,
      agreedRate: purchaseOrders.agreedRate,
    })
    .from(purchaseOrders)
    .where(
      and(
        eq(purchaseOrders.branchId, branchId),
        eq(purchaseOrders.agreedCurrency, "USD"),
        inArray(purchaseOrders.status, ["CONFIRMED", "RECEIVED"]),
      ),
    )
    .orderBy(desc(purchaseOrders.id))
    .limit(20);
  const pickNormal = (rows: Array<{ id: number | string; agreedRate: string | null }>) => {
    const valid = rows
      .filter((r) => (excludePurchaseOrderId ? Number(r.id) !== excludePurchaseOrderId : true))
      .map((r) => (r.agreedRate != null ? money(r.agreedRate) : null))
      .filter(
        (r): r is Decimal =>
          r != null &&
          r.gte(USD_RATE_SANITY.MIN_NORMAL_IQD) &&
          r.lte(USD_RATE_SANITY.MAX_NORMAL_IQD),
      );
    if (!valid.length) return null;
    // نأخذ أحدث سعر معتمد طبيعي في السجلات (أو متوسط أحدث 5 أسعار متقاربة)
    return valid[0].toFixed(4);
  };
  const branchRef = pickNormal(recentBranch);
  if (branchRef) return branchRef;
  const recentCompany = await dbOrTx
    .select({
      id: purchaseOrders.id,
      agreedRate: purchaseOrders.agreedRate,
    })
    .from(purchaseOrders)
    .where(
      and(
        eq(purchaseOrders.agreedCurrency, "USD"),
        inArray(purchaseOrders.status, ["CONFIRMED", "RECEIVED"]),
      ),
    )
    .orderBy(desc(purchaseOrders.id))
    .limit(20);
  return pickNormal(recentCompany);
}

export async function assertUsdRateSanityTx(
  tx: Tx,
  opts: {
    branchId: number;
    agreedCurrency: string;
    agreedRate: Decimal | string | null | undefined;
    confirmAnomalousRate?: boolean;
    rateDeviationReason?: string | null;
    actor: Actor & { role?: string; isOwner?: boolean };
    excludePurchaseOrderId?: number;
  },
) {
  if (opts.agreedCurrency !== "USD" || opts.agreedRate == null) {
    return { anomalousConfirmed: false, sanity: null };
  }
  const referenceRate = await readReferenceUsdRateTx(
    tx,
    opts.branchId,
    opts.excludePurchaseOrderId,
  );
  const sanity = assessUsdRateSanity(opts.agreedRate, referenceRate);
  if (sanity.status === "ANOMALOUS") {
    if (!opts.confirmAnomalousRate) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "سعر صرف الدولار المدخل شاذ عن النطاق المعتاد",
          why: sanity.message ?? "سعر الصرف المدخل يخرج عن النطاق المتعارف عليه",
          doThis: sanity.suggestedRate
            ? `راجع السعر المدخل؛ هل تقصد ${sanity.suggestedRate} د.ع/$؟ صحّح السعر، أو فعّل التأكيد الاستثنائي للمدير/المالك مع ذكر السبب`
            : "صحّح سعر الصرف بالدينار لكل دولار، أو فعّل التأكيد الاستثنائي للمدير/المالك مع ذكر السبب",
        }),
      });
    }
    const canOverride =
      opts.actor.isOwner === true ||
      opts.actor.role === "admin" ||
      opts.actor.role === "manager";
    if (!canOverride) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تجاوز سعر الصرف الاستثنائي مقتصر على المدير أو المالك",
          why: "صلاحية حسابك لا تسمح بتمرير سعر صرف خارج النطاق المعتاد",
          doThis: "صحّح سعر الصرف إلى السعر الفعلي أو اطلب من المدير/المالك المراجعة",
        }),
      });
    }
    const deviationReason = opts.rateDeviationReason?.trim() ?? "";
    if (deviationReason.length < 5) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مطلوب سبب موثق لقبول سعر الصرف الاستثنائي",
          why: "النظام يوثق سبب الانحراف الحاد في سعر الصرف لأغراض التدقيق وحماية متوسط الكلفة",
          doThis: "اكتب سبباً واضحاً لا يقل عن 5 أحرف قبل الحفظ أو الإرسال للاعتماد",
        }),
      });
    }
    return { anomalousConfirmed: true, sanity };
  }
  return { anomalousConfirmed: false, sanity };
}

export async function computePurchaseUnitCostWarningsTx(
  dbOrTx: DB | Tx,
  lines: ReadonlyArray<{
    variantId: number;
    baseQuantity: number;
    total: string | number;
  }>,
) {
  const variantIds = Array.from(
    new Set(lines.map((l) => Number(l.variantId)).filter((id) => id > 0)),
  );
  if (!variantIds.length) return [];
  const variantRows = await dbOrTx
    .select({
      variantId: productVariants.id,
      costPrice: productVariants.costPrice,
      sku: productVariants.sku,
      variantName: productVariants.variantName,
      productName: products.name,
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(inArray(productVariants.id, variantIds));
  const byVariant = new Map(variantRows.map((v) => [Number(v.variantId), v]));
  const warnings: Array<{
    variantId: number;
    itemLabel: string;
    newUnitCostIqd: string;
    currentCostIqd: string;
    kind: "SHARP_DROP" | "SHARP_SPIKE";
    ratio: string | null;
    message: string;
  }> = [];
  for (const line of lines) {
    const baseQty = Number(line.baseQuantity);
    if (!Number.isFinite(baseQty) || baseQty <= 0) continue;
    const v = byVariant.get(Number(line.variantId));
    if (!v || v.costPrice == null || money(v.costPrice).lte(0)) continue;
    const newUnitCost = money(line.total).dividedBy(baseQty);
    const label = [v.productName, v.variantName].filter(Boolean).join(" — ") || `الصنف #${line.variantId}`;
    const check = assessUnitCostAnomaly(newUnitCost, v.costPrice, label);
    if (check.isAnomalous && check.kind !== "OK" && check.message) {
      warnings.push({
        variantId: Number(line.variantId),
        itemLabel: label,
        newUnitCostIqd: newUnitCost.toFixed(2),
        currentCostIqd: money(v.costPrice).toFixed(2),
        kind: check.kind,
        ratio: check.ratio,
        message: check.message,
      });
    }
  }
  return warnings;
}

export function assertSupplierInvoiceMatch(
  declaredRaw: string,
  expected: Decimal,
  currency: "IQD" | "USD",
): void {
  const declared = round2(money(declaredRaw));
  if (declared.lt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "قيمة فاتورة المورّد لا تصحّ أن تكون سالبة",
    });
  }
  const expectedR = round2(expected);
  if (declared.eq(expectedR)) return;
  const cur = currency === "USD" ? "$" : "د.ع";
  const diff = declared.minus(expectedR);
  const hint = diff.isNegative()
    ? "خصمٌ من المورّد لم يُدخَل، أو سعر وحدةٍ أعلى مما في الفاتورة"
    : "بندٌ لم يُدخَل، أو سعر وحدةٍ أقلّ مما في الفاتورة، أو أجرة شحنٍ مدرَجة في الفاتورة (تُدخَل في حقل الشحن)";
  throw new TRPCError({
    code: "BAD_REQUEST",
    message:
      `قيمة فاتورة المورّد (${declared.toFixed(2)} ${cur}) لا تطابق مجموع البنود ` +
      `(${expectedR.toFixed(2)} ${cur}) — الفرق ${diff.abs().toFixed(2)} ${cur}. السبب المعتاد: ${hint}.`,
  });
}

/**
 * توزيعُ مبلغٍ على بنودٍ **بنسبة قيمتها**، مع ضمانٍ صارم أنّ المجموع = الهدف بالضبط.
 *
 * التقريبُ لكلّ بندٍ على حدة يترك باقياً (سنتات) لا يصحّ أن يضيع ولا أن يُضاف من العدم (§٥:
 * «لا دينار يضيع بصمت»)، فيمتصّه **أكبرُ بندٍ قيمةً**. اختير الأكبر لا الأخير — كما في
 * `allocateLineTax` — لأنّ الباقي قد يفوق قيمةَ بندٍ صغيرٍ جداً في فاتورةٍ كثيرة البنود فيقلبه
 * سالباً؛ والأكبر يستوعبه دائماً. والاختيار حتميّ (أوّل أكبر) ⇒ إعادةُ حساب التعديل تُعطي نفس
 * التوزيع بالضبط، فلا ينجرف الأمر بمجرّد إعادة حفظه.
 */
function allocateByValue(grossLines: Decimal[], target: Decimal): Decimal[] {
  const grossTotal = grossLines.reduce((acc, g) => acc.plus(g), new Decimal(0));
  if (grossTotal.lte(0)) return grossLines.map(() => new Decimal(0));
  const allocated = grossLines.map((g) =>
    round2(g.times(target).dividedBy(grossTotal)),
  );
  let absorbIdx = -1;
  for (let i = 0; i < grossLines.length; i++) {
    if (
      grossLines[i].gt(0) &&
      (absorbIdx < 0 || grossLines[i].gt(grossLines[absorbIdx]))
    )
      absorbIdx = i;
  }
  if (absorbIdx >= 0) {
    const sum = allocated.reduce((acc, a) => acc.plus(a), new Decimal(0));
    allocated[absorbIdx] = round2(allocated[absorbIdx].plus(target.minus(sum)));
  }
  return allocated;
}

/**
 * حساب أسطر أمر الشراء وإجمالياته — **مصدر الحقيقة الحسابيّ الوحيد للإنشاء والتعديل معاً.**
 *
 * استُخرِج من `createPurchaseOrder` بلا أيّ تغيير سلوكيّ. سببُ الاستخراج بنيويّ: تعديلُ الأمر
 * يُعيد اشتقاق نفس الأعمدة (subtotal/tax/total/usdTotal/agreedRate وأسعار البنود الدينارية)،
 * ونسخُ الحساب في دالّتين يضمن انجرافاً: أيّ تصحيحٍ لقاعدة تقريبٍ أو لسعر تثبيتٍ يُطبَّق على
 * مسارٍ واحد فيُنتِج أمرَين متطابقَي المدخلات مختلفَي الإجمالي — والاستلام يقرأ الأعمدة المخزَّنة
 * فيُرحّل AP لا يطابق ما رآه المستخدم.
 */
async function computePurchaseDocument(tx: Tx, input: PurchaseDocumentInput) {
  const agreedCurrency = input.agreedCurrency ?? "IQD";
  const explicitUsdRate =
    agreedCurrency === "USD" && input.agreedRate != null
      ? money(input.agreedRate)
      : null;
  if (explicitUsdRate && explicitUsdRate.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "سعر صرف تثبيت الفاتورة يجب أن يكون موجباً",
    });
  }

  // عملةُ **أسعار البنود** ليست دائماً عملةَ الأمر: المسار القديم (agreedCurrency=USD بلا سعر
  // تثبيت) يُدخل أسعاراً دينارية و`usdTotal` مرجعاً إجمالياً فقط. الحاسم هو وجود سعر التثبيت.
  const linePriceCurrency: PriceCurrency = explicitUsdRate ? "USD" : "IQD";

  // ═══ تمريرة ١: قيم البنود **قبل خصم الفاتورة** بعملة المستند ═══════════════════
  // الخصم فاتوريّ لا سطريّ (هكذا يُحرّره المورّد)، فيلزم معرفةُ المجموع الإجماليّ قبل توزيعه ⇒
  // تمريرتان: الأولى تتحقّق وتحسب القيم الأصلية، والثانية تُنتج الصفوف الصافية.
  const gross: Array<{
    it: (typeof input.items)[number];
    baseQuantity: number;
    qty: Decimal;
    grossUnitDoc: Decimal;
    grossLineDoc: Decimal;
  }> = [];
  for (const it of input.items) {
    // PROC-01: حدّ ثقة الخدمة — money() لا يَرفض السالب وحده، فنَفحص الإشارة صراحةً
    // (الخدمة تُستدعى أيضاً من importService/seed لا الراوتر فقط ⇒ دفاع متعمّق إلزامي).
    if (money(it.unitPrice).lt(0))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "سعر الشراء لا يصحّ أن يكون سالباً",
      });
    if (money(it.quantity).lte(0))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "كمية الشراء يجب أن تكون موجبة",
      });
    // دقّة السعر حسب عملته (`shared/moneyPrecision`): الدينار منزلتان (عمود decimal(15,2))
    // والدولار أربع (عمود usdUnitPrice decimal(15,4)). **رفضٌ صريح لا قصٌّ صامت**: قصُّ 3.4566
    // إلى 3.46 يبدو نجاحاً بينما يُنقص ذمّة المورّد ويُسمّم WAVG لكلّ بيعةٍ لاحقة من الصنف.
    //
    // ⚠️ الفحص على **قيمةٍ حاضرة فقط**: القيمة الغائبة/الفارغة يعاملها `money()` صفراً منذ الأصل
    // (والراوتر يجعل الحقل إلزامياً أصلاً، فلا يبلغها إلا مستدعٍ مباشر). إقحامُها في فحص الدقّة
    // يُنتج رسالة «يقبل منزلتين» عن حقلٍ لم يُرسَل إطلاقاً — تشخيصٌ مضلِّل. والصيغُ التالفة يردّها
    // `money()` أعلاه برسالتها الصحيحة («قيمة غير صالحة») قبل الوصول إلى هنا.
    const rawUnitPrice =
      it.unitPrice == null ? "" : String(it.unitPrice).trim();
    if (
      rawUnitPrice !== "" &&
      !isWithinPriceDecimals(rawUnitPrice, linePriceCurrency)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: priceDecimalsMessage(
          linePriceCurrency,
          await variantLabel(tx, it.variantId),
          rawUnitPrice,
        ),
      });
    }
    const { baseQuantity } = await convertToBaseQuantity(
      tx,
      it.productUnitId,
      it.quantity,
      it.variantId,
    );
    const qty = money(it.quantity);
    const grossUnitDoc = money(it.unitPrice);
    gross.push({
      it,
      baseQuantity,
      qty,
      grossUnitDoc,
      grossLineDoc: round2(grossUnitDoc.times(qty)),
    });
  }

  // ═══ خصم فاتورة المورّد (0204) ═════════════════════════════════════════════════
  // يُدخَل بعملة المستند ويُوزَّع **بنسبة القيمة**، فتُخزَّن أعمدةُ المال صافيةً ⇒ الذمّة وتكلفةُ
  // المخزون ومرتجعُ الشراء تلتقطه بلا تغييرٍ في قرّائها (قرار المالك: «تكلفة الصنف = سعر المورّد
  // وحده» — وخصمُ المورّد جزءٌ من سعره، فيَنقص التكلفة لا يُسجَّل إيراداً).
  const grossSubtotalDoc = round2(
    sumMoney(gross.map((g) => g.grossLineDoc.toFixed(2))),
  );
  const discountDoc = round2(money(input.invoiceDiscount ?? "0"));
  const docSym = linePriceCurrency === "USD" ? "$" : "د.ع";
  if (discountDoc.lt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "خصم فاتورة المورّد لا يصحّ أن يكون سالباً",
    });
  }
  if (discountDoc.gt(grossSubtotalDoc)) {
    // خصمٌ يتجاوز البضاعة يقلب الذمّة والتكلفة سالبتَين — رفضٌ بالرقمين لا رسالةٌ عامّة.
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        `خصم فاتورة المورّد (${discountDoc.toFixed(2)} ${docSym}) يتجاوز قيمة البضاعة ` +
        `(${grossSubtotalDoc.toFixed(2)} ${docSym}) — راجع الخصم أو أسعار البنود.`,
    });
  }
  const netTargetDoc = grossSubtotalDoc.minus(discountDoc);
  const netLinesDoc = allocateByValue(
    gross.map((g) => g.grossLineDoc),
    netTargetDoc,
  );
  // نسبةُ الصافي إلى الإجماليّ: تُشتقّ منها **أسعار الوحدة** الصافية. لا نشتقّها من إجمالي السطر
  // مقسوماً على الكمّية: ذلك يُعيد تقريباً مركّباً يُزحزح سعر الدولار ذا الأربع منازل حتى بلا خصم.
  const discountRatio = grossSubtotalDoc.gt(0)
    ? netTargetDoc.dividedBy(grossSubtotalDoc)
    : new Decimal(1);
  const roundDocPrice = (x: Decimal) =>
    linePriceCurrency === "USD"
      ? x.toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
      : round2(x);

  // ═══ تمريرة ٢: الصفوف النهائية (صافيةً بعد الخصم) ══════════════════════════════
  const rows = [];
  const lineNets: string[] = [];
  const usdLineNets: string[] = [];
  const grossLineIqds: string[] = [];
  for (let i = 0; i < gross.length; i++) {
    const g = gross[i];
    // بلا خصم ⇒ النسبة ١ والسعر الصافي = الأصليّ **حرفياً** (صفر أثرٍ على السلوك القائم).
    const netUnitDoc = discountDoc.isZero()
      ? g.grossUnitDoc
      : roundDocPrice(g.grossUnitDoc.times(discountRatio));
    const netLineDoc = netLinesDoc[i];
    const usdUnitPrice = explicitUsdRate ? netUnitDoc : null;
    const usdLineNet = explicitUsdRate ? netLineDoc : null;
    // المسار الجديد: سعر البند المُدخل USD ويُحوّل بسعر التثبيت. المسار القديم بلا agreedRate
    // يبقى متوافقاً: unitPrice ديناري وusdTotal مرجع إجمالي فقط.
    // سعرُ الوحدة الدينارية يبقى ٢dp (عمودُه decimal(15,2)) — عرضٌ ومرجعُ تكلفةِ الوحدة عند الاستلام.
    const iqdUnitPrice = explicitUsdRate
      ? round2(netUnitDoc.times(explicitUsdRate))
      : netUnitDoc;
    // إجماليُّ السطر بالدينار يُترجَم من **إجمالي السطر بالدولار**، لا من سعر الوحدة بعد تقريبه:
    // الالتزام دولاريّ والدينارُ ترجمتُه بسعر التثبيت. الضربُ بعد التقريب كان يُراكم فرقَ التقريب
    // × الكمية (٥٠٠٠ وحدة × فرق ٠٫٤ د.ع = ٢٠٠٠ د.ع) فيخالف إجماليُّ الأمر فاتورةَ المورّد وذمّته.
    const lineNet = explicitUsdRate
      ? round2(netLineDoc.times(explicitUsdRate))
      : netLineDoc;
    lineNets.push(lineNet.toFixed(2));
    if (usdLineNet) usdLineNets.push(usdLineNet.toFixed(2));
    grossLineIqds.push(
      (explicitUsdRate
        ? round2(g.grossLineDoc.times(explicitUsdRate))
        : g.grossLineDoc
      ).toFixed(2),
    );
    rows.push({
      variantId: g.it.variantId,
      productUnitId: g.it.productUnitId,
      quantity: g.qty.toFixed(3),
      baseQuantity: g.baseQuantity,
      unitPrice: toDbMoney(iqdUnitPrice),
      total: lineNet.toFixed(2),
      usdUnitPrice: usdUnitPrice ? toDbRate(usdUnitPrice) : null,
      usdTotal: usdLineNet ? usdLineNet.toFixed(2) : null,
      // لقطةُ ورقة المورّد: السعر **قبل** الخصم. `null` بلا خصم ⇒ القارئ يسقط على `unitPrice`.
      listUnitPrice: discountDoc.isZero()
        ? null
        : toDbMoney(
            explicitUsdRate
              ? round2(g.grossUnitDoc.times(explicitUsdRate))
              : g.grossUnitDoc,
          ),
      usdListUnitPrice:
        discountDoc.isZero() || !explicitUsdRate
          ? null
          : toDbRate(g.grossUnitDoc),
    });
  }
  // PROC-03: نسبة الضريبة في [٠، ١٠٠] — تَمنع ضريبة سالبة تُخفّض الإجمالي/AP، أو نسبة شاذّة.
  const taxRate = money(input.taxRatePercent ?? "0");
  if (taxRate.lt(0) || taxRate.gt(100))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "نسبة الضريبة يجب أن تكون بين ٠ و١٠٠",
    });
  const subtotal = round2(sumMoney(lineNets));
  // الضريبة على الوعاء **بعد الخصم** (المعالجة القياسية: الخصم التجاريّ يُنقص وعاء الضريبة).
  const tax = round2(subtotal.times(taxRate).dividedBy(100));
  // الخصمُ بالدينار = فرقُ الإجماليَّين الدينارّيَين (للأمر الدولاريّ هو ترجمةُ خصمه بسعر التثبيت).
  const invoiceDiscountIqd = round2(
    round2(sumMoney(grossLineIqds)).minus(subtotal),
  );
  const usdInvoiceDiscountVal = explicitUsdRate ? discountDoc : null;

  // landed-cost (تكلفة الشحن/الكمرك): قرار المالك (٥/٨/٢٦) — تُخزَّن على الأمر وتُسجَّل مصروفَ
  // نقلٍ مستقلاً لحظة الاستلام (`receive.ts`)، فهي **خارج الإجمالي وخارج ذمّة المورّد** ولا تدخل
  // تكلفة الصنف (WAVG). الطرحُ خادميٌّ دفاعيٌّ (money لا يرفض السالب وحده). قرّب المكوّنين إلى ٢dp
  // **قبل** الاشتقاق والتخزين ⇒ الأعمدة المخزَّنة تطابق ما يقرأه الاستلام تماماً (Codex P2).
  const shippingCost = round2(money(input.shippingCost ?? "0"));
  const customsCost = round2(money(input.customsCost ?? "0"));
  if (shippingCost.lt(0))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "تكلفة الشحن لا تصحّ أن تكون سالبة",
    });
  if (customsCost.lt(0))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "تكلفة الكمرك لا تصحّ أن تكون سالبة",
    });
  const landed = round2(shippingCost.plus(customsCost));
  // التوزيع بنسبة القيمة يتطلّب قيمة بضاعة موجبة — لا وعاء للتوزيع عند subtotal=0 (كلّ الأسعار صفر).
  if (landed.gt(0) && subtotal.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "لا يمكن توزيع الشحن/الكمرك على أمر بقيمة بضاعة صفر",
    });
  }
  const total = round2(subtotal.plus(tax));

  // USD الجديد: الإجمالي يُشتق من البنود الأصلية وسعر التثبيت صريح. يبقى المسار القديم مدعوماً
  // للفواتير التاريخية/الاستدعاءات التي ترسل إجمالياً دولارياً بعد إدخال أسعار دينارية.
  let usdTotalVal: Decimal | null = null;
  let agreedRateVal: Decimal | null = null;
  let expectedInvoiceTotal = total; // الإجماليّ بعملة الأمر — مرجعُ مطابقة فاتورة المورّد.
  if (agreedCurrency === "USD") {
    const usdGoods = round2(sumMoney(usdLineNets));
    const usdTax = round2(usdGoods.times(taxRate).dividedBy(100));
    const expectedUsdInvoiceTotal = round2(usdGoods.plus(usdTax));
    usdTotalVal = explicitUsdRate
      ? expectedUsdInvoiceTotal
      : money(input.usdTotal ?? 0);
    if (usdTotalVal.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "المبلغ بالدولار (فاتورة المورد) يجب أن يكون موجباً",
      });
    }
    if (explicitUsdRate) {
      expectedInvoiceTotal = expectedUsdInvoiceTotal;
      // `usdTotal` مسارٌ قديمٌ يحمل نفس معنى `supplierInvoiceTotal` ⇒ يمرّ بالحارس نفسه برسالته
      // المُرقَّمة (كانت «لا يطابق مجموع البنود» عمياء: بلا رقمٍ ولا سببٍ ولا سبيلِ تسوية).
      if (input.usdTotal != null) {
        assertSupplierInvoiceMatch(
          input.usdTotal,
          expectedUsdInvoiceTotal,
          "USD",
        );
      }
    }
    agreedRateVal = explicitUsdRate ?? total.dividedBy(usdTotalVal);
  }

  // ضابط مطابقة فاتورة المورّد: يُفحَص بعملة **أسعار البنود** لا بـ`agreedCurrency` — فالمسار
  // القديم (USD بلا سعر تثبيت) أسعارُه دينارية وإجماليّه دينارّي، فمقارنتُه بعلامة «$» كانت
  // ستقارن رقمين بعملتين وتُسمّي الدينار دولاراً. `linePriceCurrency` هو المعيار الصادق الوحيد.
  if (
    input.supplierInvoiceTotal != null &&
    String(input.supplierInvoiceTotal).trim() !== ""
  ) {
    assertSupplierInvoiceMatch(
      input.supplierInvoiceTotal,
      expectedInvoiceTotal,
      linePriceCurrency,
    );
  }

  return {
    rows,
    subtotal,
    tax,
    taxRate,
    shippingCost,
    customsCost,
    total,
    agreedCurrency,
    usdTotalVal,
    agreedRateVal,
    invoiceDiscountIqd,
    usdInvoiceDiscountVal,
  };
}

async function purchaseCreationReplayTx(
  tx: Tx,
  key: string | undefined,
  hash: string,
) {
  if (!key) return null;
  const existing = await checkIdempotency(tx, "purchase.create", key, hash, {
    requireStoredHash: true,
  });
  if (existing == null) return null;
  const [saved] = await tx
    .select()
    .from(purchaseOrders)
    .where(eq(purchaseOrders.id, existing))
    .for("share")
    .limit(1);
  if (!saved)
    throw new TRPCError({
      code: "CONFLICT",
      message: "سجل إعادة الطلب يشير إلى أمر شراء غير موجود",
    });
  return {
    purchaseOrderId: existing,
    poNumber: saved.poNumber,
    total: String(saved.total),
    status: saved.status,
    version: Number(saved.version),
    revisionId:
      saved.currentRevisionId == null ? null : Number(saved.currentRevisionId),
    idempotent: true as const,
  };
}

export async function createPurchaseOrder(
  input: CreatePurchaseOrderInput & {
    confirmAnomalousRate?: boolean;
    rateDeviationReason?: string | null;
  },
  actor: Actor & { role?: string; isOwner?: boolean },
) {
  // دفاع الخدمة نفسها: لا يستطيع مستدعٍ داخلي/قديم تجاوز maker-checker بإنشاء أمر معتمد.
  if (input.status != null && input.status !== "DRAFT") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "إنشاء أمر الشراء يحفظ مسودة فقط؛ أرسله ثم اعتمده مستخدم مستقل من قائمة المشتريات",
    });
  }
  let requestHash: string | undefined;
  return withTx(async (tx) => {
    // IDEM-06: idempotency check — نفس clientRequestId يعيد نفس المعرّف بدل إنشاء أمر مزدوج.
    // المسار ج-٥ (١٧/٨): المفتاح وحده كان يُطابَق ⇒ طلبٌ بنفس المفتاح لكن **بمورّدٍ أو أسطرٍ أو
    // مبالغ مختلفة** يتلقّى «نجاحاً» ويُعاد له معرّف الأمر الأوّل بلا أن يُنفَّذ شيء: أمرُ شراءٍ
    // يظنّه المستخدم محفوظاً وهو غير موجود. صارت البصمة تشمل **كل حقلٍ يغيّر النتيجة** (الأسطر
    // مرتّبةً كي لا يُغيّر ترتيبُ العرض البصمةَ)، والاختلاف يُرفض صراحةً بـCONFLICT من
    // `checkIdempotency` بدل النجاح الكاذب.
    const payloadFingerprint = {
      supplierId: input.supplierId,
      branchId: input.branchId,
      settlementType: input.settlementType ?? "CREDIT",
      ...(input.tender !== undefined ? { tender: input.tender } : {}),
      ...(input.cashSource !== undefined
        ? {
            cashSource: input.cashSource
              ? {
                  mode: input.cashSource.mode,
                  shiftId: input.cashSource.shiftId ?? null,
                }
              : null,
          }
        : {}),
      status: "DRAFT",
      taxRatePercent: input.taxRatePercent ?? null,
      agreedCurrency: input.agreedCurrency ?? null,
      usdTotal: input.usdTotal ?? null,
      agreedRate: input.agreedRate ?? null,
      invoiceDiscount: input.invoiceDiscount ?? null,
      shippingCost: input.shippingCost ?? null,
      customsCost: input.customsCost ?? null,
      shippingFundingSource: input.shippingFundingSource ?? "ACCRUAL",
      shippingShiftId: input.shippingShiftId ?? null,
      items: [...input.items]
        .map((i) => ({
          variantId: i.variantId,
          productUnitId: i.productUnitId,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
        }))
        .sort(
          (a, b) =>
            a.variantId - b.variantId ||
            a.productUnitId - b.productUnitId ||
            a.quantity.localeCompare(b.quantity) ||
            a.unitPrice.localeCompare(b.unitPrice),
        ),
    };
    const payloadHash = idempotencyHash(payloadFingerprint);
    requestHash = payloadHash;
    const replay = await purchaseCreationReplayTx(
      tx,
      input.clientRequestId,
      payloadHash,
    );
    if (replay) return replay;

    // Cash source precedes branch/PO locks, matching payment and close lock order.
    const shippingSource = await captureShippingSourceTx(
      tx,
      input,
      actor,
      input.branchId,
    );
    const declaredTender = await capturePurchaseTenderTx(
      tx,
      {
        tender: input.tender,
        settlementType: input.settlementType ?? "CREDIT",
        supplierId: input.supplierId,
        branchId: input.branchId,
      },
      actor,
    );
    const declaredCashSource = declaredTender
      ? null
      : await captureOrderCashSourceTx(
          tx,
          input.settlementType ?? "CREDIT",
          input.cashSource,
          actor,
          input.branchId,
        );
    // نفس قفل الفرع الذي تبدأ به جلسة الجرد: يمنع سباق «التقاط نطاق OPENING ↔ إنشاء قائمة شراء».
    // إن سبق الجردُ، ينظف أمر الشراء العنصر الموجود أدناه؛ وإن سبق الشراءُ، يراه فلتر الجرد بعد القفل.
    const [branch] = await tx
      .select({ id: branches.id })
      .from(branches)
      .where(eq(branches.id, input.branchId))
      .for("update")
      .limit(1);
    if (!branch)
      throw new TRPCError({ code: "BAD_REQUEST", message: "الفرع غير موجود" });

    if (!input.items.length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "أمر الشراء بلا أصناف",
      });

    // بضاعة الأمانة (§٥-ط، الحارس ١ — أخطر باب ازدواج AP): لا أمر شراء لمورّد من نوع CONSIGNOR —
    // بضاعته تُستلم بسند إيداع لا بأمر شراء (وإلا نشأ دين عند الاستلام + دين ثانٍ عند البيع).
    const [sup] = await tx
      .select({
        kind: suppliers.supplierKind,
        isActive: suppliers.isActive,
        minOrderAmount: suppliers.minOrderAmount,
        leadTimeDays: suppliers.leadTimeDays,
      })
      .from(suppliers)
      .where(eq(suppliers.id, input.supplierId))
      .limit(1);
    if (!sup)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر انشاء امر الشراء",
          why: "المورد المحدد غير موجود في السجلات",
          doThis: "اختر موردا مسجلا ونشطا من قائمة الموردين ثم اعد المحاولة",
        }),
      });
    if (!sup.isActive)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر انشاء امر الشراء",
          why: "المورد المحدد معطل حاليا ولا يقبل اوامر شراء جديدة",
          doThis: "فعل المورد من شاشة الموردين اولا او اختر موردا نشطا اخر",
        }),
      });
    if (sup.kind === "CONSIGNOR")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "هذا مودِع أمانة — تُستلم بضاعته بسند إيداع من تبويب سندات الأمانة، لا بأمر شراء",
      });

    // gstack B5 (Bundle in PO ⇒ inventory limbo): البكج بلا مخزون ذاتي — تسجيله في أمر شراء يؤدّي إلى
    // فشل الاستلام بحاجز `applyMovement` بعد جهد إدخال كامل، وقد يترك بضاعة على الرصيف بلا AP. نرفض
    // عند الإدخال بدل التعثّر متأخّراً. `listForPurchase` يستبعده من المنتقيات، لكن الدفاع في العمق
    // على مستوى الخدمة يحرس المسارات الأخرى (استيراد/API خارجي/راوتر لا يمرّ بمنتقي الشاشة).
    const uniqueVariantIds = Array.from(
      new Set(input.items.map((it) => it.variantId)),
    );
    await assertPurchasableVariants(tx, uniqueVariantIds);

    const {
      rows,
      subtotal,
      tax,
      taxRate,
      shippingCost,
      customsCost,
      total,
      agreedCurrency,
      usdTotalVal,
      agreedRateVal,
      invoiceDiscountIqd,
      usdInvoiceDiscountVal,
    } = await computePurchaseDocument(tx, input);
    const rateSanityCheck = await assertUsdRateSanityTx(tx, {
      branchId: input.branchId,
      agreedCurrency,
      agreedRate: agreedRateVal,
      confirmAnomalousRate: input.confirmAnomalousRate,
      rateDeviationReason: input.rateDeviationReason,
      actor,
    });
    if (sup.minOrderAmount != null && money(sup.minOrderAmount).gt(0) && total.lt(money(sup.minOrderAmount))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "قيمة امر الشراء اقل من الحد الادنى المعتمد للمورد",
          why: `اجمالي الامر (${total.toFixed(2)} د.ع) يقل عن الحد الادنى المسجل لبطاقة المورد (${money(sup.minOrderAmount).toFixed(2)} د.ع)`,
          doThis: "زد كميات الطلب لبلوغ الحد الادنى للمورد او حدث سياسة الحد الادنى في بطاقة المورد",
        }),
      });
    }
    const resolvedOrderDate =
      input.orderDate && /^\d{4}-\d{2}-\d{2}$/.test(input.orderDate)
        ? new Date(`${input.orderDate}T12:00:00.000Z`)
        : new Date();
    const expectedDeliveryDate =
      input.expectedDeliveryDate && /^\d{4}-\d{2}-\d{2}$/.test(input.expectedDeliveryDate)
        ? new Date(`${input.expectedDeliveryDate}T00:00:00.000Z`)
        : input.expectedDeliveryDate === null
          ? null
          : sup.leadTimeDays != null && Number(sup.leadTimeDays) > 0
            ? new Date(resolvedOrderDate.getTime() + Number(sup.leadTimeDays) * 86_400_000)
            : null;
    const settlementType = input.settlementType ?? "CREDIT";
    if (agreedCurrency === "USD" && settlementType === "CASH") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن حفظ أمر شراءٍ دولاريّ بتسويةٍ نقدية",
          why: "فاتورة المورد الدولارية تُسدَّد من مسار الصيرفة، لا من صرف الخزينة المباشر",
          doThis:
            "اختر تسويةً آجلة لأمر الشراء، أو حوّل عملته إلى الدينار إن كانت التسوية نقدية",
        }),
      });
    }

    const ymd = toDateStr().replace(/-/g, "");
    const prefix = `PO-${input.branchId}-${ymd}-`;
    const counterKey = `purchase_order_${input.branchId}_${ymd}`;
    const seq = await nextCounterValue(tx, counterKey);
    const poNumber = prefix + String(seq).padStart(5, "0");

    const insRes = await tx.insert(purchaseOrders).values({
      poNumber,
      supplierId: input.supplierId,
      branchId: input.branchId,
      orderDate: resolvedOrderDate,
      subtotal: subtotal.toFixed(2),
      taxAmount: tax.toFixed(2),
      taxRatePercent: taxRate.toFixed(2),
      shippingCost: shippingCost.toFixed(2),
      customsCost: customsCost.toFixed(2),
      ...shippingSource,
      total: total.toFixed(2),
      settlementType,
      status: "DRAFT",
      agreedCurrency,
      usdTotal: usdTotalVal ? usdTotalVal.toFixed(2) : null,
      // خصم فاتورة المورّد (0204): إفصاحٌ وإعادةُ تحميلٍ للمحرّر — الأعمدة المالية مخزَّنة صافيةً
      // أصلاً، فلا يدخل هذا الحقل أيّ حساب (وإلّا خُصم مرّتين).
      invoiceDiscount: invoiceDiscountIqd.toFixed(2),
      usdInvoiceDiscount: usdInvoiceDiscountVal
        ? usdInvoiceDiscountVal.toFixed(2)
        : null,
      agreedRate: agreedRateVal ? toDbRate(agreedRateVal) : null,
      expectedDeliveryDate,
      notes: input.notes ?? null,
      createdBy: actor.userId,
    });
    const purchaseOrderId = extractInsertId(insRes);

    if (rows.length > 0) {
      await tx
        .insert(purchaseOrderItems)
        .values(rows.map((r) => ({ purchaseOrderId, ...r })));
    }
    const revision = await createPurchaseOrderRevisionTx(tx, {
      purchaseOrderId,
      actorUserId: actor.userId,
      reason: input.revisionReason?.trim() || "إنشاء أمر الشراء",
      dueDate: settlementType === "CREDIT" ? (input.dueDate ?? null) : null,
      cashSource: declaredCashSource,
      tender: declaredTender,
    });
    await replacePurchaseOrderRevisionAllocationsTx(tx, {
      branchId: input.branchId,
      revisionItems: revision.revisionItems,
      allocations: input.requisitionAllocations,
    });
    await tx
      .update(purchaseOrders)
      .set({
        currentRevisionId: revision.revisionId,
        lastEditedBy: actor.userId,
      })
      .where(eq(purchaseOrders.id, purchaseOrderId));
    const [governed] = await tx
      .select({ version: purchaseOrders.version })
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, purchaseOrderId))
      .limit(1);
    await appendPurchaseOrderEventTx(tx, {
      eventKey: `PO-CREATED:${input.clientRequestId ?? purchaseOrderId}`,
      purchaseOrderId,
      revisionId: revision.revisionId,
      branchId: input.branchId,
      eventType: "ORDER_CREATED",
      reason: input.revisionReason?.trim() || "إنشاء أمر الشراء",
      actorUserId: actor.userId,
      payload: {
        poNumber,
        version: governed.version,
        revisionNo: revision.revisionNo,
        ...(declaredCashSource ? { cashSource: declaredCashSource } : {}),
        ...(declaredTender ? { tender: declaredTender } : {}),
        ...(rateSanityCheck.anomalousConfirmed
          ? {
              anomalousRateConfirmed: true,
              rateDeviationReason: input.rateDeviationReason?.trim() ?? null,
            }
          : {}),
      },
    });
    if (shippingSource.shippingFundingSource === "DRAWER") {
      await recognizeShippingAndCustomsInTx(tx, {
        purchaseOrderId,
        poNumber,
        branchId: input.branchId,
        shippingCost: shippingCost.toFixed(2),
        customsCost: customsCost.toFixed(2),
        actor,
        creatorId: actor.userId,
        deterministicKey: `shipping-create:${purchaseOrderId}`,
        recognizedAt: new Date(),
        evidencePrefix: "PO-CREATION-SHIPPING",
        recordPaidDeclaration: true,
        shippingFundingSource: {
          mode: "DRAWER",
          shiftId: shippingSource.shippingFundingShiftId,
        },
      });
    }
    // قائمة الشراء غير الملغاة تخرج الصنف فوراً من أي جرد افتتاحي نشط في الفرع، حتى لو بدأ العد.
    await removeVariantsFromActiveOpeningStocktakes(
      tx,
      input.branchId,
      uniqueVariantIds,
    );
    // IDEM-06: سجّل مفتاح الـidempotency — طلب متزامن مكرّر يصطدم بالقيد الفريد فيُلغى (ROLLBACK).
    if (input.clientRequestId)
      await recordIdempotencyKey(
        tx,
        "purchase.create",
        input.clientRequestId,
        purchaseOrderId,
        payloadHash,
      );
    return {
      purchaseOrderId,
      poNumber,
      total: total.toFixed(2),
      status: "DRAFT" as const,
      version: Number(governed.version),
      revisionId: revision.revisionId,
      revisionNo: revision.revisionNo,
    };
  }).catch(async (error) => {
    // A simultaneous retry may have committed after our first snapshot. Recover
    // only after rollback using a fresh transaction; never gap-lock absent keys.
    if (input.clientRequestId && requestHash) {
      const replay = await withTx((tx) =>
        purchaseCreationReplayTx(tx, input.clientRequestId, requestHash!),
      );
      if (replay) return replay;
    }
    throw error;
  });
}

/** توافق اسمي: «التأكيد» صار إرسالاً وطلب اعتماد صفري الأثر، ولا يفتح الاستلام مباشرة. */
export async function confirmPurchaseOrder(
  input: ConfirmPurchaseOrderInput & {
    supplierInvoiceTotal?: string | null;
    requireInvoiceMatch?: boolean;
    confirmAnomalousRate?: boolean;
    rateDeviationReason?: string | null;
  },
  actor: Actor & { role?: string; isOwner?: boolean },
) {
  return submitPurchaseOrderForApproval(
    {
      purchaseOrderId: input.purchaseOrderId,
      expectedVersion: input.expectedVersion,
      reason: input.reason,
      requestKey: input.clientRequestId,
      supplierInvoiceTotal: input.supplierInvoiceTotal,
      requireInvoiceMatch: input.requireInvoiceMatch,
      confirmAnomalousRate: input.confirmAnomalousRate,
      rateDeviationReason: input.rateDeviationReason,
    },
    actor,
  );
}

/**
 * تعديل أمر شراء **قبل أيّ أثرٍ ماليّ أو مخزنيّ** — بنفس محرّر الإنشاء وبنفس الحساب.
 *
 * لماذا استبدالٌ كامل للبنود لا تعديلٌ سطراً سطراً: `createPurchaseOrder` لا يكتب قيداً ولا
 * مخزوناً ولا ذمّة — كلّ الأثر في `receivePurchase`. فما دام الأمر لم يُستلَم منه شيء ولا حمل
 * دفعة، فسطوره **مسوّدةٌ خالصة** لا مرجع لها من أيّ جدولٍ آخر، واستبدالها أبسط وأقلّ عرضةً
 * للانجراف من مطابقةٍ سطريّة. الحرّاس أدناه هي ما يضمن بقاءنا في تلك المنطقة الآمنة:
 *
 *   • الحالة ∈ {DRAFT, SENT} — CONFIRMED وما بعدها غير قابل للتعديل.
 *   • لا سطر بكمّيةٍ مستلَمة — ولو جزئياً (وإلّا صار للسطر مخزونٌ وقيدٌ يشير إليه).
 *   • لا دفعة مسجَّلة (ديناراً أو دولاراً) — الدفع لا يحدث إلّا مع الاستلام، فوجوده يعني
 *     أنّ الأمر غادر منطقة المسوّدة ولو لم يُعلَم استلامه.
 *
 * القفل بترتيب الإنشاء نفسه (الفرع ← الأمر) فلا دورةَ انتظارٍ مع مسارٍ آخر.
 */
export async function updatePurchaseOrder(
  input: UpdatePurchaseOrderInput & {
    confirmAnomalousRate?: boolean;
    rateDeviationReason?: string | null;
  },
  actor: Actor & { role?: string; isOwner?: boolean },
) {
  return withTx(async (tx) => {
    if (!input.items.length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "أمر الشراء بلا أصناف",
      });

    const poPreview = (
      await tx
        .select()
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, input.purchaseOrderId))
        .limit(1)
    )[0];
    if (!poPreview)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "أمر الشراء غير موجود",
      });
    assertPurchaseBranch(poPreview, actor);
    const nextSettlementType = input.settlementType ?? poPreview.settlementType;
    const shippingSource = await captureShippingSourceTx(
      tx,
      input,
      actor,
      Number(poPreview.branchId),
      poPreview,
    );
    const declaredTender = await capturePurchaseTenderTx(
      tx,
      {
        tender: input.tender,
        settlementType: nextSettlementType,
        supplierId: input.supplierId,
        branchId: Number(poPreview.branchId),
        previous: poPreview,
      },
      actor,
    );
    const declaredCashSource = declaredTender
      ? null
      : await captureOrderCashSourceTx(
          tx,
          nextSettlementType,
          input.cashSource,
          actor,
          Number(poPreview.branchId),
          poPreview,
        );

    // نفس قفل الفرع الذي يبدأ به الإنشاء والجرد: يحفظ ترتيب الأقفال (فرع ← أمر) ويمنع سباق
    // «التقاط نطاق OPENING ↔ تعديل قائمة الشراء».
    const [branch] = await tx
      .select({ id: branches.id })
      .from(branches)
      .where(eq(branches.id, Number(poPreview.branchId)))
      .for("update")
      .limit(1);
    if (!branch)
      throw new TRPCError({ code: "BAD_REQUEST", message: "الفرع غير موجود" });

    const po = (
      await tx
        .select()
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, input.purchaseOrderId))
        .for("update")
        .limit(1)
    )[0];
    if (!po)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "أمر الشراء غير موجود",
      });
    assertPurchaseBranch(po, actor);
    if (
      Number(po.version) !== input.expectedVersion ||
      Number(po.version) !== Number(poPreview.version)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تغيّر أمر الشراء؛ حدّث الصفحة ثم أعد المحاولة",
      });
    }
    if (po.status !== "DRAFT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "لا يُعدَّل إلا أمر شراء مسوّدة؛ أعده من مسار القرار أو أنشئ مراجعة جديدة محكومة",
      });
    }

    const existingItems = await tx
      .select({
        variantId: purchaseOrderItems.variantId,
        receivedBaseQuantity: purchaseOrderItems.receivedBaseQuantity,
      })
      .from(purchaseOrderItems)
      .where(eq(purchaseOrderItems.purchaseOrderId, input.purchaseOrderId));
    if (existingItems.some((i) => (i.receivedBaseQuantity ?? 0) > 0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "استُلمت بضاعة من هذا الأمر — لا يُعدَّل بعد الاستلام؛ استعمل مرتجع شراء",
      });
    }
    // دفاع متعمّق: الدفع للمورّد لا يقع إلّا مع الاستلام ⇒ وجودُه يعني أثراً مالياً قائماً.
    if (money(po.paidAmount).gt(0) || money(po.paidUsd ?? "0").gt(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "أمر الشراء عليه دفعة مسجَّلة — لا يمكن تعديله",
      });
    }

    // بضاعة الأمانة: تبديل المورّد إلى مودِع أمانة يفتح باب ازدواج AP نفسه الذي يحرسه الإنشاء.
    const [sup] = await tx
      .select({
        kind: suppliers.supplierKind,
        isActive: suppliers.isActive,
        minOrderAmount: suppliers.minOrderAmount,
      })
      .from(suppliers)
      .where(eq(suppliers.id, input.supplierId))
      .limit(1);
    if (!sup)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر تعديل امر الشراء",
          why: "المورد المحدد غير موجود في السجلات",
          doThis: "اختر موردا مسجلا ونشطا من قائمة الموردين ثم اعد المحاولة",
        }),
      });
    if (!sup.isActive)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تعديل امر الشراء",
          why: "المورد المحدد معطل حاليا ولا يقبل ربط اوامر شراء",
          doThis: "فعل المورد من شاشة الموردين اولا او اختر موردا نشطا اخر",
        }),
      });
    if (sup.kind === "CONSIGNOR")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "هذا مودِع أمانة — تُستلم بضاعته بسند إيداع من تبويب سندات الأمانة، لا بأمر شراء",
      });

    const nextVariantIds = Array.from(
      new Set(input.items.map((it) => it.variantId)),
    );
    await assertPurchasableVariants(tx, nextVariantIds);

    const {
      rows,
      subtotal,
      tax,
      taxRate,
      shippingCost,
      customsCost,
      total,
      agreedCurrency,
      usdTotalVal,
      agreedRateVal,
      invoiceDiscountIqd,
      usdInvoiceDiscountVal,
    } = await computePurchaseDocument(tx, input);
    const rateSanityCheck = await assertUsdRateSanityTx(tx, {
      branchId: Number(po.branchId),
      agreedCurrency,
      agreedRate: agreedRateVal,
      confirmAnomalousRate: input.confirmAnomalousRate,
      rateDeviationReason: input.rateDeviationReason,
      actor,
      excludePurchaseOrderId: input.purchaseOrderId,
    });
    if (sup.minOrderAmount != null && money(sup.minOrderAmount).gt(0) && total.lt(money(sup.minOrderAmount))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "قيمة امر الشراء بعد التعديل اقل من الحد الادنى للمورد",
          why: `اجمالي الامر (${total.toFixed(2)} د.ع) يقل عن الحد الادنى المسجل لبطاقة المورد (${money(sup.minOrderAmount).toFixed(2)} د.ع)`,
          doThis: "زد كميات الطلب لبلوغ الحد الادنى للمورد او حدث سياسة الحد الادنى في بطاقة المورد",
        }),
      });
    }
    const effectiveSettlementType = input.settlementType ?? po.settlementType;
    if (agreedCurrency === "USD" && effectiveSettlementType === "CASH") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن تعديل أمر شراءٍ نقديّ إلى عملة الدولار",
          why: "فاتورة المورد الدولارية تُسدَّد من مسار الصيرفة، لا من صرف الخزينة المباشر الذي يستعمله أمرٌ نقديّ",
          doThis:
            "أبقِ عملة الأمر بالدينار، أو حوّله إلى تسويةٍ آجلة أولاً إن كانت الفاتورة دولارية فعلاً",
        }),
      });
    }

    const previousRevisionId =
      po.currentRevisionId == null ? null : Number(po.currentRevisionId);
    const nextOrderDate =
      input.orderDate && /^\d{4}-\d{2}-\d{2}$/.test(input.orderDate)
        ? new Date(`${input.orderDate}T12:00:00.000Z`)
        : po.orderDate;
    const nextExpectedDeliveryDate =
      input.expectedDeliveryDate !== undefined
        ? input.expectedDeliveryDate && /^\d{4}-\d{2}-\d{2}$/.test(input.expectedDeliveryDate)
          ? new Date(`${input.expectedDeliveryDate}T00:00:00.000Z`)
          : null
        : po.expectedDeliveryDate;
    await tx
      .update(purchaseOrders)
      .set({
        supplierId: input.supplierId,
        settlementType: effectiveSettlementType,
        orderDate: nextOrderDate,
        expectedDeliveryDate: nextExpectedDeliveryDate,
        subtotal: subtotal.toFixed(2),
        taxAmount: tax.toFixed(2),
        taxRatePercent: taxRate.toFixed(2),
        shippingCost: shippingCost.toFixed(2),
        customsCost: customsCost.toFixed(2),
        ...shippingSource,
        total: total.toFixed(2),
        // الحالة تبقى كما هي: التعديل ليس اعتماداً ولا سحباً للاعتماد (لكلٍّ إجراؤه).
        agreedCurrency,
        usdTotal: usdTotalVal ? usdTotalVal.toFixed(2) : null,
        // خصم فاتورة المورّد (0204): إفصاحٌ وإعادةُ تحميلٍ للمحرّر — الأعمدة المالية مخزَّنة صافيةً
        // أصلاً، فلا يدخل هذا الحقل أيّ حساب (وإلّا خُصم مرّتين).
        invoiceDiscount: invoiceDiscountIqd.toFixed(2),
        usdInvoiceDiscount: usdInvoiceDiscountVal
          ? usdInvoiceDiscountVal.toFixed(2)
          : null,
        agreedRate: agreedRateVal ? toDbRate(agreedRateVal) : null,
        notes: input.notes !== undefined ? (input.notes ?? null) : po.notes,
        lastEditedBy: actor.userId,
        // بلا هذا السطر يبقى `version` ثابتاً بعد التعديل الناجح ⇒ فحص `expectedVersion` أعلاه
        // يفقد قدرته على كشف تعديلٍ متزامنٍ ثانٍ (تحديثٌ ضائع صامت — راجع نمط الترقيم في
        // purchaseCharges.ts/supplierPayments.ts/returnGovernance.ts/requisitions.ts).
        version: sql`${purchaseOrders.version} + 1`,
      })
      .where(eq(purchaseOrders.id, input.purchaseOrderId));

    await tx
      .delete(purchaseOrderItems)
      .where(eq(purchaseOrderItems.purchaseOrderId, input.purchaseOrderId));
    if (rows.length > 0) {
      await tx
        .insert(purchaseOrderItems)
        .values(
          rows.map((r) => ({ purchaseOrderId: input.purchaseOrderId, ...r })),
        );
    }

    // أهليّة الجرد الافتتاحيّ تتبع البنود لا الأمر: صنفٌ حُذف من الأمر يعود مؤهَّلاً للعدّ، وصنفٌ
    // أُضيف يخرج منه فوراً. الترتيب (استرجاعٌ ثمّ إخراج) يمنع إعادةَ إدخال صنفٍ باقٍ في الطرفين.
    const previousVariantIds = Array.from(
      new Set(existingItems.map((i) => Number(i.variantId))),
    );
    const nextVariantSet = new Set(nextVariantIds);
    const droppedVariantIds = previousVariantIds.filter(
      (id) => !nextVariantSet.has(id),
    );
    if (droppedVariantIds.length) {
      await restoreVariantsToActiveOpeningStocktakes(
        tx,
        Number(po.branchId),
        droppedVariantIds,
      );
    }
    await removeVariantsFromActiveOpeningStocktakes(
      tx,
      Number(po.branchId),
      nextVariantIds,
    );
    const revision = await createPurchaseOrderRevisionTx(tx, {
      purchaseOrderId: input.purchaseOrderId,
      actorUserId: actor.userId,
      reason: input.revisionReason,
      dueDate:
        effectiveSettlementType === "CREDIT"
          ? input.dueDate === undefined
            ? undefined
            : (input.dueDate ?? null)
          : null,
      cashSource: declaredCashSource,
      tender: declaredTender,
    });
    await replacePurchaseOrderRevisionAllocationsTx(tx, {
      branchId: Number(po.branchId),
      previousRevisionId,
      revisionItems: revision.revisionItems,
      allocations: input.requisitionAllocations,
    });
    await tx
      .update(purchaseOrders)
      .set({
        currentRevisionId: revision.revisionId,
        lastEditedBy: actor.userId,
      })
      .where(eq(purchaseOrders.id, input.purchaseOrderId));
    const [governed] = await tx
      .select({ version: purchaseOrders.version })
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, input.purchaseOrderId))
      .limit(1);
    await appendPurchaseOrderEventTx(tx, {
      eventKey: `PO-REVISION:${input.purchaseOrderId}:${revision.revisionNo}`,
      purchaseOrderId: input.purchaseOrderId,
      revisionId: revision.revisionId,
      branchId: Number(po.branchId),
      eventType: "REVISION_CREATED",
      reason: input.revisionReason,
      actorUserId: actor.userId,
      payload: {
        previousRevisionId,
        revisionNo: revision.revisionNo,
        previousVersion: input.expectedVersion,
        version: governed.version,
        ...(declaredCashSource ? { cashSource: declaredCashSource } : {}),
        ...(declaredTender ? { tender: declaredTender } : {}),
        ...(rateSanityCheck.anomalousConfirmed
          ? {
              anomalousRateConfirmed: true,
              rateDeviationReason: input.rateDeviationReason?.trim() ?? null,
            }
          : {}),
      },
    });

    if (
      shippingSource.shippingFundingSource === "DRAWER" &&
      po.shippingFundingSource !== "DRAWER"
    ) {
      await recognizeShippingAndCustomsInTx(tx, {
        purchaseOrderId: input.purchaseOrderId,
        poNumber: po.poNumber,
        branchId: Number(po.branchId),
        shippingCost: shippingCost.toFixed(2),
        customsCost: customsCost.toFixed(2),
        actor,
        creatorId: Number(po.createdBy),
        deterministicKey: `shipping-save:${po.id}:${revision.revisionNo}`,
        recognizedAt: new Date(),
        evidencePrefix: "PO-CREATION-SHIPPING",
        recordPaidDeclaration: true,
        shippingFundingSource: {
          mode: "DRAWER",
          shiftId: shippingSource.shippingFundingShiftId,
        },
      });
    }

    return {
      purchaseOrderId: input.purchaseOrderId,
      poNumber: po.poNumber,
      total: total.toFixed(2),
      status: po.status,
      version: Number(governed.version),
      revisionId: revision.revisionId,
      revisionNo: revision.revisionNo,
    };
  });
}

/**
 * إلغاء أمر شراء لم يُستلم منه شيء — قلب حالة خالص (createPurchaseOrder لا يكتب
 * أي قيد دفتر/AP/مخزون/إيصال؛ كل التأثيرات المالية والمخزنية تحدث في receivePurchase فقط).
 * أمرٌ استُلمت منه بضاعة يُعالَج بمرتجع شراء لا بالإلغاء.
 */
export interface RevisePurchaseOrderPaymentSourceInput {
  purchaseOrderId: number;
  expectedVersion: number;
  reason: string;
  tender?: PurchaseTenderInput | null;
  cashSource?: PurchaseCashSourceInput | null;
  clientRequestId?: string;
}

export async function revisePurchaseOrderPaymentSource(
  input: RevisePurchaseOrderPaymentSourceInput,
  actor: Actor,
) {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر حفظ مراجعة مصدر السداد",
        why: "سبب تصحيح مصدر السداد مطلوب بطول من 3 إلى 500 حرف",
        doThis: "اكتب سبباً واضحاً لتغيير مصدر السداد ثم أعد الحفظ",
      }),
    });
  }
  if (
    (input.tender == null && input.cashSource == null) ||
    (input.tender != null && input.cashSource != null)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر حفظ مراجعة مصدر السداد",
        why: "لم يُحدَّد مصدر سداد واحد واضح في الطلب",
        doThis: "اختر مصدر سداد واحداً (درج الوردية أو الخزينة أو بطاقة الشركة) ثم أعد المحاولة",
      }),
    });
  }

  return withTx(async (tx) => {
    const [poPreview] = await tx
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, input.purchaseOrderId))
      .limit(1);
    if (!poPreview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تصحيح مصدر السداد",
          why: "أمر الشراء المطلوب غير موجود",
          doThis: "تحقّق من رقم أمر الشراء وحدّث الصفحة ثم أعد المحاولة",
        }),
      });
    }
    assertPurchaseBranch(poPreview, actor);

    const [branch] = await tx
      .select({ id: branches.id })
      .from(branches)
      .where(eq(branches.id, Number(poPreview.branchId)))
      .for("update")
      .limit(1);
    if (!branch) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تصحيح مصدر السداد",
          why: "فرع أمر الشراء غير موجود في السجلات",
          doThis: "تحقّق من بيانات الفرع مع مدير النظام ثم أعد المحاولة",
        }),
      });
    }

    const [po] = await tx
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, input.purchaseOrderId))
      .for("update")
      .limit(1);
    if (!po) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تصحيح مصدر السداد",
          why: "أمر الشراء المطلوب غير موجود",
          doThis: "تحقّق من رقم أمر الشراء وحدّث الصفحة ثم أعد المحاولة",
        }),
      });
    }
    assertPurchaseBranch(po, actor);

    const opHash = idempotencyHash({
      purchaseOrderId: input.purchaseOrderId,
      expectedVersion: input.expectedVersion,
      reason,
      tender: input.tender ?? null,
      cashSource: input.cashSource ?? null,
    });
    if (input.clientRequestId) {
      const replayRevisionId = await checkIdempotency(
        tx,
        "purchase.order.revisePaymentSource",
        input.clientRequestId,
        opHash,
        { requireStoredHash: true },
      );
      if (replayRevisionId != null) {
        const shortageWarning = await computeCashPurchaseShortageSummaryTx(tx, po);
        return {
          purchaseOrderId: Number(po.id),
          poNumber: po.poNumber,
          status: po.status,
          version: Number(po.version),
          revisionId: replayRevisionId,
          shortageWarning,
          idempotent: true as const,
        };
      }
    }

    if (Number(po.version) !== input.expectedVersion) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر حفظ مراجعة مصدر السداد",
          why: "تغيّرت نسخة أمر الشراء من مستخدم أو إجراء آخر قبل الحفظ",
          doThis: "حدّث الصفحة لقراءة آخر نسخة من أمر الشراء ثم أعد المحاولة",
        }),
      });
    }
    if (po.status !== "DRAFT" && po.status !== "SENT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تصحيح مصدر السداد",
          why: "أمر الشراء ليس في حالة مسودة أو بانتظار الاعتماد قبل الترحيل",
          doThis: "راجع حالة أمر الشراء؛ الأوامر المرحَّلة أو الملغاة لا يُعدَّل مصدر سدادها",
        }),
      });
    }
    if (po.settlementType !== "CASH" || po.agreedCurrency === "USD") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تصحيح مصدر السداد النقدي",
          why: "تصحيح مصدر السداد النقدي متاح لأوامر الشراء النقدية بالدينار العراقي فقط",
          doThis: "استعمل مسار سداد الذمم للأوامر الآجلة أو مسار الصيرفة لأوامر الدولار",
        }),
      });
    }

    const existingItems = await tx
      .select({ receivedBaseQuantity: purchaseOrderItems.receivedBaseQuantity })
      .from(purchaseOrderItems)
      .where(eq(purchaseOrderItems.purchaseOrderId, input.purchaseOrderId));
    if (existingItems.some((item) => (item.receivedBaseQuantity ?? 0) > 0)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تغيير مصدر السداد",
          why: "تم استلام البضاعة على أمر الشراء بالفعل",
          doThis: "راجع مستندات الاستلام والقيود الفعلية المسجّلة على الأمر",
        }),
      });
    }
    if (money(po.paidAmount).gt(0) || money(po.paidUsd ?? "0").gt(0)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر استبدال مصدر السداد",
          why: "أمر الشراء عليه دفعة مالية مسجّلة بالفعل",
          doThis: "راجع سندات الدفع المرتبطة بالأمر بدلاً من تعديل مصدر السداد",
        }),
      });
    }

    const previousRevisionId =
      po.currentRevisionId == null ? null : Number(po.currentRevisionId);
    const prevTender = await readPurchaseTenderTx(
      tx,
      Number(po.id),
      previousRevisionId,
    );
    const actualEvidence = await loadPurchasePaymentEvidence(
      tx,
      {
        id: Number(po.id),
        branchId: Number(po.branchId),
        supplierId: Number(po.supplierId),
      },
      prevTender,
    );
    const activeReceipts = actualEvidence.filter(
      (r) =>
        r.status === "COMPLETED" &&
        (r.allocatedAmount == null || money(r.allocatedAmount).gt(0)),
    );
    if (activeReceipts.length > 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر تغيير مصدر سداد أمر الشراء",
          why: "يوجد سند دفع فعلي مكتمل مرتبط بهذا الأمر في الدفاتر",
          doThis:
            "راجع السند الفعلي المرتبط بالأمر؛ لا يُستبدل مصدر دفع نفّذ فعلاً",
        }),
      });
    }

    const declaredTender =
      input.tender != null
        ? await capturePurchaseTenderTx(
            tx,
            {
              tender: input.tender,
              settlementType: po.settlementType,
              supplierId: Number(po.supplierId),
              branchId: Number(po.branchId),
              previous: {
                id: Number(po.id),
                currentRevisionId: previousRevisionId,
                createdBy: po.createdBy == null ? null : Number(po.createdBy),
                supplierId: Number(po.supplierId),
                settlementType: po.settlementType,
              },
            },
            actor,
          )
        : null;
    const declaredCashSource = declaredTender
      ? null
      : await captureOrderCashSourceTx(
          tx,
          po.settlementType,
          input.cashSource,
          actor,
          Number(po.branchId),
          po,
        );

    await tx
      .update(purchaseOrders)
      .set({
        lastEditedBy: actor.userId,
        version: sql`${purchaseOrders.version} + 1`,
      })
      .where(eq(purchaseOrders.id, input.purchaseOrderId));

    const revision = await createPurchaseOrderRevisionTx(tx, {
      purchaseOrderId: input.purchaseOrderId,
      actorUserId: actor.userId,
      reason,
      allowHistoricalCycle: true,
      cashSource: declaredCashSource,
      tender: declaredTender,
    });
    await replacePurchaseOrderRevisionAllocationsTx(tx, {
      branchId: Number(po.branchId),
      previousRevisionId,
      revisionItems: revision.revisionItems,
      allocations: undefined,
    });
    await tx
      .update(purchaseOrders)
      .set({
        currentRevisionId: revision.revisionId,
        lastEditedBy: actor.userId,
      })
      .where(eq(purchaseOrders.id, input.purchaseOrderId));

    const [governed] = await tx
      .select({ version: purchaseOrders.version })
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, input.purchaseOrderId))
      .limit(1);

    await appendPurchaseOrderEventTx(tx, {
      eventKey: `PO-PAYMENT-SOURCE-REVISED:${input.purchaseOrderId}:${revision.revisionNo}`,
      purchaseOrderId: input.purchaseOrderId,
      revisionId: revision.revisionId,
      branchId: Number(po.branchId),
      eventType: "PAYMENT_SOURCE_REVISED",
      reason,
      actorUserId: actor.userId,
      payload: {
        previousRevisionId,
        revisionNo: revision.revisionNo,
        previousVersion: input.expectedVersion,
        version: Number(governed.version),
        ...(declaredCashSource ? { cashSource: declaredCashSource } : {}),
        ...(declaredTender ? { tender: declaredTender } : {}),
      },
    });

    let controlRequestId: number | null = null;
    if (po.status === "SENT") {
      await tx
        .update(purchaseOrderControlRequests)
        .set({
          status: "STALE",
          pendingGuard: null,
          reviewedBy: actor.userId,
          reviewReason: "أُلغي تلقائياً بسبب إنشاء مراجعة مصححة لمصدر السداد",
          reviewedAt: new Date(),
        })
        .where(
          and(
            eq(purchaseOrderControlRequests.purchaseOrderId, input.purchaseOrderId),
            eq(purchaseOrderControlRequests.kind, "APPROVE_REVISION"),
            eq(purchaseOrderControlRequests.status, "PENDING"),
          ),
        );
      const req = await requestPurchaseOrderControlTx(
        tx,
        {
          purchaseOrderId: input.purchaseOrderId,
          revisionId: revision.revisionId,
          expectedVersion: Number(governed.version),
          kind: "APPROVE_REVISION",
          requestKey: input.clientRequestId
            ? `revise-pay:${input.clientRequestId}`.slice(0, 64)
            : `revise-pay:${po.id}:r${revision.revisionNo}`,
          reason,
        },
        actor,
      );
      controlRequestId = req.requestId;
    }

    if (input.clientRequestId) {
      await recordIdempotencyKey(
        tx,
        "purchase.order.revisePaymentSource",
        input.clientRequestId,
        revision.revisionId,
        opHash,
      );
    }

    const shortageWarning = await computeCashPurchaseShortageSummaryTx(tx, {
      ...po,
      currentRevisionId: revision.revisionId,
    });
    return {
      purchaseOrderId: Number(po.id),
      poNumber: po.poNumber,
      status: po.status,
      version: Number(governed.version),
      revisionId: revision.revisionId,
      revisionNo: revision.revisionNo,
      controlRequestId,
      shortageWarning,
      idempotent: false as const,
    };
  });
}

export async function cancelPurchaseOrder(
  purchaseOrderId: number,
  actor: Actor & { role?: string },
) {
  void purchaseOrderId;
  void actor;
  throw new TRPCError({
    code: "BAD_REQUEST",
    message:
      "الإلغاء المباشر متوقف؛ أنشئ طلب CANCEL_ORDER ليعتمده مستخدم مستقل",
  });
}
