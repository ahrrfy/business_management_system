export type ProductChannel =
  | "store"
  | "seo"
  | "card"
  | "pos"
  | "invoice"
  | "internal";

export type ProductTitleSource = {
  name: string;
  internalName?: string | null;
  storeTitle?: string | null;
  seoTitle?: string | null;
  shortTitle?: string | null;
  posLabel?: string | null;
  invoiceLabel?: string | null;
};

function firstNonEmpty(
  fallback: string,
  ...values: Array<string | null | undefined>
): string {
  return (
    values
      .find((value) => typeof value === "string" && value.trim().length > 0)
      ?.trim() || fallback
  );
}

/**
 * نقطة القرار الوحيدة لأسماء العرض. لا تغيّر البيانات ولا تكتب في قاعدة البيانات.
 * عند عدم تطبيق الهجرة أو عدم تعبئة الحقول الجديدة، يبقى السلوك القديم فعالاً عبر fallback إلى name.
 */
export function titleForChannel(
  product: ProductTitleSource,
  channel: ProductChannel,
): string {
  const fallback = product.name.trim();
  switch (channel) {
    case "store":
      return firstNonEmpty(fallback, product.storeTitle);
    case "seo":
      return firstNonEmpty(fallback, product.seoTitle, product.storeTitle);
    case "card":
      return firstNonEmpty(fallback, product.shortTitle, product.storeTitle);
    case "pos":
      return firstNonEmpty(fallback, product.posLabel, product.shortTitle);
    case "invoice":
      return firstNonEmpty(fallback, product.invoiceLabel, product.shortTitle);
    case "internal":
      return firstNonEmpty(fallback, product.internalName);
  }
}

/**
 * Client-side helper for edit forms: decide what to send for a channel label, compared with the
 * value loaded from the server.
 * - changed: the trimmed value (or null when cleared) => honored as an explicit edit;
 * - unchanged and non-empty: undefined => the server applies its rename sync (resolveChannelLabelsOnUpdate);
 * - unchanged and empty: explicit null => the server leaves it empty, so titleForChannel keeps falling back
 *   (e.g. pos -> custom shortTitle -> name) instead of being filled with the new name.
 */
export function changedChannelLabel(
  current: string | null | undefined,
  loaded: string | null | undefined,
): string | null | undefined {
  const next = current?.trim() || null;
  if (next !== (loaded?.trim() || null)) return next;
  return next === null ? null : undefined;
}

export type ProductChannelLabelsUpdateInput = {
  name?: string | null;
  posLabel?: string | null;
  invoiceLabel?: string | null;
  storeTitle?: string | null;
  shortTitle?: string | null;
};

export type ExistingProductChannelLabels = {
  name: string;
  posLabel?: string | null;
  invoiceLabel?: string | null;
  storeTitle?: string | null;
  shortTitle?: string | null;
};

export type ChannelLabelsPatch = {
  posLabel?: string | null;
  invoiceLabel?: string | null;
  storeTitle?: string | null;
  shortTitle?: string | null;
};

export type ResolvedProductChannelLabels = {
  name: string;
  isNameUpdated: boolean;
  posLabel: string | null;
  invoiceLabel: string | null;
  storeTitle: string | null;
  shortTitle: string | null;
  patch: ChannelLabelsPatch;
};

/**
 * يحدّد عناوين القنوات عند تعديل المنتج:
 * - إذا أُرسلت قيمة صريحة لأي عنوان، تُعتمد قيمتها (بعد التقليم، أو null إذا كانت فارغة).
 * - إذا تغير اسم المنتج (name) ولم تُرسل عناوين القنوات (كانت undefined)، تُزامن تلقائياً مع الاسم الجديد:
 *   - posLabel: مقتطع إلى 120 محرفاً (حد جدول products).
 *   - shortTitle: مقتطع إلى 160 محرفاً (حد جدول products).
 *   - invoiceLabel: مقتطع إلى 255 محرفاً (حد جدول products).
 *   - storeTitle: مقتطع إلى 255 محرفاً (حد جدول products).
 * - إذا لم يتغير اسم المنتج وكانت المدخلات undefined، تُترك القيم كما هي حفظاً للتخصيص القائم.
 * - قيمة صريحة **مساوية** (بعد التقليم) للقيمة المخزّنة = «لم تُعدَّل» ⇒ تُعامَل كـundefined.
 *   السبب (٥/١٢/٢٦): نماذج التعديل تُعبّئ هذه العناوين المخفيّة من القاعدة ثم تعيد إرسالها كما هي،
 *   فكانت إعادة التسمية لا تصل أبداً إلى posLabel/invoiceLabel ⇒ الكاشير يعرض الاسم القديم
 *   بينما البحث يطابق الاسم الجديد (searchNorm)، والفاتورة تطبع الاسم القديم.
 *   الاستثناء: عنوان فارغ مخزّن ومُعاد **صراحةً** فارغاً (null/"") يبقى فارغاً ⇒ titleForChannel يواصل
 *   الرجوع (pos ← shortTitle المخصّص ← name). النماذج ترسل الفارغ غير المعدَّل null صراحةً (changedChannelLabel).
 *   أمّا الفارغ المحذوف من الحمولة (undefined — عملاء API قدامى) فيمتلئ بالاسم الجديد وفق isAutoSynced القائمة.
 * - يُنتج كائن patch يحتوي الحقول التي تتطلب التحديث فقط في قاعدة البيانات.
 */
export function resolveChannelLabelsOnUpdate(
  input: ProductChannelLabelsUpdateInput,
  existing: ExistingProductChannelLabels,
): ResolvedProductChannelLabels {
  const oldName = (existing.name ?? "").trim();
  const newName = (input.name ?? "").trim() || oldName;
  const isNameUpdated = newName !== oldName;
  const isAutoSynced = (current: string | null | undefined, limit: number): boolean => {
    const trimmed = current?.trim();
    return !trimmed || trimmed === oldName || trimmed === oldName.slice(0, limit);
  };

  const resolveLabel = (
    requested: string | null | undefined,
    current: string | null | undefined,
    limit: number,
  ): string | null | undefined => {
    const stored = current?.trim() || null;
    if (requested !== undefined) {
      const explicit = requested?.trim() || null;
      // تعديلٌ حقيقيّ (أو تصفير صريح لقيمة قائمة) ⇒ يُحترَم كما هو.
      if (explicit !== stored) return explicit;
      // فارغ صريح ⇐ فارغ: لا شيء يُزامَن، والعرض يرجع إلى name تلقائياً.
      if (stored === null) return undefined;
      // ذهابٌ وإيابٌ للقيمة المخزّنة نفسها ⇒ «لم تُعدَّل»: تسري قاعدة المزامنة أدناه.
    }
    return isNameUpdated && isAutoSynced(current, limit) ? newName.slice(0, limit) : undefined;
  };

  const posLabel = resolveLabel(input.posLabel, existing.posLabel, 120);
  const invoiceLabel = resolveLabel(input.invoiceLabel, existing.invoiceLabel, 255);
  const storeTitle = resolveLabel(input.storeTitle, existing.storeTitle, 255);
  const shortTitle = resolveLabel(input.shortTitle, existing.shortTitle, 160);

  return {
    name: newName,
    isNameUpdated,
    posLabel: posLabel !== undefined ? posLabel : (existing.posLabel ?? null),
    invoiceLabel: invoiceLabel !== undefined ? invoiceLabel : (existing.invoiceLabel ?? null),
    storeTitle: storeTitle !== undefined ? storeTitle : (existing.storeTitle ?? null),
    shortTitle: shortTitle !== undefined ? shortTitle : (existing.shortTitle ?? null),
    patch: {
      ...(posLabel !== undefined ? { posLabel } : {}),
      ...(invoiceLabel !== undefined ? { invoiceLabel } : {}),
      ...(storeTitle !== undefined ? { storeTitle } : {}),
      ...(shortTitle !== undefined ? { shortTitle } : {}),
    },
  };
}

