// vouchers-pro (٣٠/٦/٢٦): مَطبعة سندات القَبض/الصَرف — قالب مُخصّص يَعرض كل الحقول الجَديدة.
//
// مَساران:
//   • حَراري ٨٠مم (printVoucherReceipt) — يَستعمل printDoc العام بحُمولة meta/totals مُهيكَلة
//     ليَمُرّ بنفس سَلسلة الأولوية (جسر خادم → WebUSB → نافذة المتصفّح) ⇒ مَطبوع فوري للعميل.
//   • A4 (printVoucherA4) — صَفحة كاملة بهوية الشركة + توقيعَين (صاحب الصرف + المُستلم) +
//     شارة اعتماد + بَصمة مُختصَرة + QR للتَحقّق ⇒ مَلفّ تَدقيقي رَسمي.
import {
  formatCashContainerLabelAr,
  formatPaymentMethodLabelAr,
  summarizeTenderLegs,
  type TenderBreakdownLeg,
} from "@shared/tenderBreakdown";
import { formatArabicMoneyWords } from "@shared/tafqit";
import { balanceDirectionLabel } from "@shared/balanceTrail";
import { sanitizePrintAttachmentImageSrc } from "@shared/printDesignConfig";
import { printDoc, type PrintDoc, type PrintResult } from "./print";
import { BRAND, CO, fmt, type PrintWindowOptions } from "./brand";
import { printVoucherV2, type VoucherV2Data } from "./printTemplatesV2";
import { qrCodeSvgSync } from "./qr";
import type { DocHeaderBarcode } from "./docHtml";
import { fmtBaghdadDateTime } from "@/lib/date";
import { D } from "@/lib/money";

export interface VoucherPrintData {
  voucherNumber: string;
  direction: "IN" | "OUT";
  partyType?: "SUPPLIER" | "CUSTOMER" | "DELIVERY_PARTY" | "OTHER" | null;
  voucherDate: string; // YYYY-MM-DD
  createdAt: string;   // ISO أو نص قَريب
  branchName?: string | null;
  amount: string;      // مُنسَّق سَلفاً (مَثلاً "50,000") أو رقم عشري
  paymentMethod: string;
  paymentMethodLabel: string; // عربي
  payments?: readonly TenderBreakdownLeg[] | null;
  shiftId?: number | string | null;
  referenceNumber?: string | null;
  checkNumber?: string | null;
  cardLastFour?: string | null;
  partyTypeLabel: string;
  partyName: string;
  partyBalance?: string | null; // مُنسَّق مع علامة "لنا/علينا"
  partyBalanceBefore?: string | number | null;
  partyBalanceAfter?: string | number | null;
  categoryName?: string | null;
  description: string;
  counterpartyName?: string | null;
  approvalStatus: "APPROVED" | "PENDING_APPROVAL" | "REJECTED";
  status?: string | null;
  approvedByName?: string | null;
  approvedAt?: string | null;
  createdByName?: string | null;
  printedByName?: string | null;
  printRequestedAt?: string | null;
  cashBucket?: "DRAWER" | "TREASURY" | null;
  cashSourceLabel?: string | null;
  signatureHash?: string | null;
  attachmentUrl?: string | null;
  /** attachment-upload (٥/٧): رقم الفاتورة المرتبطة بسند العميل (اختياري). */
  relatedInvoiceNumber?: string | null;
  /** باركود رقم السند للطباعة الرسمية (اختياري). إما كائن DocHeaderBarcode أو نص القيمة أو true/false */
  barcode?: DocHeaderBarcode | string | boolean | null;
  /** موضع الباركود: بجانب الرقم أو تحته (الافتراضي "beside") */
  barcodePlacement?: 'beside' | 'below';
}

const STATUS_LABEL: Record<VoucherPrintData["approvalStatus"], string> = {
  APPROVED: "معتمد",
  PENDING_APPROVAL: "بانتظار الاعتماد",
  REJECTED: "مرفوض",
};

function shortHash(h?: string | null): string {
  return h ? String(h).slice(0, 12).toUpperCase() : "—";
}

function bucketLabel(b?: "DRAWER" | "TREASURY" | null): string | null {
  if (b === "DRAWER") return "درج الكاشير";
  if (b === "TREASURY") return "الخزينة الإدارية";
  return null;
}

function printRequestedAtLabel(value?: string | null): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : fmtBaghdadDateTime(parsed);
}

function inferPartyTypeFromPrintData(d: VoucherPrintData): VoucherPrintData["partyType"] {
  if (d.partyType) return d.partyType;
  const lbl = d.partyTypeLabel ?? "";
  if (lbl.includes("مورد") || lbl.includes("مورّد")) return "SUPPLIER";
  if (lbl.includes("عميل") || lbl.includes("زبون")) return "CUSTOMER";
  if (lbl.includes("توصيل")) return "DELIVERY_PARTY";
  return undefined;
}

function parsePartyBalanceDecimal(d: VoucherPrintData): string | null {
  if (d.partyBalanceBefore != null && d.partyBalanceBefore !== "") {
    return D(d.partyBalanceBefore).toFixed(2);
  }
  if (!d.partyBalance) return null;
  const m = /-?[\d,]+(?:\.\d+)?/.exec(d.partyBalance);
  if (!m) return null;
  const mag = D(m[0].replace(/,/g, ""));
  const pt = inferPartyTypeFromPrintData(d);
  if (d.partyBalance.includes("علينا") && pt === "CUSTOMER") {
    return mag.abs().neg().toFixed(2);
  }
  if (d.partyBalance.includes("لنا") && pt === "SUPPLIER") {
    return mag.abs().neg().toFixed(2);
  }
  return mag.toFixed(2);
}

function buildVoucherSplitLegRows(
  d: VoucherPrintData,
): Array<{ label: string; value: string }> {
  const activeLegs = (d.payments ?? []).filter((leg) => D(leg.amount ?? 0).gt(0));
  if (activeLegs.length <= 1) return [];
  return activeLegs.map((leg) => {
    const mUpper = (leg.method ?? "").trim().toUpperCase();
    const formattedAmt = `${fmt(D(leg.amount).toFixed(2))} د.ع`;
    if (mUpper === "CASH") {
      const dest = formatCashContainerLabelAr({
        cashBucket: leg.cashBucket ?? d.cashBucket,
        shiftId: leg.shiftId ?? d.shiftId,
        shiftUserName: leg.shiftUserName,
      });
      return {
        label: `شطر نقدي${dest ? ` (${dest})` : ""}`,
        value: formattedAmt,
      };
    }
    if (mUpper === "CARD") {
      const ref = leg.reference?.trim();
      return {
        label: `شطر بطاقة${ref ? ` (مرجع #${ref})` : ""}`,
        value: formattedAmt,
      };
    }
    const ref = leg.reference?.trim();
    return {
      label: `شطر ${formatPaymentMethodLabelAr(leg.method)}${ref ? ` (#${ref})` : ""}`,
      value: formattedAmt,
    };
  });
}

function formatThermalPartyBalance(
  value: string | number,
  partyType: VoucherPrintData["partyType"],
): string {
  const dec = D(value);
  const absFormatted = `${fmt(dec.abs().toFixed(2))} د.ع`;
  if (dec.abs().lt("0.01")) return `${absFormatted} (خالص)`;
  const kind = partyType === "SUPPLIER" ? "SUPPLIER" : "CUSTOMER";
  return `${absFormatted} (${balanceDirectionLabel(kind, dec)})`;
}

export function buildVoucherReceiptDoc(d: VoucherPrintData): PrintDoc {
  const title = d.direction === "IN" ? "سند قبض" : "سند صرف";
  const isReversed = d.status === "REVERSED";
  const isIncomplete = Boolean(d.status && d.status !== "COMPLETED" && !isReversed);
  const statusLabel = isReversed
    ? "ملغى / معكوس"
    : isIncomplete
      ? "غير مكتمل"
      : STATUS_LABEL[d.approvalStatus];
  const subtitle = isReversed
    ? "ملغى / معكوس — نسخة للمراجعة فقط"
    : d.approvalStatus === "PENDING_APPROVAL"
      ? "بانتظار اعتماد مدير ثان"
      : d.approvalStatus === "REJECTED"
        ? "سند مرفوض"
        : undefined;
  const activeLegs = (d.payments ?? []).filter((leg) => D(leg.amount ?? 0).gt(0));
  const legSummary = activeLegs.length > 0 ? summarizeTenderLegs(activeLegs) : null;
  const splitRows = buildVoucherSplitLegRows(d);
  const resolvedMethodLabel =
    legSummary && legSummary.isSplit
      ? formatPaymentMethodLabelAr(legSummary.effectiveMethod)
      : d.paymentMethodLabel;
  const printRequestedAt = printRequestedAtLabel(d.printRequestedAt);
  const amountClean = D(String(d.amount).replace(/[^\d.-]/g, "") || "0").toFixed(2);

  const meta: string[] = [
    `رقم السند: ${d.voucherNumber}`,
    `التاريخ: ${d.voucherDate}`,
  ];
  if (d.branchName) meta.push(`الفرع: ${d.branchName}`);
  if (d.categoryName) meta.push(`الفئة: ${d.categoryName}`);
  meta.push(`الطرف: ${d.partyTypeLabel} — ${d.partyName}`);
  const partyKind = inferPartyTypeFromPrintData(d);
  if (d.partyBalanceBefore != null) {
    meta.push(`الرصيد قبل السند: ${formatThermalPartyBalance(d.partyBalanceBefore, partyKind)}`);
  }
  if (d.partyBalance && d.partyBalanceBefore == null && d.partyBalanceAfter == null) {
    meta.push(`رصيد الطرف: ${d.partyBalance}`);
  }
  if (d.partyBalanceAfter != null) {
    meta.push(`الرصيد بعد السند: ${formatThermalPartyBalance(d.partyBalanceAfter, partyKind)}`);
  }
  if (d.relatedInvoiceNumber) meta.push(`الفاتورة المرتبطة: ${d.relatedInvoiceNumber}`);
  if (d.counterpartyName && d.counterpartyName !== d.partyName) {
    meta.push(`اسم المستفيد: ${d.counterpartyName}`);
  }
  meta.push(`الوصف: ${d.description}`);
  if (d.cashSourceLabel || d.cashBucket) {
    meta.push(`نوع النقد: ${d.cashSourceLabel ?? bucketLabel(d.cashBucket)}`);
  }
  if (d.createdByName) meta.push(`المنشئ: ${d.createdByName}`);
  if (d.approvedByName) meta.push(`المعتمد: ${d.approvedByName}`);
  if (d.printedByName) meta.push(`طُبع بواسطة: ${d.printedByName}`);
  if (printRequestedAt) meta.push(`وقت الطباعة: ${printRequestedAt}`);
  meta.push(`الحالة: ${statusLabel}`);

  const totals: { label: string; value: string; emphasize?: boolean }[] = [
    { label: "المبلغ (د.ع)", value: d.amount, emphasize: true },
    { label: "تفقيط المبلغ", value: formatArabicMoneyWords(amountClean) },
    { label: "طريقة الدفع", value: resolvedMethodLabel },
  ];
  if (d.referenceNumber) totals.push({ label: "الرقم المرجعي", value: d.referenceNumber });
  if (d.checkNumber) totals.push({ label: "رقم الصك", value: d.checkNumber });
  if (d.cardLastFour) totals.push({ label: "بطاقة تنتهي بـ", value: d.cardLastFour });
  if (d.signatureHash) totals.push({ label: "بصمة التحقق", value: shortHash(d.signatureHash) });

  const explicitBarcode =
    d.barcode === false
      ? null
      : typeof d.barcode === "string"
        ? d.barcode.trim()
        : d.barcode && typeof d.barcode === "object"
          ? d.barcode.value.trim()
          : d.voucherNumber.trim();
  const barcodeSet =
    explicitBarcode && d.barcode !== false
      ? {
          qrPayload: d.signatureHash
            ? `VCH:${d.voucherNumber}|H:${shortHash(d.signatureHash)}`
            : `VCH:${d.voucherNumber}`,
          barcode128: /^[\x20-\x7E]+$/.test(explicitBarcode)
            ? explicitBarcode
            : `VCH-${d.voucherNumber.replace(/[^\x20-\x7E]/g, "") || "0"}`,
          displayLabel: `${title}: ${d.voucherNumber}`,
        }
      : undefined;

  return {
    kind: "opening",
    title,
    subtitle,
    meta,
    ...(splitRows.length > 1
      ? {
          columns: ["تفصيل وسيلة الدفع", "المبلغ"],
          rows: splitRows.map((row) => [row.label, row.value]),
        }
      : {}),
    totals,
    ...(barcodeSet ? { barcodeSet } : {}),
    footer: "توقيع المحاسب / المستلم: ____________________",
  };
}

/** طباعة السند الحرارية (٨٠مم) — تَمُرّ بـprintDoc لتَستفيد من السَلسلة الكاملة. */
export async function printVoucherReceipt(
  d: VoucherPrintData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildVoucherReceiptDoc(d), options);
}

export async function voucherPrintToV2Data(d: VoucherPrintData): Promise<VoucherV2Data> {
  const refNumber = d.referenceNumber
    || (d.checkNumber ? `صك #${d.checkNumber}` : null)
    || (d.cardLastFour ? `بطاقة تنتهي بـ ${d.cardLastFour}` : null);

  const isReversed = d.status === 'REVERSED';
  const isIncomplete = Boolean(d.status && d.status !== 'COMPLETED' && !isReversed);
  const statusLabel = isReversed ? 'ملغى / معكوس'
    : isIncomplete ? 'غير مكتمل'
    : d.approvalStatus === 'APPROVED' ? 'معتمد'
    : d.approvalStatus === 'PENDING_APPROVAL' ? 'بانتظار الاعتماد'
    : 'مرفوض';
  const statusColor = isReversed ? '#b91c1c'
    : isIncomplete ? BRAND.orange
    : d.approvalStatus === 'APPROVED' ? BRAND.green
    : d.approvalStatus === 'PENDING_APPROVAL' ? BRAND.orange
    : '#b91c1c';

  const balBefore = parsePartyBalanceDecimal(d);
  const printRequestedAt = printRequestedAtLabel(d.printRequestedAt);
  const amountClean = D(String(d.amount).replace(/[^\d.-]/g, '') || '0').toFixed(2);

  let qrSvg: string | null = null;
  try {
    const qrPayload = d.signatureHash
      ? `VCH:${d.voucherNumber}|H:${shortHash(d.signatureHash)}`
      : `VCH:${d.voucherNumber}`;
    qrSvg = qrCodeSvgSync(qrPayload, { size: 90, margin: 1 }) || null;
  } catch { /* تدهور سلس */ }

  const attachmentImageUrl = sanitizePrintAttachmentImageSrc(d.attachmentUrl ?? "") || null;

  const activeLegs = (d.payments ?? []).filter((leg) => D(leg.amount ?? 0).gt(0));
  const legSummary = activeLegs.length > 0 ? summarizeTenderLegs(activeLegs) : null;
  const splitRows = buildVoucherSplitLegRows(d);
  const resolvedMethodLabel =
    legSummary && legSummary.isSplit
      ? formatPaymentMethodLabelAr(legSummary.effectiveMethod)
      : d.paymentMethodLabel;

  return {
    direction: d.direction,
    partyType: inferPartyTypeFromPrintData(d),
    voucherNumber: d.voucherNumber,
    voucherDate: d.voucherDate,
    statusLabel,
    statusColor,
    partyName: d.partyName,
    partyTypeLabel: d.partyTypeLabel,
    partyBalanceBefore: balBefore,
    partyBalanceAfter: d.partyBalanceAfter ?? null,
    paymentMethodLabel: resolvedMethodLabel,
    ...(splitRows.length > 1 ? { paymentLegs: splitRows } : {}),
    referenceNumber: refNumber,
    cashSourceLabel: d.cashSourceLabel ?? bucketLabel(d.cashBucket),
    branchName: d.branchName ?? null,
    categoryName: d.categoryName ?? null,
    relatedInvoiceNumber: d.relatedInvoiceNumber ?? null,
    counterpartyName: d.counterpartyName ?? null,
    createdByName: d.createdByName ?? null,
    approvedByName: d.approvedByName ?? null,
    printedByName: d.printedByName ?? null,
    printRequestedAt,
    description: d.description,
    amount: amountClean,
    qrSvg,
    signatureShortHash: d.signatureHash ? shortHash(d.signatureHash) : null,
    attachmentImageUrl,
    barcode: d.barcode,
    barcodePlacement: d.barcodePlacement,
    settings: {
      taxId: CO.taxId,
      commercialRegistry: CO.commercialRegistry,
      chamberLicense: CO.chamberLicense,
    },
  };
}

/** بناء HTML سند بحجم A4 (هوية الشركة كاملة) — متزامن عبر qrCodeSvgSync أو يستهلك النافذة المحجوزة دون فتح نافذة مزدوجة. */
export async function printVoucherA4(
  d: VoucherPrintData,
  options?: PrintWindowOptions,
): Promise<boolean> {
  const v2 = await voucherPrintToV2Data(d);
  return options ? printVoucherV2(v2, options) : printVoucherV2(v2);
}
