// نواة حساب تسعير الطباعة الرقمية — **دالّة نقيّة** (بلا DB/سياق) لتسهيل الاختبار.
//
// كل حساب مالي عبر decimal.js + money.ts (§٥: ممنوع parseFloat/Number على المال). المحمّل
// (index.ts) يقرأ الإعدادات من القاعدة ويحلّ المعرّفات إلى صفوف، ثم يستدعي هذه الدالّة.
//
// النموذج (ديجيتال، قرار المالك ٢٢/٧):
//   • صغير المقاس: الأوجه = النسخ × الصفحات × (١ أو ٢) ؛ كلفة الطباعة = الأوجه × سعر الوجه
//     (الورق مشمول) + [ورق مميّز] + التشطيب + التجهيز.
//   • عريض (فلكس): المساحة = العرض × الارتفاع × الكمية (م²) ؛ الكلفة = المساحة × سعر المتر +
//     التشطيب + التجهيز.
// السعر المقترح = الكلفة × (١+هامش٪) [MARGIN] أو الكلفة نفسها [DIRECT].
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { addQuantities, quantityNumber } from "@shared/quantity";
import type {
  DraftMaterialInput,
  PrintMaterialConsumptionBasis,
} from "@shared/workOrderInvoiceContract";
import { money, round2, sumMoney, toDbMoney } from "../money";
import type {
  CostLine,
  FinishingUnit,
  PaperUpchargeUnit,
  PricingMode,
  PrintEstimateInput,
  PrintEstimateResult,
} from "@shared/printPricing";

export type PrintMaterialBasisInput = PrintMaterialConsumptionBasis | "PER_UNIT";

export interface PrintMaterialBinding {
  materialVariantId?: number | null;
  consumptionBasis?: PrintMaterialBasisInput | null;
  consumptionFactor?: string | null;
}

/** إعدادات التسعير المحلولة (من الصفّ المفرد). */
export interface ResolvedPricingSettings {
  pricingMode: PricingMode;
  defaultMarginPercent: string;
  setupFee: string;
}

export interface ResolvedPaperUpcharge extends PrintMaterialBinding {
  name: string;
  unit: PaperUpchargeUnit;
  upcharge: string;
}
export interface ResolvedMedia extends PrintMaterialBinding {
  name: string;
  pricePerSqm: string;
}
export interface ResolvedFinishing extends PrintMaterialBinding {
  name: string;
  unit: FinishingUnit;
  price: string;
}

/** كل ما تحتاجه الدالّة النقيّة — يحلّه المحمّل من القاعدة مسبقاً. */
export interface ResolvedEstimateConfig {
  settings: ResolvedPricingSettings;
  /** صغير: سعر الوجه لـ(المقاس، النمط) — إلزاميّ لـSMALL. */
  facePrice?: string;
  /** ورق مميّز مختار (أو null). */
  paperUpcharge?: ResolvedPaperUpcharge | null;
  /** عريض: الوسيط المختار — إلزاميّ لـWIDE. */
  media?: ResolvedMedia;
  /** خيارات التشطيب المختارة (بالترتيب). */
  finishings: ResolvedFinishing[];
}

export type PrintEstimateWithMaterialsResult = PrintEstimateResult & {
  derivedMaterials: DraftMaterialInput[];
};

/** يُنسّق عدداً عربيّ العرض بلا كسور زائدة (للتفاصيل النصّية فقط — ليس مالاً). */
function n(x: Decimal | number | string): string {
  return new Decimal(x).toDecimalPlaces(3).toString();
}

function resolveMaterialQuantity(
  basis: PrintMaterialBasisInput,
  factorRaw: string | null | undefined,
  ctx: {
    units: number;
    faces?: number;
    sheets?: number;
    area?: Decimal;
  },
): number {
  const factor =
    factorRaw != null && factorRaw.trim() !== ""
      ? new Decimal(factorRaw)
      : new Decimal(1);
  if (!factor.isFinite() || factor.lte(0)) return 0;

  let baseDriver: Decimal;
  switch (basis) {
    case "PER_SQM":
      baseDriver = ctx.area ?? new Decimal(ctx.units);
      break;
    case "PER_SHEET":
      baseDriver = new Decimal(ctx.sheets ?? ctx.units);
      break;
    case "PER_FACE":
      baseDriver = new Decimal(ctx.faces ?? ctx.units);
      break;
    case "PER_JOB":
      baseDriver = new Decimal(1);
      break;
    case "PER_COPY":
    case "PER_UNIT":
    default:
      baseDriver = new Decimal(ctx.units);
      break;
  }

  const exact = baseDriver
    .times(factor)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  if (exact.lte(0)) return 0;
  return quantityNumber(exact);
}

/** يبني سطر تشطيب واحد: الكمّية حسب الوحدة (لكل نسخة/كمية × units، أو لكل شغلة ×١). */
function finishingLine(f: ResolvedFinishing, index: number, units: number): CostLine {
  const multiplier = f.unit === "PER_COPY" ? units : 1;
  const amount = round2(money(f.price).times(multiplier));
  return {
    key: `finishing:${index}`,
    label: `تشطيب: ${f.name}`,
    amount: toDbMoney(amount),
    detail: f.unit === "PER_COPY" ? `${toDbMoney(f.price)} × ${units}` : `${toDbMoney(f.price)} (للشغلة)`,
  };
}

/**
 * يحسب تقدير التسعير والمواد الخام المشتقّة من مدخلٍ وإعدادٍ محلولَين. **نقيّة** (لا آثار جانبية).
 * يرمي BAD_REQUEST عند نقص إعدادٍ إلزاميّ (سعر وجه/وسيط) — رسالة عربية واضحة.
 */
export function computePrintEstimate(
  input: PrintEstimateInput,
  config: ResolvedEstimateConfig,
): PrintEstimateWithMaterialsResult {
  const lines: CostLine[] = [];
  let units: number;
  let faces: number | undefined;
  let sheets: number | undefined;
  let areaSqm: string | undefined;
  let exactArea: Decimal | undefined;

  const byVariant = new Map<number, { baseQuantity: number; labelSnapshot: string }>();
  const appendMaterial = (
    binding: PrintMaterialBinding,
    defaultBasis: PrintMaterialBasisInput,
    label: string,
  ) => {
    const variantId =
      binding.materialVariantId != null ? Number(binding.materialVariantId) : 0;
    if (!Number.isSafeInteger(variantId) || variantId <= 0) return;
    const qty = resolveMaterialQuantity(
      binding.consumptionBasis ?? defaultBasis,
      binding.consumptionFactor,
      { units, faces, sheets, area: exactArea },
    );
    if (qty <= 0) return;
    const existing = byVariant.get(variantId);
    byVariant.set(variantId, {
      baseQuantity: existing ? addQuantities(existing.baseQuantity, qty) : qty,
      labelSnapshot: existing?.labelSnapshot ?? label,
    });
  };

  if (input.category === "SMALL") {
    if (config.facePrice == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يوجد سعر وجه مضبوط لهذا المقاس والنمط — أضِفه في إعدادات تسعير الطباعة أولاً.",
      });
    }
    // في الطباعة بوجهين (sides = 2): كل صفحتين تُطبعان على ورقة واحدة (ورقة واحدة = وجهان).
    sheets = input.copies * Math.ceil(input.pagesPerCopy / input.sides);
    faces = input.copies * input.pagesPerCopy;
    units = input.copies;

    // كلفة الطباعة (الورق مشمول في سعر الوجه).
    const printCost = round2(money(config.facePrice).times(faces));
    lines.push({
      key: "print",
      label: "كلفة الطباعة (الورق مشمول)",
      amount: toDbMoney(printCost),
      detail: `${faces} وجه × ${toDbMoney(config.facePrice)}`,
    });

    // ورق مميّز اختياريّ — زيادةٌ لكل وجه أو لكل ورقة.
    if (config.paperUpcharge) {
      const pu = config.paperUpcharge;
      const qty = pu.unit === "PER_FACE" ? faces : sheets;
      const amount = round2(money(pu.upcharge).times(qty));
      lines.push({
        key: "paper-upcharge",
        label: `ورق مميّز: ${pu.name}`,
        amount: toDbMoney(amount),
        detail: `${toDbMoney(pu.upcharge)} × ${qty} ${pu.unit === "PER_FACE" ? "وجه" : "ورقة"}`,
      });
      appendMaterial(pu, pu.unit, pu.name);
    }
  } else {
    if (config.media == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لم يُختَر وسيط طباعة عريضة صالح — أضِف الوسائط في إعدادات تسعير الطباعة أولاً.",
      });
    }
    units = input.quantity;
    // المساحة بالمتر المربّع (دقّة كاملة داخلياً؛ العرض ٣ منازل).
    const area = money(input.width).times(money(input.height)).times(input.quantity);
    exactArea = area;
    areaSqm = area.toDecimalPlaces(3).toString();

    const printCost = round2(money(config.media.pricePerSqm).times(area));
    lines.push({
      key: "print",
      label: `طباعة عريضة: ${config.media.name}`,
      amount: toDbMoney(printCost),
      detail: `${n(area)}م² × ${toDbMoney(config.media.pricePerSqm)}`,
    });
    appendMaterial(config.media, "PER_SQM", config.media.name);
  }

  // التشطيب (مشترك بين الفئتين) — units = النسخ (صغير) أو الكمية (عريض).
  config.finishings.forEach((f, i) => {
    lines.push(finishingLine(f, i, units));
    appendMaterial(f, f.unit, f.name);
  });

  // رسم التجهيز/التصميم (اختياريّ) — يُطبَّق افتراضياً إن كان > 0.
  const applySetup = input.applySetupFee !== false;
  if (applySetup && money(config.settings.setupFee).gt(0)) {
    lines.push({
      key: "setup",
      label: "رسم التجهيز/التصميم",
      amount: toDbMoney(config.settings.setupFee),
    });
  }

  const totalCost = sumMoney(lines.map((l) => l.amount));

  // الهامش والسعر المقترح.
  const mode = config.settings.pricingMode;
  const marginPercent =
    mode === "MARGIN"
      ? money(input.marginPercentOverride ?? config.settings.defaultMarginPercent)
      : new Decimal(0);
  const factor = new Decimal(1).plus(marginPercent.div(100));
  const suggestedPrice = mode === "MARGIN" ? round2(totalCost.times(factor)) : round2(totalCost);
  const unitPrice = units > 0 ? round2(money(suggestedPrice).div(units)) : round2(suggestedPrice);

  const derivedMaterials: DraftMaterialInput[] = Array.from(byVariant.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([variantId, item]) => ({
      variantId,
      baseQuantity: item.baseQuantity,
      labelSnapshot: item.labelSnapshot,
      source: "PRINT_CALCULATOR" as const,
    }));

  return {
    category: input.category,
    faces,
    sheets,
    areaSqm,
    units,
    lines,
    totalCost: toDbMoney(totalCost),
    pricingMode: mode,
    marginPercent: marginPercent.toDecimalPlaces(3).toString(),
    suggestedPrice: toDbMoney(suggestedPrice),
    unitPrice: toDbMoney(unitPrice),
    derivedMaterials,
  };
}
