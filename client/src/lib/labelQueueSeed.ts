/**
 * labelQueueSeed — جسرٌ صغير بين «تغيّر سعر» و«اطبع ملصق الرفّ».
 *
 * **لماذا:** أخطر أثرٍ جانبيّ لموجة تسعيرٍ ناجحة هو أنّ ملصقات الرفّ صارت **تكذب** فوراً: الرفّ
 * يقول ‎1,450 والكاشير يحصّل ‎1,500. لم يكن هناك أيّ رابطٍ بين الشاشتين، فيُترك الأمر لذاكرة
 * المدير — وهي أوّل ما يسقط في يومٍ مزدحم.
 *
 * **كيف:** الشاشة الباعثة تكتب **معرّفات وحدات + فئة السعر المتغيّرة**، وشاشة الملصقات تلتقطها
 * عند التركيب فتجلب صفوفها **حيّةً من الخادم** بمسار التسعير نفسه (فئة ← تعاقديّ ← بكج ← عروض)
 * ثم تبنيها بدالّتها `addRows`. ⇒ لا مسار بناءٍ ثانٍ لعنصر الطابور، ولا سعرٌ منسوخ يشيخ في
 * التخزين المحليّ (وهو بالضبط ما نحاول إصلاحه).
 *
 * **الفئة جزءٌ من البذرة لا تفصيلٌ ثانويّ:** موجةٌ على «الجملة» تُبذَر بفئتها، وإلّا جلبت شاشة
 * الملصقات أسعار «المفرد» (فئتها الافتراضية) فطبعت ملصقاتٍ **لا علاقة لها بالسعر الذي تغيّر**.
 *
 * **الدفعات:** الموجة قد تمسّ آلاف الوحدات بينما الطباعة عملٌ على دفعات. البذرة تحتفظ بالبقية
 * وتُسلّمها دفعةً دفعة (`takeLabelQueueSeed` يُعيد كتابة المتبقّي) — بدل اقتطاعٍ صامت يترك رفوفاً
 * بملصقاتٍ كاذبة بلا أن يعلم أحد.
 */

const SEED_KEY = "barcodeLabels.seed.v2";

/** حجم الدفعة الواحدة التي تُسلَّم لشاشة الملصقات في كل زيارة. */
export const LABEL_SEED_BATCH = 300;

/** سقفٌ مطلق يحمي التخزين المحليّ من موجةٍ ضخمة (أبعد من أيّ جلسة طباعةٍ واقعية). */
export const MAX_LABEL_SEED_TOTAL = 5000;

export type LabelSeedTier = "RETAIL" | "WHOLESALE" | "GOVERNMENT";

export interface LabelQueueSeed {
  productUnitIds: number[];
  /** معرفات منتجات احتياطية عندما يفتقد بند شراء قديم productUnitId المباشر. */
  productIds?: number[];
  /** عدد الملصقات المقترح لكل وحدة (مثلا الكمية المستلمة فعليا في إذن الاستلام). */
  countsByUnitId?: Record<number, number>;
  /** فئة السعر التي تغيّرت — تضبط فئة شاشة الملصقات كي يطابق المطبوع ما تغيّر. */
  tier?: LabelSeedTier;
  /** سببٌ يُعرَض للمستخدم في شاشة الملصقات («أسعارها تغيّرت بموجة …»). */
  note?: string;
  /** كم بقي بعد هذه الدفعة — تعرضه الشاشة صراحةً بدل الاقتطاع الصامت. */
  remaining?: number;
}

function readSeed(): LabelQueueSeed | null {
  try {
    const raw = localStorage.getItem(SEED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LabelQueueSeed;
    const ids = Array.isArray(parsed?.productUnitIds)
      ? parsed.productUnitIds
          .map(Number)
          .filter((n) => Number.isSafeInteger(n) && n > 0)
      : [];
    const productIds = Array.isArray(parsed?.productIds)
      ? parsed.productIds
          .map(Number)
          .filter((n) => Number.isSafeInteger(n) && n > 0)
      : [];
    if (!ids.length && !productIds.length) return null;
    const countsByUnitId: Record<number, number> = {};
    if (parsed?.countsByUnitId && typeof parsed.countsByUnitId === "object") {
      for (const [k, v] of Object.entries(parsed.countsByUnitId)) {
        const unitId = Number(k);
        const count = Math.trunc(Number(v));
        if (Number.isSafeInteger(unitId) && unitId > 0 && count > 0) {
          countsByUnitId[unitId] = count;
        }
      }
    }
    return {
      productUnitIds: ids,
      ...(productIds.length ? { productIds } : {}),
      ...(Object.keys(countsByUnitId).length ? { countsByUnitId } : {}),
      tier:
        parsed.tier === "WHOLESALE" ||
        parsed.tier === "GOVERNMENT" ||
        parsed.tier === "RETAIL"
          ? parsed.tier
          : undefined,
      note: typeof parsed.note === "string" ? parsed.note : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * يبذر قائمة طباعة الملصقات ثم ينتقل المستدعي إلى تبويب الملصقات.
 * يُرجع العدد الكلّيّ المبذور (قد يُسلَّم على دفعات) — أو صفراً إن تعذّر التخزين.
 */
export function seedLabelQueue(
  productUnitIds: number[],
  opts: {
    tier?: LabelSeedTier;
    note?: string;
    productIds?: number[];
    countsByUnitId?: Record<number, number>;
  } = {},
): number {
  const ids = Array.from(
    new Set(
      productUnitIds
        .map(Number)
        .filter((n) => Number.isSafeInteger(n) && n > 0),
    ),
  ).slice(0, MAX_LABEL_SEED_TOTAL);
  const productIds = Array.from(
    new Set(
      (opts.productIds ?? [])
        .map(Number)
        .filter((n) => Number.isSafeInteger(n) && n > 0),
    ),
  ).slice(0, MAX_LABEL_SEED_TOTAL);
  if (!ids.length && !productIds.length) return 0;
  try {
    localStorage.setItem(
      SEED_KEY,
      JSON.stringify({
        productUnitIds: ids,
        ...(productIds.length ? { productIds } : {}),
        ...(opts.countsByUnitId ? { countsByUnitId: opts.countsByUnitId } : {}),
        tier: opts.tier,
        note: opts.note,
      } satisfies LabelQueueSeed),
    );
  } catch {
    /* تخزين محلّي ممتلئ/محجوب — الانتقال يتمّ بلا بذرة، والمستخدم يبحث يدوياً */
    return 0;
  }
  return ids.length + productIds.length;
}

export interface ReceivedPurchaseLabelSourceItem {
  productUnitId?: number | null;
  productId?: number | null;
  quantity?: string | number | null;
  baseQuantity?: string | number | null;
  receivedBaseQuantity?: string | number | null;
  conversionFactor?: string | number | null;
}

/**
 * يجهز طابور طباعة ملصقات الباركود للبضاعة المستلمة فعلياً من إذن الاستلام / أمر الشراء المستلم.
 * يستبعد صراحة البنود غير المستلمة (`receivedBaseQuantity` موجودة وتساوي 0 كما في الإغلاق الجزئي SHORT_CLOSED)،
 * ولا يرجع إلى الكمية المطلوبة إلا عند غياب حقل `receivedBaseQuantity` كلياً.
 */
export function seedReceivedPurchaseLabels(
  items: readonly ReceivedPurchaseLabelSourceItem[],
  poReference: string,
): number {
  const unitIds: number[] = [];
  const fallbackProductIds: number[] = [];
  const countsByUnitId: Record<number, number> = {};

  for (const item of items) {
    const hasExplicitReceivedField =
      item.receivedBaseQuantity !== undefined &&
      item.receivedBaseQuantity !== null &&
      String(item.receivedBaseQuantity).trim() !== "";
    const receivedBase = hasExplicitReceivedField
      ? Number(item.receivedBaseQuantity)
      : null;

    if (receivedBase !== null) {
      if (!Number.isFinite(receivedBase) || receivedBase <= 0) continue;
    }

    const orderedBase = Number(item.baseQuantity ?? 0);
    const rawQty = Number(item.quantity ?? 0);
    const effectiveBase =
      receivedBase !== null ? receivedBase : orderedBase;
    if (receivedBase === null && effectiveBase <= 0 && rawQty <= 0) continue;

    const factorNum = Number(item.conversionFactor ?? 1);
    const factor = Number.isFinite(factorNum) && factorNum > 0 ? factorNum : 1;
    const copies = Math.max(
      1,
      Math.min(
        500,
        receivedBase !== null
          ? Math.round(receivedBase / factor)
          : rawQty > 0
            ? Math.round(rawQty)
            : Math.round(effectiveBase / factor),
      ),
    );

    const unitId = item.productUnitId == null ? 0 : Number(item.productUnitId);
    if (Number.isSafeInteger(unitId) && unitId > 0) {
      unitIds.push(unitId);
      countsByUnitId[unitId] = Math.min(500, (countsByUnitId[unitId] ?? 0) + copies);
    } else if (item.productId != null && Number(item.productId) > 0) {
      fallbackProductIds.push(Number(item.productId));
    }
  }

  return seedLabelQueue(unitIds, {
    tier: "RETAIL",
    note: `البضاعة المستلمة من ${poReference}`,
    productIds: fallbackProductIds,
    countsByUnitId,
  });
}

/**
 * يأخذ **دفعةً واحدة** ويُبقي الباقي للزيارة التالية (فإن لم يبقَ شيء مُحيت البذرة).
 * `remaining` في النتيجة = ما تبقّى بعد هذه الدفعة، كي تقوله الشاشة صراحةً.
 */
export function takeLabelQueueSeed(): LabelQueueSeed | null {
  const seed = readSeed();
  if (!seed) return null;
  const batch = seed.productUnitIds.slice(0, LABEL_SEED_BATCH);
  const rest = seed.productUnitIds.slice(LABEL_SEED_BATCH);
  try {
    if (rest.length) {
      localStorage.setItem(
        SEED_KEY,
        JSON.stringify({
          ...seed,
          productUnitIds: rest,
          productIds: undefined,
        } satisfies LabelQueueSeed),
      );
    } else {
      localStorage.removeItem(SEED_KEY);
    }
  } catch {
    /* لا يمنع تسليم الدفعة الحالية */
  }
  return { ...seed, productUnitIds: batch, remaining: rest.length };
}
