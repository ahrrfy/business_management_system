/**
 * PDF المستندات الرسمية (فاتورة مبيعات / عرض سعر) — يُولَّد خادمياً للمشاركة عبر واتساب
 * والتسليم الإلكتروني. أُعيد بناؤه (٣/٨/٢٦) بعد ملاحظات المالك على النسخة الأولى:
 *  - الكمية كانت تُطبع خام «112.000» ⇒ الآن تنسيق بلا أصفار زائدة وبفواصل الآلاف.
 *  - «الخط السميك» كان زيفاً (bold=regular) ⇒ محاكاة سماكة بالرسم المزدوج للعربي +
 *    Helvetica-Bold حقيقي للأرقام اللاتينية، وأحجام أكبر عموماً.
 *  - لا معلومات تواصل ⇒ الترويسة والتذييل يحملان العنوان والهواتف من هوية الشركة الموحّدة.
 *  - لا QR ⇒ QR حقيقي قابل للمسح (بيانات المستند) أسفل يمين المستند.
 *  - تفقيط المبلغ + شريط إجمالي أخضر داكن + متبقٍّ بالأحمر — بمطابقة هوية قوالب المتصفح A4.
 *  - «الصنف» ⇒ «المنتج» (مسرد المصطلحات المعتمد).
 */
import fontkit from "@pdf-lib/fontkit";
import Decimal from "decimal.js";
import { PDFDocument, PDFFont, PDFImage, PDFPage, StandardFonts, rgb } from "pdf-lib";
import { readFile } from "node:fs/promises";
import path from "node:path";
import QRCode from "qrcode";
import { resolveCompanyIdentity, type CompanyIdentityData } from "@shared/companyIdentity";
import {
  resolvePrintedExtraChargesTotals,
  type InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import { isDeadInvoiceStatus, invoiceStatusLabel } from "@shared/invoiceStatus";
import { fmtQty } from "@shared/quantityFormat";
import { formatArabicMoneyWords } from "@shared/tafqit";
import {
  formatCashContainerLabelAr,
  formatPaymentMethodLabelAr,
  summarizeTenderLegs,
  type TenderBreakdownLeg,
} from "@shared/tenderBreakdown";

export type OfficialDocumentKind = "INVOICE" | "QUOTATION";

export interface OfficialDocumentPdfData {
  kind: OfficialDocumentKind;
  number: string;
  workOrderNumber?: string | null;
  date: string | Date | null;
  validUntil?: string | Date | null;
  customerName?: string | null;
  customerPhone?: string | null;
  companyProfile?: Partial<CompanyIdentityData> | null;
  companyIdentity?: Partial<CompanyIdentityData> | null;
  subtotal: string | number;
  discountAmount?: string | number | null;
  taxAmount?: string | number | null;
  total: string | number;
  paidAmount?: string | number | null;
  /**
   * حالة الفاتورة من `invoices.status` — تُحدِّد ما إذا كانت الفاتورة **ميّتة** (مُلغاة/مُرتجَعة
   * بالكامل/مُستبدَلة) فيُعرَض مستندٌ تاريخيٌّ لا مطالبة. غيابُها = fail-safe (نسخة تاريخية).
   * ⚠️ لا يُطبَّق منطق الحالات الميّتة على `QUOTATION` — عرضُ السعر ليس فاتورة.
   */
  status?: string | null;
  /**
   * مجموع المرتجَع من الفاتورة (`invoices.returnedTotal`). المطالبة الفعليّة = max(total − paid − returned, 0).
   * لا شارة «المتبقي» بالأحمر إن كانت الفاتورة ميّتة، ولا يجوز حساب المطالبة بـ`total−paid` وحدها
   * لأنّ المرتجع الجزئيّ لفاتورة حيّة يُنقص المطالبة كذلك (لا يمسّ `paidAmount` أبداً).
   */
  returnedTotal?: string | number | null;
  /** صافي شطب الديون المعدومة (AR_BAD_DEBT_WRITEOFF) حتى لا يُطبع المبلغ المشطوب كمتبقٍّ مستحق. */
  badDebtWriteOffTotal?: string | number | null;
  paymentMode?: string | null;
  paymentMethod?: string | null;
  payments?: readonly TenderBreakdownLeg[] | null;
  deliveryFee?: string | number | null;
  deliveryFree?: boolean | null;
  deliveryWaivedAmount?: string | number | null;
  heldDeliveryFee?: string | number | null;
  cashRoundingAdjustment?: string | number | null;
  collectCreditOnDelivery?: boolean | null;
  extraCharges?: InvoiceExtraChargesSummary | null;
  notes?: string | null;
  items: Array<{
    productName: string;
    specText?: string | null;
    variantName?: string | null;
    unitName?: string | null;
    quantity: string | number;
    unitPrice: string | number;
    total: string | number;
  }>;
}

/**
 * ملخّص المطالبة لفاتورة (نتيجة عقد ثلاثيّ الحالات): مصدر الحقيقة الوحيد لما يُرسَم في
 * منطقة الإجماليات. الراسم يستهلك هذه القيم فحسب — لا يُعيد الحساب ولا يُقرِّر العرض.
 *
 * لماذا دالّة نقيّة منفصلة عن الرسم:
 *  - قابليّة الاختبار: مصفوفة الحالات الميّتة تُختبَر مباشرةً بلا فكّ ترميز PDF.
 *  - مصدرٌ واحد: أيّ قناة تعيد استعمال هذه الحمولة (واتساب/التنزيل/…) ترى نفس القرار.
 *  - `decimal.js`: نحسب المطالبة مرّةً بدقّةٍ ثابتة (`total − paid − returned`) بدل تقريبٍ لكلّ حدٍّ منفصل.
 */
export interface InvoiceClaimSummary {
  /** الفاتورة ميّتة (`CANCELLED`/`RETURNED`/`SUPERSEDED`) ⇒ لا مطالبة مهما كانت الحسابات. */
  readonly isDead: boolean;
  /** التعريب العربيّ لحالة الفاتورة عبر `invoiceStatusLabel` — لعرضٍ آمن (لا رمز خام). */
  readonly statusLabel: string;
  /** المطالبة الحاليّة بالدينار العراقي (مُقرَّبةً لعددٍ صحيح): 0 للفواتير الميّتة. */
  readonly currentClaim: number;
  /** المدفوع (نصّاً كما وُرد). */
  readonly paidAmount: string;
  /** المرتجَع (نصّاً كما وُرد). */
  readonly returnedTotal: string;
  /** أظهر شريط «نسخة تاريخية» أعلى المستند. */
  readonly showHistoricalBanner: boolean;
  /** أظهر صفّ «المدفوع» في الإجماليات (فاتورة + قيمة معلومة). */
  readonly showPaidRow: boolean;
  /** أظهر صفّ «المرتجع» (فاتورة + returned > 0). */
  readonly showReturnedRow: boolean;
  /** أظهر شريط «المتبقي» الأحمر (فاتورة **حيّة** + مطالبة > 0). لا يشتعل على ميّتة أبداً. */
  readonly showRedOutstandingRow: boolean;
  /** أظهر صفّ «المطالبة الحاليّة» المحايد بقيمة 0 (فاتورة ميّتة فقط). */
  readonly showDeadZeroClaimRow: boolean;
  /** تسمية الشريط الأخضر الكبير: «الإجمالي المستحق» للحيّة/«الإجمالي الأصلي» للميّتة. */
  readonly grandBarLabel: string;
  /** طريقة الدفع المعرّبة للعرض في ملخص الإجماليات (إن توفرت). */
  readonly paymentMethodDisplay?: string | null;
  /** تفصيل أشطر الدفع عند التقسيم أو توفّر مصفوفة دفعات. */
  readonly paymentLegRows?: ReadonlyArray<{ label: string; value: string }>;
  /** إفصاح عرض التوصيل المجاني على حساب المكتبة. */
  readonly freeShippingDisclosure?: string | null;
  /** قيمة أمانة أجرة التوصيل المقبوضة مع الفاتورة لصالح المندوب. */
  readonly heldDeliveryFeeAmount?: string | null;
  /** إجمالي المقبوض من العميل شاملاً أمانة أجرة التوصيل (لمطابقة إشعار البطاقة). */
  readonly totalCollectedWithDelivery?: string | null;
}

const HISTORICAL_BANNER_TEXT = "نسخة تاريخية — غير صالحة للمطالبة";

function resolvePdfExtraChargesTotals(
  data: OfficialDocumentPdfData,
  isDead: boolean,
  goodsRemaining?: string | null,
) {
  if (data.kind !== "INVOICE") {
    return resolvePrintedExtraChargesTotals({
      goodsTotal: data.total ?? 0,
      isDead: false,
      extraCharges: null,
    });
  }
  const totalD = new Decimal(data.total ?? 0);
  const returnedRaw =
    data.returnedTotal != null ? String(data.returnedTotal) : "0";
  const returnedD = new Decimal(returnedRaw || "0");
  const goodsCurrentD = Decimal.max(0, totalD.minus(returnedD));
  return resolvePrintedExtraChargesTotals({
    goodsTotal: data.total ?? 0,
    goodsCurrentTotal: goodsCurrentD.toFixed(2),
    goodsPaid: data.paidAmount,
    goodsRemaining,
    paymentMode: data.paymentMode,
    collectCreditOnDelivery: data.collectCreditOnDelivery,
    isDead,
    extraCharges: data.extraCharges,
  });
}

/**
 * يحسب ملخّص المطالبة والقرارات البصريّة. **نقيّة** — بلا آثار جانبيّة، بلا رسم.
 *
 * للفاتورة الحيّة: `currentClaim = max(total − paid − returned, 0)` بـ`decimal.js`
 * (لا تقريبٍ لكلّ حدٍّ منفصل: التقريبُ في نهاية الحساب مرّةً واحدة).
 *
 * للفاتورة الميّتة (`isDeadInvoiceStatus`): المطالبة **صفر** حتّى إن كان
 * `total − paid − returned > 0` (كالحالة الحرجة `CANCELLED` بلا مرتجع). القرار سياسيّ لا حسابيّ.
 *
 * للحالة `undefined`/غير معروفة: fail-safe = نسخة تاريخية بلا مطالبة (لا نطالب بمالٍ لا نعرف حالته).
 */
export function computeInvoiceClaim(data: OfficialDocumentPdfData): InvoiceClaimSummary {
  const paidRaw = data.paidAmount != null ? String(data.paidAmount) : "0";
  const returnedRaw = data.returnedTotal != null ? String(data.returnedTotal) : "0";

  if (data.kind !== "INVOICE") {
    return {
      isDead: false,
      statusLabel: "",
      currentClaim: 0,
      paidAmount: paidRaw,
      returnedTotal: returnedRaw,
      showHistoricalBanner: false,
      showPaidRow: false,
      showReturnedRow: false,
      showRedOutstandingRow: false,
      showDeadZeroClaimRow: false,
      grandBarLabel: "الإجمالي",
      paymentMethodDisplay: null,
      paymentLegRows: [],
      freeShippingDisclosure: null,
      heldDeliveryFeeAmount: null,
      totalCollectedWithDelivery: null,
    };
  }

  const dead = isDeadInvoiceStatus(data.status);
  const unknownStatus = data.status == null || data.status === "";
  const historical = dead || unknownStatus;

  const total = new Decimal(data.total ?? 0);
  const paid = new Decimal(paidRaw || "0");
  const returned = new Decimal(returnedRaw || "0");
  const badDebtWriteOff = new Decimal(data.badDebtWriteOffTotal ?? 0);
  const rawClaim = total.minus(paid).minus(returned).minus(badDebtWriteOff);
  const claim = rawClaim.gt(0) ? rawClaim : new Decimal(0);
  const returnedPositive = returned.gt(0);
  const paidKnown = data.paidAmount != null;
  const extra = resolvePdfExtraChargesTotals(data, dead, claim.toFixed(2));
  const currentClaim = historical
    ? 0
    : new Decimal(extra.combinedRemaining).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
  const effectivePaidAmount = extra.hasExtraCharges
    ? (extra.combinedPaid ?? paidRaw)
    : paidRaw;

  const activeLegs = (data.payments ?? []).filter((leg) =>
    new Decimal(leg.amount ?? 0).gt(0),
  );
  const legSummary = activeLegs.length > 0 ? summarizeTenderLegs(activeLegs) : null;
  const paymentMethodDisplay = !dead
    ? legSummary && new Decimal(legSummary.grandTotal).gt(0)
      ? formatPaymentMethodLabelAr(legSummary.effectiveMethod)
      : data.paymentMethod?.trim()
        ? formatPaymentMethodLabelAr(data.paymentMethod)
        : null
    : null;
  const paymentLegRows =
    !dead && activeLegs.length > 0
      ? activeLegs.map((leg) => {
          const mUpper = (leg.method ?? "").trim().toUpperCase();
          if (mUpper === "CASH") {
            const dest = formatCashContainerLabelAr({
              cashBucket: leg.cashBucket,
              shiftId: leg.shiftId,
              shiftUserName: leg.shiftUserName,
            });
            return {
              label: dest ? `نقدي (${dest})` : "شطر نقدي",
              value: new Decimal(leg.amount).toFixed(2),
            };
          }
          const cleanRef = leg.reference?.trim();
          return {
            label: cleanRef
              ? `${formatPaymentMethodLabelAr(leg.method)} #${cleanRef}`
              : `شطر ${formatPaymentMethodLabelAr(leg.method)}`,
            value: new Decimal(leg.amount).toFixed(2),
          };
        })
      : [];

  const waivedD = new Decimal(data.deliveryWaivedAmount ?? 0);
  const freeShippingDisclosure =
    !dead && data.deliveryFree === true
      ? waivedD.gt(0)
        ? `مجاني (${money(waivedD.toFixed(2))})`
        : "مجاني على المكتبة"
      : null;

  const heldFeeD = !dead
    ? Decimal.max(0, new Decimal(data.heldDeliveryFee ?? 0))
    : new Decimal(0);
  const heldDeliveryFeeAmount = heldFeeD.gt(0) ? heldFeeD.toFixed(2) : null;
  const effectivePaidD = new Decimal(effectivePaidAmount || "0");
  const totalCollectedWithDelivery =
    heldFeeD.gt(0)
      ? effectivePaidD.plus(heldFeeD).toFixed(2)
      : null;

  return {
    isDead: dead,
    statusLabel: unknownStatus ? "" : invoiceStatusLabel(data.status),
    currentClaim,
    paidAmount: effectivePaidAmount,
    returnedTotal: returnedRaw,
    showHistoricalBanner: historical,
    showPaidRow: paidKnown || extra.hasExtraCharges,
    showReturnedRow: returnedPositive,
    showRedOutstandingRow: !historical && currentClaim > 0,
    showDeadZeroClaimRow: historical,
    grandBarLabel: historical ? "الإجمالي الأصلي" : "الإجمالي المستحق",
    paymentMethodDisplay,
    paymentLegRows,
    freeShippingDisclosure,
    heldDeliveryFeeAmount,
    totalCollectedWithDelivery,
  };
}

export { HISTORICAL_BANNER_TEXT };

// ─── هوية بصرية (تطابق BRAND في قوالب المتصفح) ──────────────────────────────
const GREEN = rgb(13 / 255, 107 / 255, 82 / 255);
const GREEN_DARK = rgb(13 / 255, 59 / 255, 46 / 255);
const GREEN_PALE = rgb(240 / 255, 249 / 255, 245 / 255);
const GREEN_ACCENT = rgb(207 / 255, 231 / 255, 222 / 255);
const BORDER = rgb(214 / 255, 214 / 255, 207 / 255);
const BORDER_DARK = rgb(107 / 255, 110 / 255, 102 / 255);
const LIGHT = rgb(250 / 255, 250 / 255, 247 / 255);
const ZEBRA = rgb(246 / 255, 246 / 255, 242 / 255);
const RED = rgb(138 / 255, 31 / 255, 17 / 255);
const RED_BG = rgb(253 / 255, 236 / 255, 234 / 255);
const INK = rgb(28 / 255, 31 / 255, 29 / 255);
const BLACK = rgb(0, 0, 0);
const WHITE = rgb(1, 1, 1);

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 34;
const CONTENT_W = PAGE_W - MARGIN * 2;

/** مبالغ IQD بلا كسور (الفلوس لا تُتداول) وبفواصل آلاف. */
function money(value: string | number | null | undefined): string {
  try {
    const d = new Decimal(value ?? 0);
    if (!d.isFinite()) return "0";
    const intStr = d.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    const neg = intStr.startsWith("-");
    const digits = neg ? intStr.slice(1) : intStr;
    const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return neg ? `-${grouped}` : grouped;
  } catch {
    return "0";
  }
}

/** كميات — عبر Decimal بدون تحويلات عائمة. */
function qtyText(value: string | number | null | undefined): string {
  try {
    const d = new Decimal(value ?? 0);
    if (!d.isFinite()) return String(value ?? "");
    return fmtQty(d.toDecimalPlaces(3, Decimal.ROUND_HALF_UP));
  } catch {
    return String(value ?? "");
  }
}

function pdfItemSummary(items: OfficialDocumentPdfData["items"]): string {
  const count = `عدد الأصناف: ${items.length}`;
  if (!items.length) return count;
  const byUnit = new Map<string, Decimal>();
  let allPieces = true;
  let pieces = new Decimal(0);
  for (const item of items) {
    let q: Decimal;
    try {
      q = new Decimal(item.quantity ?? 0);
      if (!q.isFinite() || q.isNegative()) return count;
    } catch {
      return count;
    }
    const unit = item.unitName?.trim() || "وحدة غير محددة";
    if (unit === "قطعة" && q.isInteger()) pieces = pieces.plus(q);
    else allPieces = false;
    byUnit.set(unit, (byUnit.get(unit) ?? new Decimal(0)).plus(q));
  }
  if (allPieces) return `${count} • مجموع القطع: ${fmtQty(pieces)}`;
  const breakdown = Array.from(byUnit, ([u, q]) => `${fmtQty(q)} ${u}`);
  return `${count} • الكميات حسب الوحدة: ${breakdown.join(" + ")}`;
}

async function embedCompanyLogo(
  pdf: PDFDocument,
  logoUrl?: string | null,
): Promise<PDFImage | null> {
  if (logoUrl && /^data:image\/png;base64,/i.test(logoUrl)) {
    try {
      const bytes = Buffer.from(logoUrl.split(",")[1] ?? "", "base64");
      if (bytes.length > 0 && bytes.length < 2_000_000) return await pdf.embedPng(bytes);
    } catch { /* fall through to bundled logo */ }
  }
  if (logoUrl && /^data:image\/jpe?g;base64,/i.test(logoUrl)) {
    try {
      const bytes = Buffer.from(logoUrl.split(",")[1] ?? "", "base64");
      if (bytes.length > 0 && bytes.length < 2_000_000) return await pdf.embedJpg(bytes);
    } catch { /* fall through to bundled logo */ }
  }
  const candidates = [
    path.resolve(process.cwd(), "server", "assets", "logo.png"),
    path.resolve(process.cwd(), "dist", "public", "logo.png"),
    path.resolve(process.cwd(), "client", "public", "logo.png"),
  ];
  for (const candidate of candidates) {
    try {
      const bytes = new Uint8Array(await readFile(candidate));
      return await pdf.embedPng(bytes);
    } catch { /* try next */ }
  }
  return null;
}

function dateText(value: string | Date | null | undefined): string {
  if (!value) return "-";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
  return d.toLocaleDateString("en-GB", { timeZone: "Asia/Baghdad" });
}

function safeFileNumber(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, "-").trim() || "document";
}

async function readCairoFont(): Promise<Uint8Array> {
  const filename = "Cairo-Variable.ttf";
  const candidates = [
    path.resolve(process.cwd(), "server", "assets", "fonts", filename),
    path.resolve(process.cwd(), "dist", "public", "fonts", filename),
    path.resolve(process.cwd(), "client", "public", "fonts", filename),
  ];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return new Uint8Array(await readFile(candidate));
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`تعذّر تحميل خط Cairo: ${filename}`);
}

export function officialDocumentFilename(kind: OfficialDocumentKind, number: string): string {
  const prefix = kind === "INVOICE" ? "invoice" : "quotation";
  return `${prefix}-${safeFileNumber(number)}.pdf`;
}

type Rgb = ReturnType<typeof rgb>;
interface TextOpts { color?: Rgb; bold?: boolean }

const RTL_SCRIPT_RE = /[\u0621-\u064A\u066E-\u06D3\u06D5\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const RTL_BRACKET_MIRROR: Record<string, string> = {
  "(": ")",
  ")": "(",
  "[": "]",
  "]": "[",
  "{": "}",
  "}": "{",
};

function formatRtlBidiSegment(segment: string): string {
  if (!segment) return segment;
  if (!RTL_SCRIPT_RE.test(segment)) {
    return Array.from(segment)
      .reverse()
      .map((ch) => RTL_BRACKET_MIRROR[ch] ?? ch)
      .join("");
  }
  return segment.replace(/[()[\]{}]/g, (ch) => RTL_BRACKET_MIRROR[ch] ?? ch);
}

const LTR_ATOM_SRC = String.raw`(?:(?<![0-9A-Za-z\u0600-\u06FF])[+-](?=[0-9]))?[0-9A-Za-z]+(?:[+\-.,/:_@]+[0-9A-Za-z]+)*%?`;
const LTR_PAREN_ATOM_SRC = String.raw`\(${LTR_ATOM_SRC}(?: +${LTR_ATOM_SRC})*\)|\[${LTR_ATOM_SRC}(?: +${LTR_ATOM_SRC})*\]`;
const LTR_NOT_GLUED_SRC = String.raw`(?![\u0600-\u06FF]|[0-9A-Za-z%]|[+\-.,/:_@]+[0-9A-Za-z])`;
const LTR_STANDALONE_SRC = String.raw`(?:${LTR_PAREN_ATOM_SRC}|${LTR_ATOM_SRC})${LTR_NOT_GLUED_SRC}`;
const LTR_LATIN_STANDALONE_SRC = String.raw`(?=[^ ()[\]]*[A-Za-z])${LTR_STANDALONE_SRC}`;
const LTR_INTL_PHONE_SRC = String.raw`(?<![0-9A-Za-z\u0600-\u06FF])\+[0-9][0-9\-]*${LTR_NOT_GLUED_SRC}(?: +[0-9][0-9\-]*${LTR_NOT_GLUED_SRC})+`;
const LTR_RUN = new RegExp(
  [
    String.raw`${LTR_LATIN_STANDALONE_SRC}(?:(?: +|: +)${LTR_STANDALONE_SRC})*`,
    String.raw`${LTR_STANDALONE_SRC}(?: +${LTR_LATIN_STANDALONE_SRC})(?:(?: +|: +)${LTR_STANDALONE_SRC})*`,
    LTR_INTL_PHONE_SRC,
    LTR_STANDALONE_SRC,
    LTR_ATOM_SRC,
  ].join("|"),
  "g",
);

/**
 * تجزئة نص عربي RTL إلى مقاطع بترتيب الرسم من اليمين إلى اليسار،
 * مع صون تسلسل الكلمات/الموديلات اللاتينية والإشارات (+/-) وعكس الأقواس في المقاطع العربية.
 */
export function layoutRtlBidiSegments(text: string): Array<{ text: string; isLtr: boolean }> {
  const out: Array<{ text: string; isLtr: boolean }> = [];
  let last = 0;
  for (const m of Array.from(text.matchAll(LTR_RUN))) {
    const idx = m.index ?? 0;
    if (idx > last) {
      out.push({ text: formatRtlBidiSegment(text.slice(last, idx)), isLtr: false });
    }
    out.push({ text: m[0], isLtr: true });
    last = idx + m[0].length;
  }
  if (last < text.length) {
    out.push({ text: formatRtlBidiSegment(text.slice(last)), isLtr: false });
  }
  return out;
}

export async function generateOfficialDocumentPdf(data: OfficialDocumentPdfData): Promise<Uint8Array> {
  const co = resolveCompanyIdentity(data.companyProfile ?? data.companyIdentity);
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);

  const cairoBytes = await readCairoFont();
  const cairo = await pdf.embedFont(cairoBytes, { subset: true });
  const helv = await pdf.embedFont(StandardFonts.Helvetica);
  const helvBold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const docLabel = data.kind === "INVOICE" ? "فاتورة مبيعات" : "عرض سعر";
  const claim = computeInvoiceClaim(data);
  const extra = resolvePdfExtraChargesTotals(data, claim.isDead);
  const logoImage = await embedCompanyLogo(pdf, co.logoUrl);

  // QR حقيقي قابل للمسح — بيانات المستند نصاً (يطابق حمولة QR فاتورة المتصفح A4).
  let qrImage: PDFImage | null = null;
  try {
    const qrPayload = [
      co.sub,
      `${docLabel}: ${data.number}`,
      `التاريخ: ${dateText(data.date)}`,
      `الإجمالي: ${money(extra.combinedTotal)} د.ع`,
    ].join("\n");
    const qrPng = await QRCode.toBuffer(qrPayload, {
      type: "png",
      width: 256,
      margin: 1,
      errorCorrectionLevel: "M",
    });
    qrImage = await pdf.embedPng(qrPng);
  } catch {
    qrImage = null; // تدهور سلس: مستند بلا QR خير من فشل التوليد كله — ولا QR زائف أبداً.
  }

  let page = pdf.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - MARGIN;

  // ── مساعدات رسم ──────────────────────────────────────────────────────────
  /**
   * نص عربي RTL يُرسم منتهياً عند xRight، مع تفكيك مقاطع الأرقام/اللاتيني ورسمها LTR
   * في موضعها البصري الصحيح وعكس الأقواس ضمن المقاطع العربية.
   * bold = رسم مزدوج بإزاحة 0.32pt (الخط المتغيّر بلا وزن ثانٍ).
   */
  const drawAr = (pg: PDFPage, text: string, xRight: number, yy: number, size: number, opts: TextOpts = {}) => {
    const color = opts.color ?? BLACK;
    const put = (t: string, x: number) => {
      pg.drawText(t, { x, y: yy, font: cairo, size, color });
      if (opts.bold) pg.drawText(t, { x: x + 0.32, y: yy, font: cairo, size, color });
    };
    let cursor = xRight;
    for (const part of layoutRtlBidiSegments(text)) {
      if (!part.text) continue;
      const w = cairo.widthOfTextAtSize(part.text, size);
      put(part.text, cursor - w);
      cursor -= w;
    }
  };
  const drawArCentered = (pg: PDFPage, text: string, cx: number, yy: number, size: number, opts: TextOpts = {}) => {
    const parts = layoutRtlBidiSegments(text);
    const width = parts.reduce((sum, p) => sum + (p.text ? cairo.widthOfTextAtSize(p.text, size) : 0), 0);
    drawAr(pg, text, cx + width / 2, yy, size, opts);
  };
  /** أرقام/لاتيني: Helvetica مع Bold حقيقي. يُرسم منتهياً عند xRight (محاذاة يمين للأعمدة المالية). */
  const drawNumRight = (pg: PDFPage, text: string, xRight: number, yy: number, size: number, opts: TextOpts = {}) => {
    const font = opts.bold ? helvBold : helv;
    const width = font.widthOfTextAtSize(text, size);
    pg.drawText(text, { x: xRight - width, y: yy, font, size, color: opts.color ?? BLACK });
  };
  const drawNumCentered = (pg: PDFPage, text: string, cx: number, yy: number, size: number, opts: TextOpts = {}) => {
    const font = opts.bold ? helvBold : helv;
    const width = font.widthOfTextAtSize(text, size);
    pg.drawText(text, { x: cx - width / 2, y: yy, font, size, color: opts.color ?? BLACK });
  };

  const fitAr = (text: string, size: number, maxWidth: number): string => {
    if (cairo.widthOfTextAtSize(text, size) <= maxWidth) return text;
    let out = text;
    while (out.length > 1 && cairo.widthOfTextAtSize(`${out}…`, size) > maxWidth) out = out.slice(0, -1);
    return `${out}…`;
  };

  /** لفّ نص عربي على أسطر بعرض أقصى (للشروط والملاحظات — القصّ الصامت كان يبتر النص). */
  const wrapAr = (text: string, size: number, maxWidth: number): string[] => {
    const words = text.split(/\s+/).filter(Boolean);
    const lines: string[] = [];
    let current = "";
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (cairo.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
    return lines;
  };

  // ── ترويسة كل صفحة ───────────────────────────────────────────────────────
  const drawFrame = (pg: PDFPage) => {
    pg.drawRectangle({ x: 20, y: 20, width: PAGE_W - 40, height: PAGE_H - 40, borderColor: BORDER, borderWidth: 0.8 });
  };

  const drawHeader = () => {
    drawFrame(page);
    const bandTop = PAGE_H - MARGIN;
    const bandH = 86;
    page.drawRectangle({ x: MARGIN, y: bandTop - bandH, width: CONTENT_W, height: bandH, color: GREEN_PALE });
    // يمين: الشعار الرسمي (غير مقصوص) + هوية الشركة + التواصل
    let textRightX = PAGE_W - MARGIN - 14;
    if (logoImage) {
      const maxBox = 58;
      const ratio = logoImage.width / Math.max(1, logoImage.height);
      const drawW = ratio >= 1 ? maxBox : maxBox * ratio;
      const drawH = ratio >= 1 ? maxBox / ratio : maxBox;
      const logoX = PAGE_W - MARGIN - 12 - drawW;
      const logoY = bandTop - bandH / 2 - drawH / 2;
      page.drawImage(logoImage, { x: logoX, y: logoY, width: drawW, height: drawH });
      textRightX = logoX - 10;
    }
    drawAr(page, co.sub, textRightX, bandTop - 30, 15, { color: GREEN_DARK, bold: true });
    drawAr(page, co.name, textRightX, bandTop - 48, 9.5, { color: BLACK });
    const phonesStr = co.phones && co.phones.length > 0
      ? (co.phones.length === 1 ? `هاتف: ${co.phones[0].n}` : `هاتف: ${co.phones[0].n} - ${co.phones[1].n}`)
      : "";
    const contactLine = [co.address, phonesStr].filter(Boolean).join("  ·  ");
    drawAr(page, contactLine, textRightX, bandTop - 68, 8, { color: INK });
    // يسار: عنوان المستند بشريط أخضر داكن
    const titleSize = 13.5;
    const titleW = cairo.widthOfTextAtSize(docLabel, titleSize) + 34;
    page.drawRectangle({ x: MARGIN + 12, y: bandTop - 62, width: titleW, height: 34, color: GREEN_DARK });
    drawArCentered(page, docLabel, MARGIN + 12 + titleW / 2, bandTop - 50, titleSize, { color: WHITE, bold: true });
    // خط فاصل أسفل الترويسة
    page.drawLine({ start: { x: MARGIN, y: bandTop - bandH - 8 }, end: { x: PAGE_W - MARGIN, y: bandTop - bandH - 8 }, color: INK, thickness: 1.1 });
    y = bandTop - bandH - 20;
  };

  const addPage = () => {
    page = pdf.addPage([PAGE_W, PAGE_H]);
    drawHeader();
  };

  drawHeader();

  // ── شريط «نسخة تاريخية» للفواتير الميّتة (أعلى المستند، أعلى بطاقة المعلومات) ──
  if (claim.showHistoricalBanner) {
    const bannerH = 30;
    page.drawRectangle({
      x: MARGIN,
      y: y - bannerH,
      width: CONTENT_W,
      height: bannerH,
      color: RED_BG,
      borderColor: RED,
      borderWidth: 0.9,
    });
    const primary = HISTORICAL_BANNER_TEXT;
    const secondary = claim.statusLabel ? `الحالة: ${claim.statusLabel}` : "";
    drawAr(page, primary, PAGE_W - MARGIN - 12, y - 20, 11.5, { color: RED, bold: true });
    if (secondary) drawAr(page, secondary, MARGIN + 12 + cairo.widthOfTextAtSize(secondary, 10), y - 19, 10, { color: RED, bold: true });
    y -= bannerH + 10;
  }

  // ── بطاقة معلومات المستند ────────────────────────────────────────────────
  const cardH = 78;
  page.drawRectangle({ x: MARGIN, y: y - cardH, width: CONTENT_W, height: cardH, color: LIGHT, borderColor: BORDER, borderWidth: 0.7 });
  page.drawRectangle({ x: PAGE_W - MARGIN - 3, y: y - cardH, width: 3, height: cardH, color: GREEN });

  const labelValue = (label: string, value: string, xRight: number, yy: number, latinValue = false) => {
    drawAr(page, label, xRight, yy + 16, 8.5, { color: GREEN, bold: true });
    if (latinValue) drawNumRight(page, value || "-", xRight, yy, 11, { bold: true });
    else drawAr(page, fitAr(value || "-", 11, 170), xRight, yy, 11, { bold: true });
  };

  labelValue("رقم المستند", data.number, PAGE_W - MARGIN - 16, y - 30, true);
  labelValue("التاريخ", dateText(data.date), PAGE_W - MARGIN - 205, y - 30, true);
  if (data.kind === "QUOTATION") {
    labelValue("صالح حتى", dateText(data.validUntil), PAGE_W - MARGIN - 330, y - 30, true);
  } else if (data.workOrderNumber) {
    labelValue("أمر الشغل", `#${data.workOrderNumber}`, PAGE_W - MARGIN - 330, y - 30, true);
  }
  labelValue("العميل", data.customerName || "عميل نقدي", PAGE_W - MARGIN - 16, y - 64);
  if (data.customerPhone) {
    labelValue("الهاتف", data.customerPhone, PAGE_W - MARGIN - 205, y - 64, true);
  }
  y -= cardH + 14;

  // ── جدول البنود ──────────────────────────────────────────────────────────
  // أعمدة من اليمين (RTL): م | المنتج | الوحدة | الكمية | السعر | الإجمالي
  const col = {
    idx:     { x: PAGE_W - MARGIN - 26, w: 26 },
    product: { x: PAGE_W - MARGIN - 26 - 215, w: 215 },
    unit:    { x: PAGE_W - MARGIN - 26 - 215 - 56, w: 56 },
    qty:     { x: PAGE_W - MARGIN - 26 - 215 - 56 - 62, w: 62 },
    price:   { x: MARGIN + 86, w: PAGE_W - MARGIN - 26 - 215 - 56 - 62 - (MARGIN + 86) },
    total:   { x: MARGIN, w: 86 },
  };
  const ROW_H = 26;
  const HEAD_H = 26;

  const colSeparators = (topY: number, h: number) => {
    for (const c of [col.product, col.unit, col.qty, col.price, col.total]) {
      const edge = c.x + c.w;
      page.drawLine({ start: { x: edge, y: topY }, end: { x: edge, y: topY - h }, color: BORDER, thickness: 0.4 });
    }
  };

  const drawTableHeader = () => {
    page.drawRectangle({ x: MARGIN, y: y - HEAD_H, width: CONTENT_W, height: HEAD_H, color: GREEN_DARK });
    const ty = y - 17.5;
    drawArCentered(page, "م", col.idx.x + col.idx.w / 2, ty, 9.5, { color: WHITE, bold: true });
    drawArCentered(page, "المنتج", col.product.x + col.product.w / 2, ty, 9.5, { color: WHITE, bold: true });
    drawArCentered(page, "الوحدة", col.unit.x + col.unit.w / 2, ty, 9.5, { color: WHITE, bold: true });
    drawArCentered(page, "الكمية", col.qty.x + col.qty.w / 2, ty, 9.5, { color: WHITE, bold: true });
    drawArCentered(page, "السعر", col.price.x + col.price.w / 2, ty, 9.5, { color: WHITE, bold: true });
    drawArCentered(page, "الإجمالي", col.total.x + col.total.w / 2, ty, 9.5, { color: WHITE, bold: true });
    y -= HEAD_H;
  };

  drawTableHeader();
  for (let index = 0; index < data.items.length; index += 1) {
    const item = data.items[index];
    const specLine = item.specText?.trim() || "";
    const effectiveRowH = specLine ? 38 : ROW_H;
    if (y - effectiveRowH < 170) {
      addPage();
      drawTableHeader();
    }
    const rowY = y - effectiveRowH;
    page.drawRectangle({
      x: MARGIN,
      y: rowY,
      width: CONTENT_W,
      height: effectiveRowH,
      color: index % 2 ? ZEBRA : WHITE,
      borderColor: BORDER,
      borderWidth: 0.4,
    });
    colSeparators(y, effectiveRowH);
    const baseline = specLine ? rowY + 21 : rowY + 9;
    const product = [item.productName, item.variantName].filter(Boolean).join(" — ");
    drawArCentered(page, String(index + 1), col.idx.x + col.idx.w / 2, baseline, 9);
    drawAr(page, fitAr(product, 9.5, col.product.w - 14), col.product.x + col.product.w - 7, baseline, 9.5);
    if (specLine) {
      drawAr(page, fitAr(specLine, 8, col.product.w - 14), col.product.x + col.product.w - 7, rowY + 8, 8, { color: INK });
    }
    drawArCentered(page, item.unitName || "-", col.unit.x + col.unit.w / 2, baseline, 9);
    drawNumCentered(page, qtyText(item.quantity), col.qty.x + col.qty.w / 2, baseline, 9.5, { bold: true });
    drawNumRight(page, money(item.unitPrice), col.price.x + col.price.w - 8, baseline, 9.5);
    drawNumRight(page, money(item.total), col.total.x + col.total.w - 8, baseline, 9.5, { bold: true });
    y = rowY;
  }
  // حد سفلي أوضح لإغلاق الجدول + شريط ملخص الأصناف
  page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, color: BORDER_DARK, thickness: 0.8 });
  if (data.items.length > 0) {
    const stripH = 18;
    if (y - stripH < 120) addPage();
    page.drawRectangle({ x: MARGIN, y: y - stripH, width: CONTENT_W, height: stripH, color: LIGHT, borderColor: BORDER, borderWidth: 0.5 });
    drawAr(page, pdfItemSummary(data.items), PAGE_W - MARGIN - 8, y - 12.5, 8.5, { color: INK, bold: true });
    y -= stripH;
  }

  // ── منطقة الإجماليات (صندوق يسار) + QR (يمين) ────────────────────────────
  y -= 14;
  const totals: Array<{ label: string; value: string; color?: Rgb; sign?: string }> = [
    { label: "المجموع الفرعي", value: money(data.subtotal) },
  ];
  if (new Decimal(data.discountAmount ?? 0).gt(0)) totals.push({ label: "الخصم", value: money(data.discountAmount), sign: "-" });
  if (new Decimal(data.taxAmount ?? 0).gt(0)) totals.push({ label: "الضريبة", value: money(data.taxAmount), sign: "+" });
  if (new Decimal(data.deliveryFee ?? 0).gt(0)) totals.push({ label: "أجرة التوصيل", value: money(data.deliveryFee), sign: "+" });
  const cashRoundD = new Decimal(data.cashRoundingAdjustment ?? 0);
  if (!cashRoundD.isZero()) {
    totals.push({
      label: "تقريب نقدي",
      value: money(cashRoundD.abs().toFixed(2)),
      sign: cashRoundD.gt(0) ? "+" : "-",
    });
  }
  if (data.kind === "INVOICE" && extra.hasExtraCharges) {
    const positiveLines = (data.extraCharges?.lines ?? []).filter((l) =>
      new Decimal(l.amount ?? 0).gt(0),
    );
    if (positiveLines.length > 0) {
      for (const line of positiveLines) {
        totals.push({
          label: `أجور إضافية — ${line.description}`,
          value: money(line.amount),
          sign: "+",
        });
      }
    } else {
      totals.push({
        label: "أجور إضافية",
        value: money(extra.extraTotal),
        sign: "+",
      });
    }
  }

  const grandBarLabel = data.kind === "INVOICE" ? claim.grandBarLabel : "الإجمالي";

  const LINE_H = 22;
  const GRAND_H = 36;
  const totalsBoxW = 250;
  const totalsBoxX = MARGIN;
  const showExtraRefundedRow =
    data.kind === "INVOICE" && new Decimal(extra.extraRefunded).gt(0);
  const paymentLegRows = claim.paymentLegRows ?? [];
  const showPaymentMethodRow = Boolean(claim.paymentMethodDisplay);
  const showFreeShippingRow = Boolean(claim.freeShippingDisclosure);
  const showHeldFeeRows = Boolean(claim.heldDeliveryFeeAmount);
  const extraLines =
    (claim.showPaidRow ? 1 : 0)
    + (showPaymentMethodRow ? 1 : 0)
    + paymentLegRows.length
    + (showFreeShippingRow ? 1 : 0)
    + (showHeldFeeRows ? 2 : 0)
    + (claim.showReturnedRow ? 1 : 0)
    + (showExtraRefundedRow ? 1 : 0)
    + (claim.showDeadZeroClaimRow ? 1 : 0);
  const outstandingBarH = claim.showRedOutstandingRow ? LINE_H + 4 : 0;
  const summaryBlockH = GRAND_H + extraLines * LINE_H + outstandingBarH;
  const qrSize = 74;
  const minInitialRegionH = Math.max(
    totals.length > 0 ? LINE_H : summaryBlockH,
    qrImage ? qrSize + 18 : 0,
  );
  if (y - minInitialRegionH < 100) addPage();

  // QR على يمين بداية منطقة الإجماليات (يبقى على الصفحة التي بدأت فيها الإجماليات حتى لو امتدّت السطور لصفحة تالية)
  const qrFloorPage = page;
  const qrFloorY = qrImage ? y - (qrSize + 18) : y;
  if (qrImage) {
    const qrX = PAGE_W - MARGIN - qrSize - 6;
    page.drawImage(qrImage, { x: qrX, y: y - qrSize, width: qrSize, height: qrSize });
    drawArCentered(page, "امسح للتحقق من بيانات المستند", qrX + qrSize / 2, y - qrSize - 13, 8, { color: INK });
  }

  let ty = y;
  for (const line of totals) {
    if (ty - LINE_H < 96) {
      addPage();
      ty = y;
    }
    drawAr(page, fitAr(line.label, 10, 136), totalsBoxX + totalsBoxW - 6, ty - 15, 10);
    const valueText = line.sign ? `${line.sign} ${line.value}` : line.value;
    drawNumRight(page, valueText, totalsBoxX + 104, ty - 15, 10.5, { bold: true, color: line.color });
    page.drawLine({ start: { x: totalsBoxX, y: ty - LINE_H }, end: { x: totalsBoxX + totalsBoxW, y: ty - LINE_H }, color: BORDER, thickness: 0.4 });
    ty -= LINE_H;
  }
  if (ty - summaryBlockH < 96) {
    addPage();
    ty = y;
  }
  // شريط الإجمالي الأخضر الداكن — «الإجمالي المستحق» للحيّة، «الإجمالي الأصلي» للميّتة.
  page.drawRectangle({ x: totalsBoxX, y: ty - GRAND_H, width: totalsBoxW, height: GRAND_H, color: GREEN_DARK });
  drawAr(page, grandBarLabel, totalsBoxX + totalsBoxW - 10, ty - 23, 10.5, { color: GREEN_ACCENT, bold: true });
  const grandNumStr = money(extra.combinedTotal);
  const grandNumSize = grandNumStr.length > 13 ? 12.5 : 15.5;
  const grandNumRight = totalsBoxX + 144;
  const grandNumWidth = helvBold.widthOfTextAtSize(grandNumStr, grandNumSize);
  drawNumRight(page, grandNumStr, grandNumRight, ty - 23.5, grandNumSize, { bold: true, color: WHITE });
  drawAr(page, "د.ع", Math.max(totalsBoxX + 22, grandNumRight - grandNumWidth - 6), ty - 23, 8.5, { color: GREEN_ACCENT });
  ty -= GRAND_H;
  if (claim.showPaidRow) {
    drawAr(page, "المدفوع", totalsBoxX + totalsBoxW - 6, ty - 16, 9.5);
    drawNumRight(page, money(claim.paidAmount), totalsBoxX + 104, ty - 16, 10, { bold: true });
    ty -= LINE_H;
  }
  if (showPaymentMethodRow && claim.paymentMethodDisplay) {
    drawAr(page, "طريقة الدفع", totalsBoxX + totalsBoxW - 6, ty - 16, 9.5);
    drawAr(page, fitAr(claim.paymentMethodDisplay, 9, 104), totalsBoxX + 104, ty - 16, 9, { bold: true });
    ty -= LINE_H;
  }
  for (const legRow of paymentLegRows) {
    drawAr(page, fitAr(legRow.label, 9, 136), totalsBoxX + totalsBoxW - 6, ty - 16, 9);
    drawNumRight(page, money(legRow.value), totalsBoxX + 104, ty - 16, 9.5, { bold: true });
    ty -= LINE_H;
  }
  if (showFreeShippingRow && claim.freeShippingDisclosure) {
    drawAr(page, "التوصيل (عرض مجاني)", totalsBoxX + totalsBoxW - 6, ty - 16, 9, { color: GREEN });
    drawAr(page, fitAr(claim.freeShippingDisclosure, 8.5, 104), totalsBoxX + 104, ty - 16, 8.5, { color: GREEN, bold: true });
    ty -= LINE_H;
  }
  if (showHeldFeeRows && claim.heldDeliveryFeeAmount && claim.totalCollectedWithDelivery) {
    drawAr(page, fitAr("أمانة أجرة توصيل للمندوب", 9, 136), totalsBoxX + totalsBoxW - 6, ty - 16, 9);
    drawNumRight(page, `+ ${money(claim.heldDeliveryFeeAmount)}`, totalsBoxX + 104, ty - 16, 9.5, { bold: true });
    ty -= LINE_H;
    drawAr(page, fitAr("إجمالي المقبوض شاملاً التوصيل", 9, 138), totalsBoxX + totalsBoxW - 6, ty - 16, 9, { color: GREEN, bold: true });
    drawNumRight(page, money(claim.totalCollectedWithDelivery), totalsBoxX + 104, ty - 16, 10, { color: GREEN, bold: true });
    ty -= LINE_H;
  }
  if (claim.showReturnedRow) {
    drawAr(page, "المرتجَع", totalsBoxX + totalsBoxW - 6, ty - 16, 9.5);
    drawNumRight(page, `- ${money(claim.returnedTotal)}`, totalsBoxX + 104, ty - 16, 10, { bold: true });
    ty -= LINE_H;
  }
  if (showExtraRefundedRow) {
    drawAr(page, "مسترد الأجور", totalsBoxX + totalsBoxW - 6, ty - 16, 9.5);
    drawNumRight(page, `- ${money(extra.extraRefunded)}`, totalsBoxX + 104, ty - 16, 10, { bold: true });
    ty -= LINE_H;
  }
  if (claim.showRedOutstandingRow) {
    // شارة «المتبقي» الأحمر — للحيّة فقط + مطالبة > 0. لا تشتعل على الميّتة أبداً.
    page.drawRectangle({ x: totalsBoxX, y: ty - LINE_H, width: totalsBoxW, height: LINE_H, color: RED_BG, borderColor: RED, borderWidth: 0.5 });
    drawAr(page, "المتبقي", totalsBoxX + totalsBoxW - 8, ty - 15, 9.5, { color: RED, bold: true });
    drawNumRight(page, money(claim.currentClaim), totalsBoxX + 104, ty - 15, 10.5, { bold: true, color: RED });
    ty -= LINE_H + 4;
  } else if (claim.showDeadZeroClaimRow) {
    // «المطالبة الحاليّة: 0» محايدةً — لا شارة حمراء على مستندٍ لا يطالب بشيء.
    drawAr(page, "المطالبة الحاليّة", totalsBoxX + totalsBoxW - 6, ty - 16, 9.5, { bold: true });
    drawNumRight(page, "0", totalsBoxX + 104, ty - 16, 10.5, { bold: true });
    ty -= LINE_H;
  }

  y = (page === qrFloorPage ? Math.min(ty, qrFloorY) : ty) - 14;

  // ── الشروط والملاحظات (ملفوفة لا مبتورة) ─────────────────────────────────
  if (data.notes) {
    const noteLines = wrapAr(data.notes, 9, CONTENT_W - 28).slice(0, 6);
    const notesH = 26 + noteLines.length * 14;
    if (y - notesH < 100) addPage();
    page.drawRectangle({ x: MARGIN, y: y - notesH, width: CONTENT_W, height: notesH, color: LIGHT, borderColor: BORDER, borderWidth: 0.7 });
    page.drawRectangle({ x: PAGE_W - MARGIN - 3, y: y - notesH, width: 3, height: notesH, color: GREEN });
    drawAr(page, "الشروط والملاحظات", PAGE_W - MARGIN - 14, y - 17, 9, { color: GREEN, bold: true });
    noteLines.forEach((line, i) => {
      drawAr(page, line, PAGE_W - MARGIN - 14, y - 33 - i * 14, 9, { color: BLACK });
    });
    y -= notesH + 12;
  }

  // ── التفقيط ──────────────────────────────────────────────────────────────
  const tafqitAmount =
    data.kind === "INVOICE"
      ? (claim.showHistoricalBanner ? "0" : extra.combinedCurrentTotal)
      : extra.combinedTotal;
  if (!claim.showHistoricalBanner && new Decimal(tafqitAmount).gt(0)) {
    const tafqitH = 24;
    if (y - tafqitH < 90) addPage();
    page.drawRectangle({
      x: MARGIN, y: y - tafqitH, width: CONTENT_W, height: tafqitH,
      color: rgb(252 / 255, 252 / 255, 250 / 255),
      borderColor: rgb(201 / 255, 202 / 255, 194 / 255), borderWidth: 0.7, borderDashArray: [3, 2],
    });
    drawAr(page, `المبلغ كتابةً: ${formatArabicMoneyWords(tafqitAmount)}`, PAGE_W - MARGIN - 12, y - 16, 9.5, { bold: true });
    y -= tafqitH;
  }

  // ── تذييل كل صفحة: تواصل + شكر + ترقيم ───────────────────────────────────
  const totalPages = pdf.getPageCount();
  pdf.getPages().forEach((pdfPage, index) => {
    pdfPage.drawLine({ start: { x: MARGIN, y: 54 }, end: { x: PAGE_W - MARGIN, y: 54 }, color: BORDER, thickness: 0.6 });
    drawAr(pdfPage, co.footer, PAGE_W - MARGIN, 40, 8.5, { color: GREEN_DARK, bold: true });
    drawAr(pdfPage, co.footerLine, PAGE_W - MARGIN, 27, 7.5, { color: INK });
    pdfPage.drawText(`${index + 1} / ${totalPages}`, { x: MARGIN, y: 40, font: helv, size: 8, color: BLACK });
    const refText = `المرجع: ${data.number}`;
    const refWidth = layoutRtlBidiSegments(refText).reduce(
      (sum, p) => sum + (p.text ? cairo.widthOfTextAtSize(p.text, 7.5) : 0),
      0,
    );
    drawAr(pdfPage, refText, MARGIN + refWidth, 27, 7.5, { color: INK });
  });

  pdf.setTitle(`${docLabel} ${data.number}`);
  pdf.setLanguage("ar");
  pdf.setCreator(co.sub);
  pdf.setProducer(co.sub);
  return pdf.save({ useObjectStreams: false });
}

export const renderOfficialDocumentPdf = generateOfficialDocumentPdf;
