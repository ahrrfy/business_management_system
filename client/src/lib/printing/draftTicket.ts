// ش٢ (§١٠) — تذكرة مسوّدة الطلب: قالبٌ **منفصل** عن قالب الإيصال عمداً.
// المسوّدة تحمل رقماً معلَناً للزبون (DRF-…) وإعادة استعمال قالب الإيصال كانت ستجعل أيّ
// طباعةٍ لها ورقةً لا يميّزها الزبون عن إيصال دفعٍ حقيقيّ. هنا: عبارة «طلبٌ غير محاسَب —
// ليس إيصال دفع» في الرأس والذيل، و**منعٌ بنيويّ** لسطرَي «مدفوع» و«الفكّة» (لا وجود لهما
// في الشكل أصلاً). printReceipt نفسه يرفض أرقام DRF- (الحارس المرافق).
import type { BarcodeSet } from "@shared/barcodeTypes";
import { fmtQty } from "@shared/quantityFormat";
import {
  formatCashContainerLabelAr,
  formatPaymentMethodLabelAr,
  summarizeTenderLegs,
  type TenderBreakdownLeg,
} from "@shared/tenderBreakdown";
import { D, round2 } from "@/lib/money";
import { fmt, type PrintWindowOptions } from "./brand";
import { printDoc, type PrintDoc } from "./print";
import { printedItemSummary } from "./printedItemSummary";
import { formatArabicMoneyWords } from "./tafqit";

function normalizeDraftBarcodeCode(draftNumber: string): string {
  const clean = draftNumber.trim();
  if (!clean) return "";
  return /^DRF-/i.test(clean) ? clean : `DRF-${clean}`;
}

function safeDraftCode128(
  draftNumber: string,
  displayLabel: string,
): BarcodeSet | undefined {
  const code = normalizeDraftBarcodeCode(draftNumber);
  if (!code || !/^[\x20-\x7E]+$/.test(code)) return undefined;
  return {
    barcode128: code,
    qrPayload: "",
    displayLabel,
  };
}

function fmtIqd(v: string | number | null | undefined): string {
  const cleaned =
    typeof v === "string" ? v.replace(/[^\d.-]/g, "") || "0" : (v ?? 0);
  return `${fmt(D(cleaned).toFixed(2))} د.ع`;
}

export interface DraftTicketData {
  draftNumber: string;
  date: string;
  contactName?: string | null;
  contactPhone?: string | null;
  branchName?: string | null;
  cashierName?: string | null;
  items: Array<{ name: string; quantity: string | number; total: string }>;
  total: string;
  notes?: string | null;
  orderDelivery?: {
    partyName?: string | null;
    fee?: string | number | null;
    feeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
    recipientName?: string | null;
    recipientPhone?: string | null;
    address?: string | null;
  } | null;
}

/** ش٤ — سند قبض عربونٍ على طلبٍ محفوظ: إثبات الزبون قبل وجود فاتورة. يحمل رقم الطلب
 *  (DRF-) صراحةً ويسمّي نفسه «سند قبض عربون» — ليس فاتورةً ولا إيصال بيع. */
export interface DepositReceiptData {
  draftNumber: string;
  date: string;
  contactName?: string | null;
  amount: string;
  methodLabel?: string;
  paymentMethod?: string | null;
  reference?: string | null;
  payments?: readonly TenderBreakdownLeg[];
  shiftId?: number | string | null;
  shiftUserName?: string | null;
  cashBucket?: string | null;
  branchName?: string | null;
  collectedTotal: string;
  orderTotal: string;
  cashierName?: string | null;
}

export function buildDepositReceiptDoc(d: DepositReceiptData): PrintDoc {
  const orderTotalClean =
    typeof d.orderTotal === "string"
      ? d.orderTotal.replace(/[^\d.-]/g, "") || "0"
      : d.orderTotal;
  const collectedClean =
    typeof d.collectedTotal === "string"
      ? d.collectedTotal.replace(/[^\d.-]/g, "") || "0"
      : d.collectedTotal;
  const amountClean =
    typeof d.amount === "string"
      ? d.amount.replace(/[^\d.-]/g, "") || "0"
      : d.amount;
  const remaining = round2(
    D(orderTotalClean).minus(D(collectedClean)).clamp(0, Infinity),
  );
  const amountD = round2(D(amountClean));
  const drfCode = normalizeDraftBarcodeCode(d.draftNumber);

  const activeLegs = (d.payments ?? []).filter((leg) => D(leg.amount ?? 0).gt(0));
  const legSummary = activeLegs.length > 0 ? summarizeTenderLegs(activeLegs) : null;
  const resolvedMethodLabel = legSummary
    ? formatPaymentMethodLabelAr(legSummary.effectiveMethod)
    : d.methodLabel?.trim() ||
      (d.paymentMethod ? formatPaymentMethodLabelAr(d.paymentMethod) : "نقدي");

  const hasCash = legSummary
    ? D(legSummary.cashTotal).gt(0)
    : resolvedMethodLabel.includes("نقد") ||
      (d.paymentMethod ?? "").trim().toUpperCase() === "CASH" ||
      d.cashBucket != null;
  const cashLeg = activeLegs.find(
    (leg) => (leg.method ?? "").trim().toUpperCase() === "CASH",
  );
  const cashDest = hasCash
    ? formatCashContainerLabelAr({
        cashBucket: cashLeg?.cashBucket ?? d.cashBucket ?? (d.shiftId != null ? "DRAWER" : null),
        shiftId: cashLeg?.shiftId ?? d.shiftId,
        shiftUserName: cashLeg?.shiftUserName ?? d.shiftUserName ?? d.cashierName,
      })
    : null;

  const rows: string[][] = [
    ["قيمة الطلب التقديرية", fmtIqd(orderTotalClean)],
    ["إجمالي المقبوض على الطلب", fmtIqd(collectedClean)],
    ["المتبقّي بعد العربون", fmtIqd(remaining.toFixed(2))],
  ];

  if (activeLegs.length > 1) {
    for (const leg of activeLegs) {
      const mUpper = (leg.method ?? "").trim().toUpperCase();
      if (mUpper === "CASH") {
        const legDest = formatCashContainerLabelAr({
          cashBucket: leg.cashBucket ?? d.cashBucket ?? "DRAWER",
          shiftId: leg.shiftId ?? d.shiftId,
          shiftUserName: leg.shiftUserName ?? d.shiftUserName ?? d.cashierName,
        });
        rows.push([
          `شطر نقدي${legDest ? ` (${legDest})` : ""}`,
          fmtIqd(leg.amount),
        ]);
      } else {
        const ref = leg.reference?.trim();
        rows.push([
          `شطر ${formatPaymentMethodLabelAr(leg.method)}${ref ? ` (#${ref})` : ""}`,
          fmtIqd(leg.amount),
        ]);
      }
    }
  }

  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: "سند قبض عربون",
    subtitle: `على الطلب المحفوظ ${drfCode || d.draftNumber} — يُخصَم من قيمته عند التثبيت`,
    meta: [
      `رقم المسوّدة: ${drfCode || d.draftNumber}`,
      `التاريخ: ${d.date}`,
      ...(d.branchName ? [`الفرع: ${d.branchName}`] : []),
      ...(d.shiftId != null ? [`الوردية: #${d.shiftId}`] : []),
      ...(d.contactName ? [`الزبون: ${d.contactName}`] : []),
      `طريقة الدفع: ${resolvedMethodLabel}`,
      ...(cashDest ? [`وجهة النقد: ${cashDest}`] : []),
      ...(d.reference?.trim()
        ? [`المرجع: ${d.reference.trim()}`]
        : legSummary && legSummary.cardReferences.length > 0 && activeLegs.length === 1
          ? [`مرجع البطاقة: #${legSummary.cardReferences.join("، ")}`]
          : []),
      ...(d.cashierName ? [`القابض: ${d.cashierName}`] : []),
    ],
    columns: ["البيان", "المبلغ"],
    rows,
    totals: [
      ...(amountD.gt(0)
        ? [{ label: "تفقيط العربون", value: formatArabicMoneyWords(amountD.toFixed(2)) }]
        : []),
      {
        label: "العربون المقبوض الآن",
        value: fmtIqd(amountD.toFixed(2)),
        emphasize: true,
      },
    ],
    footer: "يُستردّ العربون بطريقة قبضه حصراً وبهذا السند — احتفظ به حتى استلام الطلب.",
    barcodeSet: safeDraftCode128(
      d.draftNumber,
      `سند قبض عربون — ${drfCode || d.draftNumber}`,
    ),
  };
}

export async function printDepositReceipt(
  d: DepositReceiptData,
  options?: PrintWindowOptions,
) {
  return printDoc(buildDepositReceiptDoc(d), options);
}

export function buildDraftTicketDoc(d: DraftTicketData): PrintDoc {
  const drfCode = normalizeDraftBarcodeCode(d.draftNumber);
  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: "مسوّدة طلب — ليست فاتورة بيع نهائية",
    subtitle: "تحذير رقابي: طلب غير محاسَب — لا يُعدّ إيصال قبض ولا يُسلَّم به منتج",
    meta: [
      `رقم المسوّدة: ${drfCode || d.draftNumber}`,
      `التاريخ: ${d.date}`,
      ...(d.branchName ? [`الفرع: ${d.branchName}`] : []),
      ...(d.contactName ? [`الزبون: ${d.contactName}`] : []),
      ...(d.contactPhone ? [`الهاتف: ${d.contactPhone}`] : []),
      ...(d.cashierName ? [`الموظف: ${d.cashierName}`] : []),
      ...(d.orderDelivery
        ? [
            `التوصيل: ${d.orderDelivery.partyName || "يُحدد عند الإسناد"}`,
            ...(d.orderDelivery.recipientName ? [`المستلم: ${d.orderDelivery.recipientName}`] : []),
            ...(d.orderDelivery.recipientPhone ? [`هاتف المستلم: ${d.orderDelivery.recipientPhone}`] : []),
            ...(d.orderDelivery.address ? [`العنوان: ${d.orderDelivery.address}`] : []),
            ...(D(d.orderDelivery.fee ?? 0).gt(0)
              ? [
                  d.orderDelivery.feeCollection === "SHOP"
                    ? "أجرة التوصيل: مجاناً — على المكتبة"
                    : `أجرة التوصيل: ${fmtIqd(d.orderDelivery.fee)} (${
                        d.orderDelivery.feeCollection === "COUNTER"
                          ? "مقبوضة بالمكتبة"
                          : "يدفعها الزبون للمندوب"
                      })`,
                ]
              : []),
          ]
        : []),
    ],
    columns: ["الصنف", "الكمية", "الإجمالي"],
    rows: d.items.map((it) => [it.name, fmtQty(it.quantity), fmtIqd(it.total)]),
    totals: [
      ...(d.items.length > 0
        ? [{ label: "ملخّص الأصناف", value: printedItemSummary(d.items) }]
        : []),
      { label: "الإجمالي التقديري", value: fmtIqd(d.total) },
    ],
    footer: [
      d.notes?.trim() || null,
      "مسوّدة طلب — ليست فاتورة بيع نهائية. الأسعار تقديرية حتى التثبيت ولا تثبت هذه الورقة أي قبض مالي.",
    ]
      .filter(Boolean)
      .join("\n"),
    barcodeSet: safeDraftCode128(
      d.draftNumber,
      `مسوّدة طلب — ${drfCode || d.draftNumber}`,
    ),
  };
}

export async function printDraftTicket(
  d: DraftTicketData,
  options?: PrintWindowOptions,
) {
  return printDoc(buildDraftTicketDoc(d), options);
}
