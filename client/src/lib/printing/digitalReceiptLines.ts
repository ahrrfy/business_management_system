/**
 * أسطر الكرت الرقميّ على الإيصال (ش١٠) — **مصدر حقيقة واحد** للمسارين:
 * الراسم الحراريّ (`receiptRaster.ts`) وقالب المتصفّح (`printTemplates.ts`).
 *
 * سببُ التوحيد (معيار خروج ش١٠): «نفس البيانات في المسارين». كتابةُ التنسيق مرّتين
 * تُنتج انحرافاً صامتاً — إيصالٌ حراريّ يعرض شيئاً ونسخةُ المتصفّح تعرض غيره.
 *
 * سياسة الخصوصية (§١٢.٢): **لا تُطبع** حصة المزوّد ولا الربح ولا رصيد المحفظة —
 * النوع نفسه لا يحمل هذه الحقول، فلا يمكن تسريبها سهواً. وأرقام الهواتف تُقنَّع وسطها
 * افتراضياً في نسخة الزبون.
 */

import { D } from "@/lib/money";

/** Keep every persisted invoice item, including repeated cards; never spread private fields. */
export function digitalCheckoutReceiptLines(lines: readonly {
  name: string; unitName: string | null; quantity: string | number;
  unitPrice: string | number; total: string | number; isGift?: boolean;
}[]) {
  return lines.map((line) => ({
    name: line.isGift ? `${line.name} — هدية مجاناً` : line.name,
    unit: line.unitName || "وحدة",
    qty: D(line.quantity).toNumber(),
    price: D(line.unitPrice).toNumber(),
    total: D(line.total).toNumber(),
  }));
}

export type DigitalFulfillmentStatus =
  | "ISSUED"
  | "LOSS_REFUND_PENDING"
  | "REVERSED"
  | "LOSS_REFUND"
  | (string & {});

/** لقطة الكرت الرقميّ كما تصل من الخادم — بلا أي حقلٍ ماليّ داخليّ. */
export interface DigitalReceiptDetail {
  invoiceItemId?: number;
  lineName: string;
  offeringType?: string | null;
  faceValue?: string | null;
  subscriptionDurationDays?: number | string | null;
  issuedAt?: string | Date | null;
  createdAt?: string | Date | null;
  invoiceDate?: string | Date | null;
  expiresAt?: string | Date | null;
  fulfillmentStatus?: DigitalFulfillmentStatus | null;
  providerName?: string | null;
  referenceLabel?: string | null;
  providerReference?: string | null;
  studentName?: string | null;
  studentPhone?: string | null;
  guardianPhone?: string | null;
  studentAddress?: string | null;
}

export interface DigitalLinesOptions {
  /** إخفاء وسط أرقام الهواتف عند طلب نسخة خصوصية صراحةً. */
  maskPhones?: boolean;
  /** تاريخ إصدار الفاتورة لحساب انتهاء الاشتراك بتوقيت بغداد عند عدم وروده على البند. */
  invoiceDate?: string | Date | null;
  /** استبعاد الكروت المعكوسة/المستردة كلياً بدل طباعة سطر حالة معكوسة بلا مرجع. */
  excludeReversed?: boolean;
}

const BAGHDAD_OFFSET_MS = 3 * 3600_000;
const pad2 = (n: number) => String(n).padStart(2, "0");

export function isReversedDigitalStatus(
  status: string | null | undefined,
): boolean {
  return status === "REVERSED" || status === "LOSS_REFUND";
}

function parseBaghdadCalendarParts(
  raw: string | Date | null | undefined,
): { y: number; m: number; d: number } | null {
  if (raw == null || raw === "") return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const ymd = /^(\d{4})[-/](\d{2})[-/](\d{2})$/.exec(trimmed);
    if (ymd) {
      const y = Number(ymd[1]);
      const m = Number(ymd[2]);
      const d = Number(ymd[3]);
      const check = new Date(Date.UTC(y, m - 1, d));
      if (
        check.getUTCFullYear() === y &&
        check.getUTCMonth() === m - 1 &&
        check.getUTCDate() === d
      ) {
        return { y, m, d };
      }
      return null;
    }
    const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
    if (dmy) {
      const d = Number(dmy[1]);
      const m = Number(dmy[2]);
      const y = Number(dmy[3]);
      const check = new Date(Date.UTC(y, m - 1, d));
      if (
        check.getUTCFullYear() === y &&
        check.getUTCMonth() === m - 1 &&
        check.getUTCDate() === d
      ) {
        return { y, m, d };
      }
      return null;
    }
    const normalizedTimestamp =
      /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed)
        ? `${trimmed.replace(" ", "T")}Z`
        : trimmed;
    const dt = new Date(normalizedTimestamp);
    if (Number.isNaN(dt.getTime())) return null;
    const b = new Date(dt.getTime() + BAGHDAD_OFFSET_MS);
    return { y: b.getUTCFullYear(), m: b.getUTCMonth() + 1, d: b.getUTCDate() };
  }
  if (Number.isNaN(raw.getTime())) return null;
  const b = new Date(raw.getTime() + BAGHDAD_OFFSET_MS);
  return { y: b.getUTCFullYear(), m: b.getUTCMonth() + 1, d: b.getUTCDate() };
}

/** ينسّق تاريخاً بصيغة YYYY/MM/DD في المنطقة الزمنية Asia/Baghdad (UTC+3). */
export function formatBaghdadYmd(
  raw: string | Date | null | undefined,
): string | null {
  const parts = parseBaghdadCalendarParts(raw);
  if (!parts) return null;
  return `${parts.y}/${pad2(parts.m)}/${pad2(parts.d)}`;
}

function normalizePositiveDurationDays(
  raw: number | string | null | undefined,
): number | null {
  const num =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : NaN;
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : null;
}

/** يحسب تاريخ انتهاء الاشتراك بصيغة YYYY/MM/DD بتوقيت بغداد (UTC+3). */
export function computeSubscriptionExpiryBaghdad(
  durationDays: number | string | null | undefined,
  baseDate?: string | Date | null,
  explicitExpiresAt?: string | Date | null,
): string | null {
  const explicit = formatBaghdadYmd(explicitExpiresAt);
  if (explicit) return explicit;
  const days = normalizePositiveDurationDays(durationDays);
  if (days == null) return null;
  const start = parseBaghdadCalendarParts(baseDate);
  if (!start) return null;
  const target = new Date(Date.UTC(start.y, start.m - 1, start.d + days));
  return `${target.getUTCFullYear()}/${pad2(target.getUTCMonth() + 1)}/${pad2(target.getUTCDate())}`;
}

/**
 * يُقنّع وسط الرقم ويُبقي بدايته ونهايته: `+9647701234567` → `+96477•••4567`.
 * أرقامٌ قصيرة جداً تُقنَّع كلياً بدل كشفها.
 */
export function maskPhone(raw: string | null | undefined): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  const keepHead = 5;
  const keepTail = 4;
  if (s.length <= keepHead + keepTail) return "•".repeat(s.length);
  return `${s.slice(0, keepHead)}${"•".repeat(Math.max(3, s.length - keepHead - keepTail))}${s.slice(-keepTail)}`;
}

export const DEFAULT_DIGITAL_REFERENCE_LABEL = "رقم العملية / رمز الكرت";

function firstValidBaghdadDate(
  ...candidates: Array<string | Date | null | undefined>
): string | Date | null {
  for (const candidate of candidates) {
    if (parseBaghdadCalendarParts(candidate) != null) {
      return candidate ?? null;
    }
  }
  return null;
}

/**
 * يبني أسطر العرض لكرتٍ واحد بالترتيب المنصوص عليه في §١٢.٢.
 * يعيد أزواج (تسمية، قيمة) كي يرسمها كل مسارٍ بأسلوبه دون إعادة اشتقاق المحتوى.
 * الكروت المعكوسة (REVERSED / LOSS_REFUND) تُوسَم بحالتها وتُحجب مراجعها/أرقامها السرية.
 */
export function digitalDetailLines(
  d: DigitalReceiptDetail,
  opts: DigitalLinesOptions = {},
): { label: string; value: string }[] {
  if (isReversedDigitalStatus(d.fulfillmentStatus)) {
    if (opts.excludeReversed === true) return [];
    const reversedOut: { label: string; value: string }[] = [];
    if (d.studentName?.trim()) {
      reversedOut.push({ label: "الطالب", value: d.studentName.trim() });
    }
    reversedOut.push({
      label: "الحالة",
      value:
        d.fulfillmentStatus === "LOSS_REFUND"
          ? "مسترد — ملغى (غير فعال)"
          : "معكوس — ملغى (غير فعال)",
    });
    return reversedOut;
  }

  const mask = opts.maskPhones === true;
  const out: { label: string; value: string }[] = [];
  const phone = (v: string | null | undefined) => (mask ? maskPhone(v) : (v ?? "").trim());

  if (d.studentName?.trim()) out.push({ label: "الطالب", value: d.studentName.trim() });
  if (d.studentPhone?.trim()) out.push({ label: "هاتف الطالب", value: phone(d.studentPhone) });
  if (d.guardianPhone?.trim()) out.push({ label: "هاتف ولي الأمر", value: phone(d.guardianPhone) });
  if (d.studentAddress?.trim()) out.push({ label: "العنوان", value: d.studentAddress.trim() });
  if (d.providerReference?.trim()) out.push({ label: d.referenceLabel?.trim() || DEFAULT_DIGITAL_REFERENCE_LABEL, value: d.providerReference.trim() });

  const days = normalizePositiveDurationDays(d.subscriptionDurationDays);
  const baseDate = firstValidBaghdadDate(
    d.issuedAt,
    d.createdAt,
    d.invoiceDate,
    opts.invoiceDate,
  );
  const expiryYmd = computeSubscriptionExpiryBaghdad(days, baseDate, d.expiresAt);
  if (days != null && expiryYmd) {
    out.push({
      label: "مدة الاشتراك",
      value: `${days} يوم · ينتهي في: ${expiryYmd}`,
    });
  } else if (expiryYmd) {
    out.push({ label: "ينتهي في", value: expiryYmd });
  }

  return out;
}

/** نص موحّد لعمود مواصفات البند في مطبوعات A4 وPDF الرسمية. */
export function formatDigitalItemSpecText(
  d: DigitalReceiptDetail,
  opts: DigitalLinesOptions = {},
): string | null {
  const rows = digitalDetailLines(d, opts);
  if (!rows.length) return null;
  return rows.map((r) => `${r.label}: ${r.value}`).join(" · ");
}

/** كل التفاصيل مرتّبةً بأسطرها — يستهلكها المساران كما هي. */
export function buildDigitalBlocks(
  details: DigitalReceiptDetail[] | null | undefined,
  opts: DigitalLinesOptions = {},
): { lineName: string; rows: { label: string; value: string }[] }[] {
  if (!details?.length) return [];
  return details
    .filter((d) => !(opts.excludeReversed === true && isReversedDigitalStatus(d.fulfillmentStatus)))
    .map((d) => ({
      lineName: isReversedDigitalStatus(d.fulfillmentStatus)
        ? `${d.lineName} (${d.fulfillmentStatus === "LOSS_REFUND" ? "مسترد — ملغى" : "معكوس — ملغى"})`
        : d.lineName,
      rows: digitalDetailLines(d, opts),
    }))
    .filter((b) => b.rows.length > 0);
}

/** يرفق تاريخ الفاتورة بكل بند رقمي لم يحمل تاريخ إصدار أو انتهاء صريح من الخادم. */
export function withInvoiceDateOnDigitalDetails(
  details: ReadonlyArray<DigitalReceiptDetail> | null | undefined,
  invoiceDate?: string | Date | null,
): DigitalReceiptDetail[] {
  if (!details?.length) return [];
  if (!parseBaghdadCalendarParts(invoiceDate)) return [...details];
  return details.map((d) =>
    parseBaghdadCalendarParts(d.issuedAt) ||
    parseBaghdadCalendarParts(d.createdAt) ||
    parseBaghdadCalendarParts(d.invoiceDate) ||
    parseBaghdadCalendarParts(d.expiresAt)
      ? d
      : { ...d, invoiceDate },
  );
}

export interface DigitalSaleDetailRowLike {
  invoiceItemId?: number | null;
  offeringName: string;
  offeringType?: string | null;
  faceValue?: string | null;
  subscriptionDurationDays?: number | string | null;
  createdAt?: string | Date | null;
  issuedAt?: string | Date | null;
  invoiceDate?: string | Date | null;
  expiresAt?: string | Date | null;
  referenceLabel?: string | null;
  providerReference?: string | null;
  fulfillmentStatus?: DigitalFulfillmentStatus | null;
  studentName?: string | null;
  studentNameSnapshot?: string | null;
  studentPhone?: string | null;
  studentPhoneSnapshot?: string | null;
  guardianPhone?: string | null;
  guardianPhoneSnapshot?: string | null;
  studentAddress?: string | null;
  studentAddressSnapshot?: string | null;
}

/** يحوّل صفوف `digitalCards.sales.saleDetails` إلى لقطات طباعة زبون خالية من التكلفة/الربح. */
export function mapSaleDetailsToDigitalReceiptDetails(
  rows: ReadonlyArray<DigitalSaleDetailRowLike> | null | undefined,
  invoiceDate?: string | Date | null,
): DigitalReceiptDetail[] {
  if (!rows?.length) return [];
  return withInvoiceDateOnDigitalDetails(
    rows.map((item) => ({
      invoiceItemId:
        item.invoiceItemId != null ? Number(item.invoiceItemId) : undefined,
      lineName: item.offeringName,
      offeringType: item.offeringType ?? null,
      faceValue: item.faceValue ?? null,
      subscriptionDurationDays: normalizePositiveDurationDays(
        item.subscriptionDurationDays,
      ),
      createdAt: item.createdAt ?? null,
      issuedAt: item.issuedAt ?? null,
      invoiceDate: item.invoiceDate ?? null,
      expiresAt: item.expiresAt ?? null,
      referenceLabel: item.referenceLabel ?? null,
      providerReference: item.providerReference ?? null,
      fulfillmentStatus: item.fulfillmentStatus ?? null,
      studentName: item.studentName ?? item.studentNameSnapshot ?? null,
      studentPhone: item.studentPhone ?? item.studentPhoneSnapshot ?? null,
      guardianPhone: item.guardianPhone ?? item.guardianPhoneSnapshot ?? null,
      studentAddress: item.studentAddress ?? item.studentAddressSnapshot ?? null,
    })),
    invoiceDate,
  );
}

/** يجلب لقطات الطباعة الرقمية للفاتورة من `printDetails` أو بديل `saleDetails` بأمان. */
export async function fetchDigitalReceiptDetails(
  digitalSalesUtils: {
    printDetails: {
      fetch: (input: { invoiceId: number }) => Promise<ReadonlyArray<DigitalReceiptDetail>>;
    };
    saleDetails: {
      fetch: (input: { invoiceId: number }) => Promise<ReadonlyArray<DigitalSaleDetailRowLike>>;
    };
  },
  opts: {
    invoiceId: number;
    invoiceDate?: string | Date | null;
    canReadDigital: boolean;
    canReadDigitalSaleDetails: boolean;
  },
): Promise<DigitalReceiptDetail[]> {
  if (opts.canReadDigital) {
    const rows = await digitalSalesUtils.printDetails
      .fetch({ invoiceId: opts.invoiceId })
      .catch(() => null);
    if (rows != null) {
      return withInvoiceDateOnDigitalDetails(rows, opts.invoiceDate);
    }
  }
  if (opts.canReadDigitalSaleDetails) {
    const rows = await digitalSalesUtils.saleDetails
      .fetch({ invoiceId: opts.invoiceId })
      .catch(() => [] as DigitalSaleDetailRowLike[]);
    return mapSaleDetailsToDigitalReceiptDetails(rows, opts.invoiceDate);
  }
  return [];
}

/** يضمن تمرير `"CREDIT"` لإعادة الطباعة الحرارية عندما تكون الفاتورة آجلة بلا `paymentMethod` مخزّن. */
export function withCreditFallbackOnReceiptSource<
  T extends {
    paymentMethod?: string | null;
    paymentMode?: string | null;
    collectCreditOnDelivery?: boolean | null;
  },
>(invoice: T): T {
  if (
    !invoice.paymentMethod &&
    invoice.paymentMode === "CREDIT" &&
    !invoice.collectCreditOnDelivery
  ) {
    return { ...invoice, paymentMethod: "CREDIT" };
  }
  return invoice;
}

/** ملحق نصّي مختصر لبند رقمي فعّال في رسائل واتساب اليدوية (يحجب الكروت المعكوسة/المستردة). */
export function formatActiveDigitalWhatsAppSuffix(
  itemId: number | null | undefined,
  details: ReadonlyArray<DigitalReceiptDetail> | null | undefined,
  invoiceDate?: string | Date | null,
): string {
  if (itemId == null || !details?.length) return "";
  const match = details.find(
    (d) => d.invoiceItemId != null && Number(d.invoiceItemId) === Number(itemId),
  );
  if (!match || isReversedDigitalStatus(match.fulfillmentStatus)) return "";
  const spec = formatDigitalItemSpecText(match, { invoiceDate });
  return spec ? ` (${spec})` : "";
}

/** هل بند الفاتورة يمثّل بطاقة رقمية أو اشتراكاً (بالربط مع digitalSaleDetails أو بصمة الصنف الرقمي)؟ */
export function isDigitalInvoiceLine(
  item: {
    id?: number | null;
    productType?: string | null;
    sku?: string | null;
    unitName?: string | null;
  },
  digitalItemIds?: ReadonlySet<number> | null,
): boolean {
  if (item.id != null && digitalItemIds?.has(Number(item.id))) return true;
  if (item.productType === "DIGITAL_CARD") return true;
  return (
    /^DC-\d+$/i.test(String(item.sku ?? "").trim()) &&
    String(item.unitName ?? "").trim() === "بطاقة"
  );
}

/** هل تحتوي الفاتورة على أي بند بطاقة رقمية/اشتراك (لحجب مسارات التصحيح الكامل المرفوضة خادمياً)؟ */
export function hasAnyDigitalInvoiceLine(
  invoice: {
    sourceType?: string | null;
    allLinesDigital?: boolean | number | null;
    items?: ReadonlyArray<{
      id?: number | null;
      productType?: string | null;
      sku?: string | null;
      unitName?: string | null;
    }> | null;
  } | null | undefined,
  digitalDetails?: ReadonlyArray<{ invoiceItemId?: number | null }> | null,
): boolean {
  if (!invoice || invoice.sourceType === "WORKORDER") return false;
  if (invoice.allLinesDigital) return true;
  if ((digitalDetails?.length ?? 0) > 0) return true;
  const items = invoice.items ?? [];
  return items.some((item) => isDigitalInvoiceLine(item, null));
}

/**
 * فاتورة بطاقات واشتراكات رقمية صرفة (`allLinesDigital`) بلا أي بند مخزني أو أمر شغل.
 * الفواتير المختلطة (كتب + بطاقة رقمية) تعيد `false` فتحتفظ بإجراءات التوصيل والتسليم.
 */
export function isPureDigitalInvoice(
  invoice: {
    sourceType?: string | null;
    allLinesDigital?: boolean | number | null;
    items?: ReadonlyArray<{
      id?: number | null;
      productType?: string | null;
      sku?: string | null;
      unitName?: string | null;
    }> | null;
  } | null | undefined,
  digitalDetails?: ReadonlyArray<{ invoiceItemId?: number | null }> | null,
): boolean {
  if (!invoice) return false;
  if (invoice.sourceType === "WORKORDER") return false;
  if (invoice.allLinesDigital != null) return Boolean(invoice.allLinesDigital);
  const items = invoice.items ?? [];
  if (items.length === 0) return false;
  const digitalIds = new Set<number>();
  for (const d of digitalDetails ?? []) {
    if (d.invoiceItemId != null && Number.isFinite(Number(d.invoiceItemId))) {
      digitalIds.add(Number(d.invoiceItemId));
    }
  }
  return items.every((item) => isDigitalInvoiceLine(item, digitalIds));
}
