// أدوات البحث والرؤية المشتركة (POS/الشراء/الإدارة) — لا تُصدَّر من نقطة الدخول العامة.
import { and, asc, eq, or, sql, type SQL } from "drizzle-orm";
import type { MySqlColumn } from "drizzle-orm/mysql-core";
import { productUnitBarcodes, productUnits, productVariants, products } from "../../../drizzle/schema";
import { barcodeIdentityCandidates } from "../../../shared/barcodeNormalize";
import { ARABIC_FOLD_PAIRS, normalizeSearchText, tokenizeSearchQuery } from "../../../shared/searchNormalize";
import { escLike } from "../../lib/sqlLike";
import { PRINT_SERVICE_TYPE } from "../printSaleService";

// خدمات الطباعة (productType=PRINT_SERVICE) مُستثناة من كاشير الباركود/الشراء: لا مخزون لها،
// وتُباع عبر شاشة «نقطة بيع الطباعة» فقط. (NULL = منتج عادي ⇒ يبقى ظاهراً.)
const DIGITAL_CARD_TYPE = "DIGITAL_CARD";
const notDigitalCard = sql`(${products.productType} IS NULL OR ${products.productType} <> ${DIGITAL_CARD_TYPE})`;
const sellableStockUsageSql = sql`(
  ${products.isService} = TRUE OR
  ${products.stockUsage} IS NULL OR
  ${products.stockUsage} IN ('SALE_ONLY', 'SALE_AND_MATERIAL')
)`;
const notPrintServiceAndDigital = sql`(
  ${products.productType} IS NULL OR
  (${products.productType} <> ${PRINT_SERVICE_TYPE} AND ${products.productType} <> ${DIGITAL_CARD_TYPE})
)`;
const ordinaryCatalogProduct = sql`(
  ${notPrintServiceAndDigital}
  AND ${sellableStockUsageSql}
)`;
const activeOnly = and(
  eq(products.isActive, true),
  eq(productVariants.isActive, true),
  eq(productUnits.isActive, true),
  ordinaryCatalogProduct,
);

// رؤية المخزن/الملصقات/دفتر الصنف: كلّ الأصناف النشطة (بما فيها المواد الخام ومستلزمات التشغيل) بعيداً عن فلتر البيع.
function warehouseVisibility(opts?: { includeBundles?: boolean; includeServices?: boolean }) {
  return and(
    eq(products.isActive, true),
    eq(productVariants.isActive, true),
    eq(productUnits.isActive, true),
    notDigitalCard,
    ...(opts?.includeServices ? [] : [eq(products.isService, false)]),
    ...(opts?.includeBundles === false ? [eq(products.isBundle, false)] : []),
  )!;
}

// رؤية كاشير الاستقبال: كالعادي + خدمات الطباعة المفعَّل عليها showInReception (تُباع عبر createPrintSale).
const receptionVisible = sql`(
  (
    ${products.productType} IS NULL OR
    (${products.productType} <> ${PRINT_SERVICE_TYPE} AND ${products.productType} <> ${DIGITAL_CARD_TYPE}) OR
    (${products.productType} = ${PRINT_SERVICE_TYPE} AND ${products.showInReception} = TRUE)
  )
  AND ${sellableStockUsageSql}
)`;
// رؤية فاتورة البيع المتقدّمة: كالعادي + خدمات الطباعة المفعَّل عليها showInAdvancedSales.
const advancedSaleVisible = sql`(
  (
    ${products.productType} IS NULL OR
    (${products.productType} <> ${PRINT_SERVICE_TYPE} AND ${products.productType} <> ${DIGITAL_CARD_TYPE}) OR
    (${products.productType} = ${PRINT_SERVICE_TYPE} AND ${products.showInAdvancedSales} = TRUE)
  )
  AND ${sellableStockUsageSql}
)`;
// رؤية عروض الأسعار: كالعادي + خدمات الطباعة المفعَّل عليها showInQuotations.
const quotationVisible = sql`(
  (
    ${products.productType} IS NULL OR
    (${products.productType} <> ${PRINT_SERVICE_TYPE} AND ${products.productType} <> ${DIGITAL_CARD_TYPE}) OR
    (${products.productType} = ${PRINT_SERVICE_TYPE} AND ${products.showInQuotations} = TRUE)
  )
  AND ${sellableStockUsageSql}
)`;
function posVisibility(mode: "default" | "reception" | "advancedSale" | "quotation") {
  const baseConds = [
    eq(products.isActive, true),
    eq(productVariants.isActive, true),
    eq(productUnits.isActive, true),
  ];
  return and(
    ...baseConds,
    mode === "quotation"
      ? quotationVisible
      : mode === "advancedSale"
        ? advancedSaleVisible
        : mode === "reception"
          ? receptionVisible
          : ordinaryCatalogProduct,
  );
}

/**
 * تعبير SQL يطبّع عموداً نصياً بنفس جدول التطبيع المشترك (ARABIC_FOLD_PAIRS) —
 * الجهتان (العمود + الاستعلام) تُطبَّعان بنفس القواعد فتتم المطابقة في فضاء موحَّد:
 * «ازرق» يجد «أزرق»، و«مكتبه» تجد «مكتبة».
 */
function foldedExpr(value: SQL): SQL {
  let expr = sql`lower(coalesce(${value}, ''))`;
  for (const [from, to] of ARABIC_FOLD_PAIRS) {
    expr = sql`replace(${expr}, ${from}, ${to})`;
  }
  const arabicDigits = "٠١٢٣٤٥٦٧٨٩";
  const persianDigits = "۰۱۲۳۴۵۶۷۸۹";
  for (let i = 0; i < 10; i++) {
    const d = String(i);
    expr = sql`replace(replace(${expr}, ${arabicDigits[i]!}, ${d}), ${persianDigits[i]!}, ${d})`;
  }
  return expr;
}

function foldedCol(col: MySqlColumn): SQL {
  return foldedExpr(sql`${col}`);
}

/** الأعمدة القابلة للبحث في الكتالوج — مصدر واحد لبُنية الشرط والترتيب.
 *  D2 (٣٠/٦ كامل): products.searchNorm = عمود مولَّد STORED بتطبيع عربي (هَجرة 0035
 *  مُطبَّقة عبر db:migrate:safe إنتاجياً، أو db:migrate:extra في CI بَعد db:push).
 *  ⇒ يُلغي ٩ REPLACE وقت الاستعلام على products.name لكل صفّ ⇒ ٥-١٠× أسرع بدون فهرس،
 *  وآلاف المرات أسرع للـprefix searches (LIKE 'abc%') عبر فهرس B-tree الجَديد. */
function searchableCols(): SQL[] {
  return [
    sql`coalesce(${products.searchNorm}, '')`,
    foldedCol(products.name),
    foldedCol(products.posLabel),
    foldedCol(products.storeTitle),
    foldedCol(products.internalName),
    foldedCol(productVariants.sku),
    foldedCol(productVariants.variantName),
    foldedCol(productVariants.color),
    foldedCol(productVariants.size),
    foldedCol(productUnits.barcode),
  ];
}

/**
 * مطابقة باركود بديل للوحدة الحالية من دون JOIN يضاعف صفوف الكتالوج ويشوّه الترقيم.
 * لا نقيّد البديل بنشاط الوحدة: الباركود المسجّل يبقى هويةً لنفس المتغيّر، بينما قواعد
 * الرؤية/النشاط يفرضها المستدعي على المنتج والمتغيّر والوحدة حسب سياقه.
 */
function unitAliasMatches(pattern: string): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM ${productUnitBarcodes} AS catalog_search_alias
    WHERE catalog_search_alias.productUnitId = ${productUnits.id}
      AND lower(coalesce(catalog_search_alias.barcode, '')) LIKE ${pattern} ESCAPE '!'
  )`;
}

/**
 * هوية الباركود الكاملة للاستعلام، مستقلة عن تقطيع بحث الأسماء.
 *
 * التقسيم إلى كلمات يضغط `1  0095` إلى `1 0095`؛ وهذا صحيح للأسماء لكنه يغيّر Code39.
 * لذلك نختبر العبارة الكاملة عبر المرشّحات المركزية (ومنها UPC-A/EAN-13) بمساواة مفهرسة،
 * مرةً واحدة للاستعلام لا مرةً لكل كلمة. البديل مرتبط بالوحدة نفسها كي يعيد POS/الشراء
 * معامل الوحدة الصحيح، لا وحدةً أخرى من المنتج.
 */
function catalogBarcodeIdentity(query: string | undefined): { forUnit: SQL; anywhere: SQL } | null {
  const candidates = barcodeIdentityCandidates(query ?? "");
  if (!candidates.length) return null;
  const normalizedCandidates = Array.from(new Set(candidates.map((candidate) => candidate.toLowerCase())));
  const candidateList = sql.join(normalizedCandidates.map((candidate) => sql`${candidate}`), sql`, `);

  const aliasForUnit = sql`EXISTS (
    SELECT 1
    FROM ${productUnitBarcodes} AS catalog_identity_alias
    WHERE catalog_identity_alias.productUnitId = ${productUnits.id}
      AND catalog_identity_alias.barcodeNormalized IN (${candidateList})
  )`;
  const forUnit = or(sql`productUnits.barcodeNormalized IN (${candidateList})`, aliasForUnit)!;
  const anywhere = sql`(
    EXISTS (
      SELECT 1
      FROM ${productUnits} AS catalog_any_identity_unit
      WHERE catalog_any_identity_unit.barcodeNormalized IN (${candidateList})
    )
    OR EXISTS (
      SELECT 1
      FROM ${productUnitBarcodes} AS catalog_any_identity_alias
      WHERE catalog_any_identity_alias.barcodeNormalized IN (${candidateList})
    )
  )`;
  return { forUnit, anywhere };
}

/**
 * شرط البحث الذكي: الاستعلام يُقطَّع كلماتٍ مُطبَّعة، وكل كلمة يجب أن تَرِد في
 * **أيّ** عمود (اسم/SKU/متغيّر/باركود) — والكلمات تُجمَع بـAND ⇒
 * «قلم ازرق» يجد «قلم جاف أزرق» مهما تباعدت الكلمات. يعيد null لاستعلام فارغ.
 */
function buildCatalogSearchWhere(query: string | undefined): SQL | null {
  const tokens = tokenizeSearchQuery(query ?? "");
  if (!tokens.length) return null;
  const cols = searchableCols();
  const perToken = tokens.map((t) => {
    const pat = `%${escLike(t)}%`;
    return or(...cols.map((c) => sql`${c} LIKE ${pat} ESCAPE '!'`), unitAliasMatches(pat));
  });
  const fuzzyMatch = and(...perToken);
  if (!fuzzyMatch) return null;
  const identity = catalogBarcodeIdentity(query);
  if (!identity) return fuzzyMatch;
  // وجود هوية تامّة يجعل البحث نقطياً: لا تدخل موجةَ أسعار أو نتيجةَ limit سلعةٌ أخرى
  // لمجرّد أن اسمها يحتوي أرقام الباركود. عند غيابها يبقى بحث الأسماء القديم حرفياً.
  return sql`CASE WHEN ${identity.anywhere} THEN ${identity.forUnit} ELSE ${fuzzyMatch} END`;
}

/**
 * شرط البحث على حبيبة المتغيّر، لا الوحدة. هذه هي الواجهة الحاكمة لكل منتقي مخزون
 * يعيد صفاً واحداً لكل `productVariant` (الجرد/التسوية):
 *
 * - الاسم وSKU واسم المتغيّر تُطبَّع بنفس عقد بحث الكتالوج.
 * - أي باركود أساسي أو بديل لأي وحدة يعيد المتغيّر المالك.
 * - EXISTS يحفظ صفاً واحداً لكل متغيّر مهما تعددت وحداته وبدائله، فلا ينكسر limit/offset.
 */
function buildVariantCatalogSearchWhere(query: string | undefined): SQL | null {
  const tokens = tokenizeSearchQuery(query ?? "");
  if (!tokens.length) return null;

  const variantCols = [
    sql`coalesce(${products.searchNorm}, '')`,
    foldedCol(products.posLabel),
    foldedCol(products.storeTitle),
    foldedCol(products.internalName),
    foldedCol(productVariants.sku),
    foldedCol(productVariants.variantName),
    foldedCol(productVariants.color),
    foldedCol(productVariants.size),
  ];
  const perToken = tokens.map((token) => {
    const pattern = `%${escLike(token)}%`;
    return or(
      ...variantCols.map((col) => sql`${col} LIKE ${pattern} ESCAPE '!'`),
      sql`EXISTS (
        SELECT 1
        FROM ${productUnits} AS variant_search_unit
        WHERE variant_search_unit.variantId = ${productVariants.id}
          AND lower(coalesce(variant_search_unit.barcode, '')) LIKE ${pattern} ESCAPE '!'
      )`,
      sql`EXISTS (
        SELECT 1
        FROM ${productUnitBarcodes} AS variant_search_alias
        INNER JOIN ${productUnits} AS variant_search_alias_unit
          ON variant_search_alias_unit.id = variant_search_alias.productUnitId
        WHERE variant_search_alias_unit.variantId = ${productVariants.id}
          AND lower(coalesce(variant_search_alias.barcode, '')) LIKE ${pattern} ESCAPE '!'
      )`,
    );
  });
  const fuzzyMatch = and(...perToken);
  if (!fuzzyMatch) return null;

  // إن كان نص البحث الكامل باركوداً مسجّلاً بالضبط، نحصر النتيجة في مالكه ولا نسمح
  // لمطابقة LIKE عَرَضيّة في اسم/SKU آخر أن تسبقه بسبب order/limit. الشكل الخام له
  // أولوية مطلقة؛ لا نرجع إلى الشكل المطبّع إلا عند غياب الخام عالمياً، حتى لا يصبح
  // باركودان صالحان لمالكين مختلفين نتيجة واحدة بعد تطبيع الأرقام/المسافات.
  const rawExactCode = (query ?? "").trim().toLowerCase();
  const normalizedExactCode = normalizeSearchText(query ?? "");
  const exactForVariant = (code: string) => sql`(
    EXISTS (
      SELECT 1
      FROM ${productUnits} AS variant_exact_unit
      WHERE variant_exact_unit.variantId = ${productVariants.id}
        AND BINARY lower(coalesce(variant_exact_unit.barcode, '')) = BINARY ${code}
    )
    OR EXISTS (
      SELECT 1
      FROM ${productUnitBarcodes} AS variant_exact_alias
        INNER JOIN ${productUnits} AS variant_exact_alias_unit
          ON variant_exact_alias_unit.id = variant_exact_alias.productUnitId
      WHERE variant_exact_alias_unit.variantId = ${productVariants.id}
        AND BINARY lower(coalesce(variant_exact_alias.barcode, '')) = BINARY ${code}
    )
  )`;
  const anyExactBarcode = (code: string) => sql`(
    EXISTS (
      SELECT 1 FROM ${productUnits} AS any_exact_unit
      WHERE BINARY lower(coalesce(any_exact_unit.barcode, '')) = BINARY ${code}
    )
    OR EXISTS (
      SELECT 1 FROM ${productUnitBarcodes} AS any_exact_alias
      WHERE BINARY lower(coalesce(any_exact_alias.barcode, '')) = BINARY ${code}
    )
  )`;
  const rawForVariant = exactForVariant(rawExactCode);
  const anyRawBarcode = anyExactBarcode(rawExactCode);
  if (normalizedExactCode === rawExactCode) {
    return sql`(${rawForVariant} OR (NOT ${anyRawBarcode} AND ${fuzzyMatch}))`;
  }

  const normalizedForVariant = exactForVariant(normalizedExactCode);
  const anyNormalizedBarcode = anyExactBarcode(normalizedExactCode);
  return sql`(
    ${rawForVariant}
    OR (NOT ${anyRawBarcode} AND ${normalizedForVariant})
    OR (NOT ${anyRawBarcode} AND NOT ${anyNormalizedBarcode} AND ${fuzzyMatch})
  )`;
}

/**
 * ترتيب بالملاءمة: تطابق تام (باركود/SKU) أولاً، ثم اسم يبدأ بالاستعلام،
 * ثم الأقرب لبداية الاسم، ثم أبجدياً — بدل «الأحدث أولاً» الذي يدفن المطلوب.
 */
function buildCatalogSearchOrder(query: string | undefined): SQL[] {
  const tokens = tokenizeSearchQuery(query ?? "");
  if (!tokens.length) return [];
  const whole = tokens.join(" ");
  const wholePrefix = `${escLike(whole)}%`;
  const identity = catalogBarcodeIdentity(query);
  // D2 (٣٠/٦): products.searchNorm المُولَّد ⇒ LIKE 'prefix%' يَستفيد من فهرس B-tree O(log n).
  const name = sql`coalesce(${products.searchNorm}, '')`;
  const rank = sql`case
    when ${identity?.forUnit ?? sql`false`} then 0
    when ${foldedCol(productVariants.sku)} = ${whole} then 1
    when ${name} LIKE ${wholePrefix} ESCAPE '!' then 2
    else 3
  end`;
  return [rank, sql`instr(${name}, ${tokens[0]})`, asc(products.name)];
}


// تصدير داخلي للحزمة فقط (يستهلكه pos/purchase/adminList/productExtras) — لا يُعاد تصديره من
// البرميل catalogService.ts.
export {
  notPrintServiceAndDigital as notPrintService,
  sellableStockUsageSql,
  warehouseVisibility,
  activeOnly,
  posVisibility,
  buildCatalogSearchWhere,
  buildVariantCatalogSearchWhere,
  buildCatalogSearchOrder,
};
