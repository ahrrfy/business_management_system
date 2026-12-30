// استيراد المنتجات بالجملة (شجرة ٤ جداول): تجميع ← تحقّق ← كشف موجود ← تصنيف ← تنفيذ ذرّي.
// نموذج مبسّط آمن: كل productName = منتج واحد، متغيّراته بالـ sku، وحداته بالاسم، أسعاره بالفئة.
// الاستيراد يُنشئ منتجات جديدة فقط؛ الـ sku الموجود ⇒ تخطّي/فشل (التحديث عبر شاشة المنتج).
// استثناء واحد (ذهاب-إياب البدائل): المنتج الموجود تُدمَج عليه بدائل الباركود الجديدة من عمود
// «بدائل الباركود» دمجاً إضافياً غير متلف (لا حذف ولا تعديل لبدائل قائمة) — يجعل «تصدير ← تعديل
// في Excel ← إعادة استيراد» دورة كاملة، وإعادة استيراد الملف نفسه لا-عملية (idempotent).
import { TRPCError } from "@trpc/server";
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { appErrorMessage } from "@shared/errors";
import { checkVariantSanity } from "../../../shared/priceSanity";
import {
  branches,
  categories,
  productPrices,
  productUnitBarcodes,
  productUnits,
  productVariants,
  products,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { canCrossBranches } from "../../lib/branchAuthority";
import { logger } from "../../logger";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { localTodayDate } from "../dateRange";
import { setStock } from "../inventoryService";
import { postEntry } from "../ledgerService";
import { assertLegacyOpeningMutable } from "../openingBalance";
import { money, round2, toDbMoney } from "../money";
import { type Actor, requireDb, withTx } from "../tx";
import {
  barcodeComparisonKey,
  barcodeIdentityCandidates,
  barcodesEquivalent,
  canonicalizeBarcodeInput,
  canonicalizeBarcodeForStorage,
} from "../../../shared/barcodeNormalize";
import { acquireCatalogBarcodeWriteLock, findBarcodeClashes, normalizedMatchAny } from "../catalog/barcodeAliases";
import { priceTier, type ProductImportRow } from "./schemas";
import type { ImportOptions, ImportRowResult, ImportSummary } from "./types";
import {
  finalize,
  insertId,
  markWriteError,
  norm,
  uniq,
  writeErrorMessage,
} from "./helpers";

type UnitAgg = {
  unitName: string;
  conversionFactor: string;
  barcode?: string;
  // undefined = لم يُحدَّد في الملف؛ افتراضه المشروط يُحسم بعد التجميع (§٥.١).
  isBaseUnit: boolean | undefined;
  prices: Map<string, string>; // tier → price (مُطبَّع بـ toDbMoney لمقارنة تعارض حتمية)
  // بدائل الباركود المفكوكة من عمود «بدائل الباركود» — دمج إضافي (union) عبر صفوف نفس الوحدة.
  aliases: string[];
};
type VariantAgg = {
  sku: string;
  variantName?: string;
  color?: string;
  size?: string;
  costPrice: string;
  openingStock?: number;
  rowNumbers: number[];
  units: Map<string, UnitAgg>;
};
type ProductAgg = {
  productName: string;
  categoryName?: string;
  isCustomizable: boolean;
  rowNumbers: number[];
  variants: Map<string, VariantAgg>;
};

// خرائط الأسعار الصريحة (§٥.٣): retailPrice→RETAIL / wholesalePrice→WHOLESALE / governmentPrice→GOVERNMENT.
const EXPLICIT_PRICE_FIELDS = [
  ["retailPrice", "RETAIL"],
  ["wholesalePrice", "WHOLESALE"],
  ["governmentPrice", "GOVERNMENT"],
] as const;

/** يفكّ عمود «بدائل الباركود»: مفصولة بفاصلة عربية «،» أو لاتينية «,» أو «;» — مع إسقاط الفراغ والتكرار.
 *  (٤/٩، ١٥/٩) كل قيمة تُطبَّع بـ`canonicalizeBarcodeForStorage` (تقليم طرفيّ + طيّ الأرقام، **مع إبقاء
 *  المسافة الداخلية** بصيغة المصنع): استيراد Excel أكبرُ مصدرٍ لمسافةٍ طرفية أو أرقامٍ هندية ⇒ تُنظَّف الحواف
 *  دون تغيير التسلسل المرئيّ، والمطابقة تبقى عبر `barcodeNormalized`. */
function parseAliases(raw?: string): string[] {
  if (!raw) return [];
  return uniq(
    raw
      .split(/[،,;]/)
      .map((s) => canonicalizeBarcodeForStorage(s))
      .filter(Boolean),
  );
}

const productSkuKey = (productName: string, sku: string) =>
  `${productName.trim().toLowerCase()}\u0000${sku.trim()}`;

export async function importProducts(
  rows: ProductImportRow[],
  options: ImportOptions,
  actor: Actor,
): Promise<ImportSummary> {
  const onExisting = options.onExisting ?? "skip";
  const skipFailed = options.skipFailed ?? false;
  const db = requireDb();

  // بوابة الفرع للرصيد الافتتاحي الموجب (الدفعة ١): لا هبوط صامت على الفرع ١، ولا استيراد لفرع غير مخوّل.
  const hasPositiveOpeningStock = rows.some((r) => (r.openingStock ?? 0) > 0);
  if (options.branchId != null && actor.role !== undefined && !canCrossBranches(actor)) {
    if (!actor.branchId || actor.branchId <= 0 || actor.branchId !== options.branchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مخوّل باستيراد رصيد افتتاحي لفرع آخر",
          why: "صلاحية حسابك محصورة بفرعك المسند فقط",
          doThis: "اختر فرعك المسند أو تواصل مع المدير العام",
        }),
      });
    }
  }
  const targetBranchId =
    options.branchId ?? (actor.branchId > 0 ? actor.branchId : null);
  if (hasPositiveOpeningStock) {
    if (!targetBranchId || targetBranchId <= 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "يجب تحديد الفرع المستهدف للرصيد الافتتاحي",
          why: "يتضمّن ملف الاستيراد أرصدة افتتاحية موجبة ولا يوجد فرع مسند أو مختار صراحةً",
          doThis: "اختر الفرع المخوّل قبل تنفيذ الاستيراد",
        }),
      });
    }
    const [branchRow] = await db
      .select({ id: branches.id, isActive: branches.isActive })
      .from(branches)
      .where(eq(branches.id, targetBranchId))
      .limit(1);
    if (!branchRow || branchRow.isActive === false) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الفرع المستهدف للرصيد الافتتاحي غير موجود أو معطّل",
          why: `تعذّر التحقّق من الفرع #${targetBranchId} لاستقبال الرصيد الافتتاحي`,
          doThis: "اختر فرعاً نشطاً وصالحاً ثم أعد الاستيراد",
        }),
      });
    }
  }

  const failures = new Map<number, string>(); // rowNumber → سبب الفشل

  // ١) التجميع: productName → variants(sku) → units(name) → prices(tier) — مع كشف تعارض الصفوف المكرّرة.
  const groups = aggregateImportRows(rows, failures);

  // ٢) افتراض isBaseUnit المشروط (sku بصفّ واحد بلا تحديد ⇒ وحدته هي الأساس).
  applyBaseUnitDefaults(groups);

  // ٣) التحقّق على مستوى المتغيّر/الوحدة + تكرار الباركود داخل الملف.
  const batchBarcodes = validateProductGroups(groups, failures);

  // ٤) كشف الموجود في القاعدة: (اسم المنتج + SKU) + الباركود مع مالك وحدته.
  const { existingProductSkus, existingBarcodeOwner } =
    await detectExistingProducts(db, groups, batchBarcodes);

  // ٥) تصنيف كل مجموعة منتج: إنشاء / تخطّي / فشل.
  const { results, toCreate } = classifyProductGroups(
    groups,
    existingProductSkus,
    existingBarcodeOwner,
    failures,
    onExisting,
  );

  // ٥ب) دمج البدائل على الموجود (ذهاب-إياب): بدائل جديدة في الملف لمنتجات متخطّاة تُخطَّط
  // إدراجاتها هنا — يرقّي صفوف المتغيّر إلى updated أو يُفشلها عند تصادم، قبل بوابة «الكل أو لا شيء».
  const aliasInserts = await planAliasMergeForExisting(
    db,
    groups,
    existingProductSkus,
    results,
    onExisting,
  );

  const anyFailed = results.some((r) => r.status === "failed");
  if (
    options.dryRun ||
    (anyFailed && !skipFailed) ||
    (!toCreate.length && !aliasInserts.length)
  ) {
    return finalize("PRODUCTS", rows.length, results, false, options, actor);
  }

  // ٦) التنفيذ: إنشاء التصنيفات الناقصة ثم شجرة كل منتج (+ مخزونه الافتتاحي) + بدائل الدمج —
  // كله داخل معاملة واحدة (القيد الفريد uq_unit_barcode_alias يمسك سباق إدراج متزامن ⇒ ER_DUP_ENTRY).
  try {
    await withTx(async (tx) => {
      await acquireCatalogBarcodeWriteLock(tx);
      const codesToCommit: string[] = [];
      for (const p of toCreate) {
        for (const v of Array.from(p.variants.values())) {
          for (const u of Array.from(v.units.values())) {
            if (u.barcode) codesToCommit.push(u.barcode);
            codesToCommit.push(...u.aliases);
          }
        }
      }
      for (const a of aliasInserts) codesToCommit.push(a.barcode);
      if (codesToCommit.length) {
        const freshClashes = await findBarcodeClashes(tx, codesToCommit, { forShare: true });
        if (freshClashes[0]) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: `تعذّر إتمام استيراد الأصناف لتعارض الباركود «${freshClashes[0].code}»`,
              why: `الباركود «${freshClashes[0].code}» أُدرج للتوّ في «${freshClashes[0].takenBy}» أثناء الاستيراد`,
              doThis: "صحّح الباركود المتعارض في ملف الاستيراد ثم أعد تشغيل الاستيراد",
            }),
          });
        }
      }
      await persistProductsInTx(tx, toCreate, actor, targetBranchId);
      if (aliasInserts.length) {
        await tx
          .insert(productUnitBarcodes)
          .values(
            aliasInserts.map((a) => ({
              productUnitId: a.productUnitId,
              barcode: a.barcode,
              createdBy: actor.userId,
            })),
          );
      }
    });
  } catch (e) {
    // الرسالة الخام تُسجَّل كاملة للتشخيص وتُعرَّب للواجهة (لا نصّ SQL/قيود/بيانات صفوف للمستخدم).
    logger.error({ err: e }, "فشل كتابة دفعة استيراد المنتجات");
    return finalize(
      "PRODUCTS",
      rows.length,
      markWriteError(results, writeErrorMessage(e)),
      false,
      options,
      actor,
    );
  }
  return finalize("PRODUCTS", rows.length, results, true, options, actor);
}

/** ① التجميع: productName → variants(sku) → units(name) → prices(tier) — مع كشف تعارض الصفوف المكرّرة. */
function aggregateImportRows(
  rows: ProductImportRow[],
  failures: Map<number, string>,
): Map<string, ProductAgg> {
  const groups = new Map<string, ProductAgg>();
  for (const r of rows) {
    const pName = r.productName.trim();
    let p = groups.get(pName);
    if (!p) {
      p = {
        productName: pName,
        categoryName: norm(r.categoryName) ?? undefined,
        isCustomizable: !!r.isCustomizable,
        rowNumbers: [],
        variants: new Map(),
      };
      groups.set(pName, p);
    }
    p.rowNumbers.push(r.rowNumber);

    // sku اختياري في الملف: البديل التلقائي = الباركود (§٥.١)؛ كلاهما غائب ⇒ فشل الصف (ويُفشل المنتج كاملاً).
    const sku = norm(r.sku) ?? norm(r.barcode);
    if (!sku) {
      failures.set(r.rowNumber, "حدّد SKU أو الباركود");
      continue;
    }

    const vName = norm(r.variantName) ?? undefined;
    const vColor = norm(r.color) ?? undefined;
    const vSize = norm(r.size) ?? undefined;
    let v = p.variants.get(sku);
    if (!v) {
      v = {
        sku,
        variantName: vName,
        color: vColor,
        size: vSize,
        costPrice: r.costPrice,
        rowNumbers: [],
        units: new Map(),
      };
      p.variants.set(sku, v);
    } else if (
      v.variantName !== vName ||
      v.color !== vColor ||
      v.size !== vSize ||
      v.costPrice !== r.costPrice
    ) {
      // صفّ آخر لنفس الـ SKU بقيم متغيّر متعارضة ⇒ لا تَدمج بصمت (قد يكون خطأ إدخال في التكلفة).
      failures.set(
        r.rowNumber,
        `قيم متعارضة لنفس الـ SKU «${sku}» (التكلفة/الاسم/اللون/المقاس)`,
      );
    }
    v.rowNumbers.push(r.rowNumber);

    // المخزون الافتتاحي على مستوى المتغيّر: قيمتان مختلفتان لنفس الـ SKU ⇒ تعارض لا دمج صامت.
    if (r.openingStock !== undefined) {
      if (v.openingStock !== undefined && v.openingStock !== r.openingStock) {
        failures.set(
          r.rowNumber,
          `قيم متعارضة للمخزون الافتتاحي لنفس الـ SKU «${sku}»`,
        );
      } else {
        v.openingStock = r.openingStock;
      }
    }

    const uBarcode = canonicalizeBarcodeForStorage(r.barcode ?? "") || undefined; // حرفيّاً بصيغة المصنع (يُبقي المسافة)
    const rowAliases = parseAliases(r.barcodeAliases);
    let u = v.units.get(r.unitName);
    if (!u) {
      u = {
        unitName: r.unitName,
        conversionFactor: r.conversionFactor,
        barcode: uBarcode,
        isBaseUnit: r.isBaseUnit,
        prices: new Map(),
        aliases: rowAliases,
      };
      v.units.set(r.unitName, u);
    } else if (
      u.conversionFactor !== r.conversionFactor ||
      (u.isBaseUnit ?? false) !== (r.isBaseUnit ?? false) ||
      u.barcode !== uBarcode
    ) {
      // وحدة مكرّرة بقيم متعارضة (معامل/أساس/باركود) ⇒ أفشِل بدل الدمج الصامت (المعامل يحكم حساب المخزون).
      failures.set(
        r.rowNumber,
        `قيم متعارضة للوحدة «${r.unitName}» داخل الـ SKU «${sku}»`,
      );
    } else {
      // البدائل إضافية بطبيعتها ⇒ دمج union عبر صفوف نفس الوحدة (لا تعارض).
      for (const a of rowAliases) if (!u.aliases.includes(a)) u.aliases.push(a);
    }

    // دمج الأسعار: الحقول الصريحة الثلاثة + (priceTier/price) القديمة للتوافق — سعر 0/فارغ ⇒ تخطَّ الفئة (§٥.٣).
    const setUnitPrice = (tier: string, raw: string, rn: number) => {
      if (money(raw).isZero()) return; // 0 = لا سعر لهذه الفئة في النظام القديم
      const val = toDbMoney(raw); // تطبيع نصّي ⇒ مقارنة تعارض حتمية («2.0» ≡ «2.00»)
      const prev = u.prices.get(tier);
      if (prev != null && prev !== val)
        failures.set(rn, `سعر متعارض للفئة ${tier} في الوحدة «${u.unitName}»`);
      else u.prices.set(tier, val);
    };
    for (const [field, tier] of EXPLICIT_PRICE_FIELDS) {
      const raw = r[field];
      if (raw !== undefined) setUnitPrice(tier, raw, r.rowNumber);
    }
    if (r.priceTier) {
      if (!r.price) failures.set(r.rowNumber, "السعر مطلوب مع وجود فئة السعر");
      else setUnitPrice(r.priceTier, r.price, r.rowNumber);
    }
  }
  return groups;
}

/**
 * ② افتراض isBaseUnit المشروط (§٥.١ — بعد التجميع لا في zod، لأن التحقق الصفّي لا يرى سياق المجموعة):
 * sku بصفّ واحد بلا تحديد ⇒ وحدته هي الأساس (ملف الأصناف: الكود فريد ١٠٠٪ ⇒ هذا هو المسار الفعلي).
 * صفّان فأكثر كلاهما بلا تحديد ⇒ يفشلان برسالة «وحدة أساس واحدة بالضبط» — سلوك منصوص لا عرَضي.
 */
function applyBaseUnitDefaults(groups: Map<string, ProductAgg>): void {
  for (const p of Array.from(groups.values())) {
    for (const v of Array.from(p.variants.values())) {
      if (v.rowNumbers.length === 1) {
        const only = Array.from(v.units.values())[0];
        if (only && only.isBaseUnit === undefined) only.isBaseUnit = true;
      }
    }
  }
}

/** ③ التحقّق على مستوى المتغيّر/الوحدة + تكرار الباركود داخل الملف. يُعيد خريطة الباركود → صفوف مالكه. */
function validateProductGroups(
  groups: Map<string, ProductAgg>,
  failures: Map<number, string>,
): Map<string, number[]> {
  const batchBarcodes = new Map<string, number[]>(); // barcode → صفوف المتغيّر المالك
  for (const p of Array.from(groups.values())) {
    for (const v of Array.from(p.variants.values())) {
      const baseUnits = Array.from(v.units.values()).filter(
        (u) => !!u.isBaseUnit,
      );
      if (baseUnits.length !== 1) {
        for (const rn of v.rowNumbers)
          failures.set(rn, `المتغيّر «${v.sku}» يحتاج وحدة أساس واحدة بالضبط`);
      }
      const sanityBlockers = checkVariantSanity(
        v.costPrice,
        Array.from(v.units.values()).map((u) => ({
          unitName: u.unitName,
          conversionFactor: u.conversionFactor,
          isBaseUnit: !!u.isBaseUnit,
          retail: u.prices.get("RETAIL") ?? null,
          wholesale: u.prices.get("WHOLESALE") ?? null,
          government: u.prices.get("GOVERNMENT") ?? null,
        })),
      ).filter((issue) => issue.level === "blocker");
      if (sanityBlockers.length) {
        const message = `شذوذ مالي حاجب في «${v.sku}»: ${sanityBlockers[0].message}`;
        for (const rn of v.rowNumbers)
          if (!failures.has(rn)) failures.set(rn, message);
      }
      for (const u of Array.from(v.units.values())) {
        const f = Number(u.conversionFactor);
        if (u.isBaseUnit && f !== 1) {
          for (const rn of v.rowNumbers)
            if (!failures.has(rn))
              failures.set(
                rn,
                `وحدة الأساس «${u.unitName}» يجب أن يكون معامل تحويلها ١`,
              );
        }
        const invalidPositiveInt =
          !/^[1-9]\d*$/.test(u.conversionFactor.trim()) || !Number.isInteger(f) || f < 1;
        const nonBaseFactorMustExceedOne =
          !u.isBaseUnit && (u.isBaseUnit === false || baseUnits.length === 1) && f <= 1;
        if (!u.isBaseUnit && (invalidPositiveInt || nonBaseFactorMustExceedOne)) {
          for (const rn of v.rowNumbers)
            if (!failures.has(rn))
              failures.set(
                rn,
                `معامل تحويل «${u.unitName}» يجب أن يكون عدداً صحيحاً أكبر من ١`,
              );
        }
        if (u.barcode) {
          const keys = barcodeIdentityCandidates(u.barcode).map(barcodeComparisonKey);
          const prevRows = keys.map((k) => batchBarcodes.get(k)).find(Boolean);
          if (prevRows) {
            for (const rn of v.rowNumbers)
              failures.set(rn, `الباركود «${u.barcode}» مكرّر داخل الملف`);
            for (const rn of prevRows)
              failures.set(rn, `الباركود «${u.barcode}» مكرّر داخل الملف`);
          } else {
            for (const k of keys) batchBarcodes.set(k, v.rowNumbers);
          }
        }
        for (const alias of u.aliases) {
          if (alias.length > 64) {
            for (const rn of v.rowNumbers)
              failures.set(rn, `البديل «${alias}» أطول من ٦٤ خانة`);
            continue;
          }
          if (u.barcode && barcodesEquivalent(alias, u.barcode)) {
            for (const rn of v.rowNumbers)
              failures.set(
                rn,
                `البديل «${alias}» يطابق الباركود الأساسي لنفس الوحدة — احذفه من عمود البدائل`,
              );
            continue;
          }
          const aliasKeys = barcodeIdentityCandidates(alias).map(barcodeComparisonKey);
          const prevRows = aliasKeys.map((k) => batchBarcodes.get(k)).find(Boolean);
          if (prevRows) {
            for (const rn of v.rowNumbers)
              failures.set(rn, `الباركود «${alias}» مكرّر داخل الملف`);
            for (const rn of prevRows)
              failures.set(rn, `الباركود «${alias}» مكرّر داخل الملف`);
          } else {
            for (const k of aliasKeys) batchBarcodes.set(k, v.rowNumbers);
          }
        }
      }
    }
  }
  return batchBarcodes;
}

/**
 * ④ كشف الموجود في القاعدة: (اسم المنتج + SKU) + الباركود مع مالك وحدته —
 * الباركود الموجود لمتغيّرٍ من المنتج نفسه ليس «تعارضاً» بل إعادةُ استيراد منتجٍ سبق إنشاؤه:
 * ملف المالك بلا عمود SKU ⇒ sku=الباركود لكل صف، فبدون تمييز المالك كانت إعادة الاستيراد
 * تُصنَّف «فاشل: باركود مُستخدَم» وتُوقف بقية الدفعات (نقيض «إعادة التشغيل آمنة» — §٤.٣.٤-د).
 */
async function detectExistingProducts(
  db: ReturnType<typeof requireDb>,
  groups: Map<string, ProductAgg>,
  batchBarcodes: Map<string, number[]>,
): Promise<{
  existingProductSkus: Set<string>;
  existingBarcodeOwner: Map<string, string>;
}> {
  const allSkus = uniq(
    Array.from(groups.values()).flatMap((p) => Array.from(p.variants.keys())),
  );
  const allBarcodes = Array.from(batchBarcodes.keys());
  const productNames = Array.from(groups.keys());
  const existingProductSkus = new Set<string>();
  const existingBarcodeOwner = new Map<string, string>(); // barcode → (productName + sku) المالك في القاعدة
  if (allSkus.length) {
    const rows = await db
      .select({ productName: products.name, sku: productVariants.sku })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(inArray(productVariants.sku, allSkus));
    const wantedProducts = new Set(
      productNames.map((name) => name.trim().toLowerCase()),
    );
    for (const e of rows) {
      if (wantedProducts.has(e.productName.trim().toLowerCase())) {
        existingProductSkus.add(productSkuKey(e.productName, e.sku));
      }
    }
  }
  if (allBarcodes.length) {
    for (const e of await db
      .select({
        barcode: productUnits.barcode,
        productName: products.name,
        sku: productVariants.sku,
      })
      .from(productUnits)
      .innerJoin(
        productVariants,
        eq(productUnits.variantId, productVariants.id),
      )
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(inArray(productUnits.barcode, allBarcodes)))
      if (e.barcode)
        existingBarcodeOwner.set(
          e.barcode,
          productSkuKey(e.productName, e.sku),
        );
    // نفس الفضاء يشمل جدول البدائل: باركود الملف (أساسياً أو بديلاً) الموجود بديلاً في القاعدة
    // يملكه صاحب وحدته — الأساسيّ يسبق البديل عند التصادم النظري (ثابت التفرّد يمنعه أصلاً).
    for (const e of await db
      .select({
        barcode: productUnitBarcodes.barcode,
        productName: products.name,
        sku: productVariants.sku,
      })
      .from(productUnitBarcodes)
      .innerJoin(
        productUnits,
        eq(productUnitBarcodes.productUnitId, productUnits.id),
      )
      .innerJoin(
        productVariants,
        eq(productUnits.variantId, productVariants.id),
      )
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(inArray(productUnitBarcodes.barcode, allBarcodes)))
      if (!existingBarcodeOwner.has(e.barcode))
        existingBarcodeOwner.set(
          e.barcode,
          productSkuKey(e.productName, e.sku),
        );

    // (٤/٩، مراجعة Codex P1) صفوفٌ إرثيّةٌ مخزَّنةٌ ملوّثة (أرقامٌ عربية-هندية أو فراغٌ طرفيّ) تتطبّع إلى
    // أحد باركودات الملف لا تلتقطها المساواةُ الخامّة أعلاه ⇒ يُدرَج الشكلُ النظيف لسلعةٍ أخرى فيصير
    // لباركودٍ واحدٍ منطقيّاً مالكان. نلتقطها عبر العمود المُطبَّع ونُفهرسها بالمفتاح الذي يفتّش عنه
    // `classifyProductGroups` (باركود الملف بحالته). الحالة الغالبة (كتالوج نظيف) لا تُرجع صفوفاً إضافية.
    // ⚠️ (١٥/٩، مراجعة Codex P1) يُفتَح بمفتاح **الهوية المُطبَّعة** لا صيغة الملف المخزَّنة: بعد صون
    // مسافة المصنع صار باركود الملف «1  0172» يحمل مسافةً، فلو فُهرِس بـ`toLowerCase()` وحده (يُبقيها)
    // لَفشل الاستعلامُ المُطبَّع أدناه (يُسقط المسافة) في إيجاده ⇒ مالكٌ في القاعدة على «10172» لا يُنسَب
    // لصفّ الملف «1  0172» فيُدرَج ازدواجٌ صامتٌ لهويةٍ واحدة. المفتاح canonicalizeBarcodeInput(b) يوحّدهما.
    const registerNormalizedOwner = (barcode: string | null, productName: string, sku: string) => {
      if (!barcode) return;
      const ownerVal = productSkuKey(productName, sku);
      for (const cand of barcodeIdentityCandidates(barcode)) {
        const key = barcodeComparisonKey(cand);
        if (batchBarcodes.has(key) && !existingBarcodeOwner.has(key)) {
          existingBarcodeOwner.set(key, ownerVal);
        }
      }
    };
    const primClause = normalizedMatchAny(productUnits.barcode, allBarcodes);
    if (primClause)
      for (const e of await db
        .select({ barcode: productUnits.barcode, productName: products.name, sku: productVariants.sku })
        .from(productUnits)
        .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
        .innerJoin(products, eq(productVariants.productId, products.id))
        .where(primClause))
        registerNormalizedOwner(e.barcode, e.productName, e.sku);
    const aliasClause = normalizedMatchAny(productUnitBarcodes.barcode, allBarcodes);
    if (aliasClause)
      for (const e of await db
        .select({ barcode: productUnitBarcodes.barcode, productName: products.name, sku: productVariants.sku })
        .from(productUnitBarcodes)
        .innerJoin(productUnits, eq(productUnitBarcodes.productUnitId, productUnits.id))
        .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
        .innerJoin(products, eq(productVariants.productId, products.id))
        .where(aliasClause))
        registerNormalizedOwner(e.barcode, e.productName, e.sku);
  }
  return { existingProductSkus, existingBarcodeOwner };
}

/** ⑤ تصنيف كل مجموعة منتج: إنشاء / تخطّي / فشل. يُعيد نتائج كل الصفوف + المجموعات الجاهزة للإنشاء. */
function classifyProductGroups(
  groups: Map<string, ProductAgg>,
  existingProductSkus: Set<string>,
  existingBarcodeOwner: Map<string, string>,
  failures: Map<number, string>,
  onExisting: string,
): { results: ImportRowResult[]; toCreate: ProductAgg[] } {
  const results: ImportRowResult[] = [];
  const toCreate: ProductAgg[] = [];
  for (const p of Array.from(groups.values())) {
    const groupFailed = p.rowNumbers.some((rn) => failures.has(rn));
    if (groupFailed) {
      for (const rn of p.rowNumbers)
        results.push({
          rowNumber: rn,
          status: "failed",
          message: failures.get(rn) ?? "خطأ في صفّ مرتبط بنفس المنتج",
        });
      continue;
    }
    const skus = Array.from(p.variants.keys());
    const hasExistingSku = skus.some((sku) =>
      existingProductSkus.has(productSkuKey(p.productName, sku)),
    );
    // التعارض الحقيقي: باركود موجود في القاعدة لمتغيّرٍ من «خارج هذا المنتج» (sku المالك ليس من
    // skus المنتج) — أمّا المملوك لأحد متغيّراته نفسها (إعادة استيراد) فيُحسم «موجود مسبقاً» أدناه.
    const barcodeClash = Array.from(p.variants.values()).some((v) =>
      Array.from(v.units.values()).some((u) => {
        const codesToCheck = [...(u.barcode ? [u.barcode] : []), ...u.aliases];
        return codesToCheck.some((code) => {
          const ownerKey =
            existingBarcodeOwner.get(code) ??
            barcodeIdentityCandidates(code)
              .map((cand) => existingBarcodeOwner.get(barcodeComparisonKey(cand)))
              .find((val) => val != null);
          return (
            ownerKey != null &&
            !skus.some((sku) => ownerKey === productSkuKey(p.productName, sku))
          );
        });
      }),
    );

    // «موجود مسبقاً» يسبق فحص التعارض (§٤.٣.٤-د): إعادة استيراد منتجٍ سبق إنشاؤه تتخطّاه لا
    // تُفشله — وإلا استحال استئناف ملفٍ توقّف في منتصفه عبر الواجهة (الدفعة ١ كلها «فاشلة»).
    if (hasExistingSku) {
      if (onExisting === "error")
        for (const rn of p.rowNumbers)
          results.push({
            rowNumber: rn,
            status: "failed",
            message: "الـ SKU موجود مسبقاً",
          });
      else
        for (const rn of p.rowNumbers)
          results.push({
            rowNumber: rn,
            status: "skipped",
            message:
              onExisting === "update"
                ? "موجود — التحديث عبر شاشة المنتج"
                : "موجود مسبقاً",
          });
      continue;
    }
    if (barcodeClash) {
      for (const rn of p.rowNumbers)
        results.push({
          rowNumber: rn,
          status: "failed",
          message: "باركود مُستخدَم مسبقاً (يجب أن يكون فريداً)",
        });
      continue;
    }
    toCreate.push(p);
    for (const rn of p.rowNumbers)
      results.push({ rowNumber: rn, status: "created" });
  }
  return { results, toCreate };
}

/**
 * ⑤ب دمج بدائل الباركود على المنتجات الموجودة (ذهاب-إياب التصدير): للمجموعات المتخطّاة
 * («موجود مسبقاً») التي يحمل ملفها بدائل، تُحلّ الوحدة الهدف بـ(اسم المنتج + SKU + اسم الوحدة)
 * وتُخطَّط إدراجات البدائل **الجديدة فقط** — دمج إضافي غير متلف:
 *   - البديل = الباركود الأساسي للوحدة نفسها ⇒ لا-عملية (موجود أصلاً).
 *   - البديل موجود بديلاً لنفس الوحدة ⇒ لا-عملية (إعادة استيراد idempotent).
 *   - البديل مستعمل (أساسياً أو بديلاً) لوحدة أخرى ⇒ فشل صفوف المتغيّر (فضاء تفرّد واحد).
 * الترقية: متغيّر خُطّط له إدراج ⇒ صفوفه updated؛ بلا جديد ⇒ تبقى skipped. يُعدَّل results في المكان.
 */
async function planAliasMergeForExisting(
  db: ReturnType<typeof requireDb>,
  groups: Map<string, ProductAgg>,
  existingProductSkus: Set<string>,
  results: ImportRowResult[],
  onExisting: string,
): Promise<Array<{ productUnitId: number; barcode: string }>> {
  if (onExisting === "error") return []; // الموجود صُنّف فشلاً أصلاً — لا دمج عليه.
  const byRow = new Map(results.map((r) => [r.rowNumber, r]));
  const setRows = (
    rns: number[],
    status: ImportRowResult["status"],
    message: string,
  ) => {
    for (const rn of rns) {
      const r = byRow.get(rn);
      if (r) {
        r.status = status;
        r.message = message;
      }
    }
  };

  // المتغيّرات المرشّحة: منتج موجود مسبقاً + صفوف متخطّاة سليمة + وحدة تحمل بدائل في الملف.
  type Want = { p: ProductAgg; v: VariantAgg; units: UnitAgg[] };
  const wants: Want[] = [];
  for (const p of Array.from(groups.values())) {
    const skus = Array.from(p.variants.keys());
    if (
      !skus.some((sku) =>
        existingProductSkus.has(productSkuKey(p.productName, sku)),
      )
    )
      continue;
    for (const v of Array.from(p.variants.values())) {
      const units = Array.from(v.units.values()).filter(
        (u) => u.aliases.length,
      );
      if (!units.length) continue;
      if (!v.rowNumbers.every((rn) => byRow.get(rn)?.status === "skipped"))
        continue;
      wants.push({ p, v, units });
    }
  }
  if (!wants.length) return [];

  // حلّ الوحدات الهدف + ملكية الأكواد المرشّحة في القاعدة (أساسيّ وبديل) على مستوى الوحدة.
  // فاصل «|» بين المفتاح واسم الوحدة (يمنع التباس «AB»+«C» مع «A»+«BC» — الباركود/SKU لا يحملانه عملياً).
  const unitKey = (productName: string, sku: string, unitName: string) =>
    `${productSkuKey(productName, sku)}|${unitName}`;
  const allSkus = uniq(wants.map((w) => w.v.sku));
  const unitByKey = new Map<
    string,
    { unitId: number; primary: string | null }
  >();
  for (const r of await db
    .select({
      unitId: productUnits.id,
      unitName: productUnits.unitName,
      primary: productUnits.barcode,
      sku: productVariants.sku,
      productName: products.name,
    })
    .from(productUnits)
    .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(inArray(productVariants.sku, allSkus))) {
    const k = unitKey(r.productName, r.sku, r.unitName);
    if (!unitByKey.has(k))
      unitByKey.set(k, { unitId: Number(r.unitId), primary: r.primary });
  }
  const candidateCodes = uniq(
    wants.flatMap((w) => w.units.flatMap((u) => u.aliases)),
  );
  const primaryOwner = new Map<string, number>();
  for (const r of await db
    .select({ id: productUnits.id, barcode: productUnits.barcode })
    .from(productUnits)
    .where(inArray(productUnits.barcode, candidateCodes)))
    if (r.barcode) primaryOwner.set(r.barcode, Number(r.id));
  const aliasOwner = new Map<string, number>();
  for (const r of await db
    .select({
      unitId: productUnitBarcodes.productUnitId,
      barcode: productUnitBarcodes.barcode,
    })
    .from(productUnitBarcodes)
    .where(inArray(productUnitBarcodes.barcode, candidateCodes)))
    aliasOwner.set(r.barcode, Number(r.unitId));

  // (٤/٩، مراجعة Codex P1) نفس معالجة `detectExistingProducts`: صفوفٌ إرثيّةٌ ملوّثة تتطبّع إلى بديلٍ
  // من الملف تُلتقَط عبر العمود المُطبَّع وتُفهرَس بمفتاح الملف المرشّح، فلا يُدرَج شكلُه النظيف على
  // وحدةٍ بينما يملكه إرثٌ ملوَّثٌ لوحدةٍ أخرى (يقلبه فحص السطر ٦٩٩ إلى فشلٍ صريح بدل ازدواجٍ صامت).
  // ⚠️ (١٥/٩، مراجعة Codex P1) بمفتاح الهوية المُطبَّعة لا صيغة الملف (نظيرُ `importByLowerCanon` أعلاه):
  // البديلُ المصون بمسافةٍ «1  0172» يجب أن يُطابَق ضدّ مالكٍ في القاعدة على «10172» فلا يُدرَج مالكاً ثانياً.
  const candidateByCompKey = new Map<string, string>();
  for (const c of candidateCodes) {
    for (const cand of barcodeIdentityCandidates(c)) {
      candidateByCompKey.set(barcodeComparisonKey(cand), c);
    }
  }
  const primClause = normalizedMatchAny(productUnits.barcode, candidateCodes);
  if (primClause)
    for (const r of await db
      .select({ id: productUnits.id, barcode: productUnits.barcode })
      .from(productUnits)
      .where(primClause)) {
      if (!r.barcode) continue;
      for (const cand of barcodeIdentityCandidates(r.barcode)) {
        const key = candidateByCompKey.get(barcodeComparisonKey(cand));
        if (key && !primaryOwner.has(key)) primaryOwner.set(key, Number(r.id));
      }
    }
  const aliClause = normalizedMatchAny(productUnitBarcodes.barcode, candidateCodes);
  if (aliClause)
    for (const r of await db
      .select({ unitId: productUnitBarcodes.productUnitId, barcode: productUnitBarcodes.barcode })
      .from(productUnitBarcodes)
      .where(aliClause)) {
      for (const cand of barcodeIdentityCandidates(r.barcode)) {
        const key = candidateByCompKey.get(barcodeComparisonKey(cand));
        if (key && !aliasOwner.has(key)) aliasOwner.set(key, Number(r.unitId));
      }
    }

  const inserts: Array<{ productUnitId: number; barcode: string }> = [];
  for (const w of wants) {
    // «الكل أو لا شيء» على مستوى المتغيّر: أي تصادم يُسقط كل بدائله المخطّطة ويُفشل صفوفه.
    const variantInserts: Array<{ productUnitId: number; barcode: string }> =
      [];
    let failMsg: string | null = null;
    for (const u of w.units) {
      const target = unitByKey.get(
        unitKey(w.p.productName, w.v.sku, u.unitName),
      );
      if (!target) {
        failMsg = `تعذّر إيجاد الوحدة «${u.unitName}» للصنف الموجود «${w.v.sku}» — أضف البدائل من شاشة تعديل المنتج`;
        break;
      }
      for (const alias of u.aliases) {
        if (target.primary && barcodesEquivalent(target.primary, alias)) continue; // هو الأساسيّ نفسه — لا حاجة لبديل.
        if (aliasOwner.get(alias) === target.unitId) continue; // موجود بديلاً لنفس الوحدة — إعادة استيراد لا-عملية.
        if (primaryOwner.has(alias) || aliasOwner.has(alias)) {
          failMsg = `البديل «${alias}» مستعمل مسبقاً في النظام — غيّره أو احذفه من هناك أولاً`;
          break;
        }
        variantInserts.push({ productUnitId: target.unitId, barcode: alias });
      }
      if (failMsg) break;
    }
    if (failMsg) {
      setRows(w.v.rowNumbers, "failed", failMsg);
      continue;
    }
    if (!variantInserts.length) continue; // كل البدائل موجودة أصلاً ⇒ تبقى «موجود مسبقاً».
    inserts.push(...variantInserts);
    setRows(
      w.v.rowNumbers,
      "updated",
      `موجود — أُضيفت بدائل باركود جديدة (${variantInserts.length})`,
    );
  }
  return inserts;
}

/** ⑥ التنفيذ: إنشاء التصنيفات الناقصة ثم شجرة كل منتج (+ مخزونه الافتتاحي) داخل معاملة واحدة. */
async function persistProductsInTx(
  tx: Tx,
  toCreate: ProductAgg[],
  actor: Actor,
  targetBranchId: number | null,
): Promise<void> {
  const catNames = uniq(toCreate.map((p) => p.categoryName));
  const catMap = new Map<string, number>(); // المفتاح: الاسم بحالة موحّدة (تفادي تصادم «X»/«x» على القيد الفريد)
  if (catNames.length) {
    for (const c of await tx
      .select({ id: categories.id, name: categories.name })
      .from(categories)
      .where(inArray(categories.name, catNames)))
      catMap.set(c.name.trim().toLowerCase(), Number(c.id));
    for (const name of catNames) {
      const key = name.trim().toLowerCase();
      if (!catMap.has(key)) {
        const res = await tx.insert(categories).values({ name });
        catMap.set(key, insertId(res));
      }
    }
  }

  for (const p of toCreate) {
    const pRes = await tx.insert(products).values({
      name: p.productName,
      categoryId: p.categoryName
        ? (catMap.get(p.categoryName.trim().toLowerCase()) ?? null)
        : null,
      isCustomizable: p.isCustomizable,
    });
    const productId = insertId(pRes);

    for (const v of Array.from(p.variants.values())) {
      const vRes = await tx.insert(productVariants).values({
        productId,
        sku: v.sku,
        variantName: v.variantName ?? null,
        color: v.color ?? null,
        size: v.size ?? null,
        costPrice: toDbMoney(v.costPrice),
      });
      const variantId = insertId(vRes);

      for (const u of Array.from(v.units.values())) {
        const uRes = await tx.insert(productUnits).values({
          variantId,
          unitName: u.unitName,
          conversionFactor: u.conversionFactor,
          barcode: u.barcode ?? null,
          isBaseUnit: !!u.isBaseUnit,
          // عقد المتجر: الاستيراد لا ينشئ وحدة أساس صامتة غير قابلة للبيع أونلاين.
          // الوحدات الأكبر تبقى اختياراً صريحاً من شاشة المنتج.
          isStoreSaleUnit: !!u.isBaseUnit,
        });
        const productUnitId = insertId(uRes);
        for (const [tier, price] of Array.from(u.prices)) {
          await tx.insert(productPrices).values({
            productUnitId,
            priceTier: tier as z.infer<typeof priceTier>,
            price: toDbMoney(price),
          });
        }
        // بدائل الباركود للوحدة الجديدة — فضاء التفرّد (ملفّاً وقاعدةً) فُحص في مرحلتَي التحقّق والكشف.
        if (u.aliases.length) {
          await tx
            .insert(productUnitBarcodes)
            .values(
              u.aliases.map((code) => ({
                productUnitId,
                barcode: code,
                createdBy: actor.userId,
              })),
            );
        }
      }

      // المخزون الافتتاحي (§٥.٣): حركة تسوية بمرجع OPENING + قيد أستاذ OPENING_INVENTORY متوازن داخل نفس المعاملة.
      if (v.openingStock !== undefined && v.openingStock > 0 && targetBranchId != null) {
        await assertLegacyOpeningMutable(tx);
        const unitCostDec = money(v.costPrice);
        if (unitCostDec.lte(0)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: `تعذّر استيراد رصيد افتتاحي بتكلفة صفرية للصنف «${p.productName}» (${v.sku})`,
              why: "إدخال كمية افتتاحية بلا تكلفة يولّد مخزوناً غير مقيّم وأرباحاً وهمية عند البيع",
              doThis: "أدخل سعر التكلفة الصحيح في ملف الاستيراد أو اترك الرصيد الافتتاحي صفراً",
            }),
          });
        }
        await setStock(tx, {
          variantId,
          branchId: targetBranchId,
          targetQuantity: v.openingStock,
          referenceType: "OPENING",
          documentNumber: `OPEN-${variantId}`,
          notes: "رصيد افتتاحي (استيراد)",
          createdBy: actor.userId,
        });
        const openingValuation = round2(unitCostDec.times(v.openingStock));
        if (openingValuation.gt(0)) {
          const sourceComponents = {
            roleDebits: { INVENTORY: openingValuation },
            roleCredits: { OPENING_EQUITY: openingValuation },
          };
          await postEntry(tx, {
            entryType: "OPENING",
            branchId: targetBranchId,
            revenue: money("0"),
            cost: money("0"),
            profit: money("0"),
            taxAmount: money("0"),
            amount: openingValuation,
            entryDate: localTodayDate(),
            createdBy: actor.userId,
            notes: `رصيد مخزون افتتاحي (استيراد): ${p.productName} (${v.sku}) × ${v.openingStock}`,
            dedupeKey: `OPENING:INVENTORY:${variantId}:${targetBranchId}`,
            postingIntent: createPostingIntent(
              "OPENING_INVENTORY",
              "OPENING",
              [
                debitLine("INVENTORY", openingValuation),
                creditLine("OPENING_EQUITY", openingValuation),
              ],
              sourceComponents,
            ),
            postingSourceComponents: sourceComponents,
          });
        }
      }
    }
  }
}
