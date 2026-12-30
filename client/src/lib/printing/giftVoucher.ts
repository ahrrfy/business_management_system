/* ============================================================================
 * سند هدية مجّانية — طباعة A4 بالتصميم المرجعي V2 (وحدة الهدايا، G-م٣).
 *
 * وارد (IN): استلام بضاعة مجّانية من مورّد. صادر (OUT): منح هدية للعميل.
 * **لا يعرض التكلفة إطلاقاً** — الهدية بلا قيمة بيع/شراء على الورقة (وسم «هدية مجانية»).
 * يُبنى من مساعدات docHtml المشتركة (نمط printCommissionV2) + QR للتحقّق.
 * ========================================================================== */
import {
  docTableV2,
  infoCards,
  pageBodyClose,
  pageBodyOpen,
  pageFooter,
  pageHeader,
  signaturesBlock,
  wrapA4Doc,
  type CompanySettings,
  type DocHeaderBarcode,
} from "./docHtml";
import { esc, openPrintWindow } from "./brand";
import { qrCodeSvgSync } from "./qr";
import { fmtQty } from "@shared/quantityFormat";
import { resolveDocBarcode } from "./printTemplatesV2";

export interface GiftVoucherLineForPrint {
  productName: string;
  sku?: string | null;
  unit: string;
  quantity: number; // بالوحدة المختارة
  providerReference?: string | null;
  studentName?: string | null;
  studentPhone?: string | null;
  subscriptionDurationDays?: number | null;
  expiresAt?: string | null;
}
export interface GiftVoucherPrintData {
  giftNumber: string;
  direction: "IN" | "OUT";
  createdAt: string; // YYYY-MM-DD or DD/MM/YYYY
  status?: string | null;
  statusLabel?: string | null;
  giftType?: string | null;
  reason?: string | null;
  partyName?: string | null; // المورّد المانح (وارد) أو العميل المستفيد (صادر)
  lines: GiftVoucherLineForPrint[];
  settings?: CompanySettings;
  barcode?: DocHeaderBarcode | string | boolean | null;
  barcodePlacement?: 'beside' | 'below';
}

const GIFT_STATUS_AR: Record<string, string> = {
  DRAFT: "مسودة",
  PENDING_APPROVAL: "بانتظار الاعتماد",
  APPROVED: "معتمد",
  DELIVERED: "مُنجَز",
  CANCELLED: "ملغى",
  REVERSED: "معكوس",
};

export function printGiftVoucherA4(d: GiftVoucherPrintData): boolean {
  const isIn = d.direction === "IN";
  const st = d.status ?? null;
  const isApprovedOrDelivered = st == null || st === "APPROVED" || st === "DELIVERED";
  const isVoided = st === "CANCELLED" || st === "REVERSED";
  const resolvedStatusLabel =
    d.statusLabel?.trim() || (st ? (GIFT_STATUS_AR[st] ?? st) : "هدية مجانية");

  // QR للتحقّق (تدهور سلِس عند فشل التوليد).
  let qrSvg = "";
  try {
    qrSvg = qrCodeSvgSync(`GIFT:${d.giftNumber}`, { size: 52, margin: 4 });
  } catch {
    /* بلا QR — يُستعمل placeholder داخل signaturesBlock */
  }

  const badge = isApprovedOrDelivered
    ? { label: st ? `هدية مجانية (${resolvedStatusLabel})` : "هدية مجانية", color: "#0D6B52" }
    : { label: resolvedStatusLabel, color: isVoided ? "#991B1B" : "#92400E" };

  const header = pageHeader(
    {
      title: isVoided ? `سند هدية مجّانية (${resolvedStatusLabel})` : "سند هدية مجّانية",
      subtitle: isIn ? "استلام بضاعة مجّانية من مورّد — بلا قيمة شرائية ولا دَين" : "منح هدية للعميل — بلا قيمة بيع ولا استحقاق",
      fields: [
        { label: "رقم السند", value: d.giftNumber },
        { label: "التاريخ", value: d.createdAt },
        { label: "الاتجاه", value: isIn ? "وارد" : "صادر" },
        ...(st ? [{ label: "الحالة", value: resolvedStatusLabel }] : []),
      ],
      badge,
      barcode: resolveDocBarcode("GIFT", d.giftNumber, d.barcode, d.barcodePlacement),
    },
    d.settings,
  );

  const statusBanner = !isApprovedOrDelivered
    ? `<div style="margin:8px 0;padding:8px 14px;border:2px solid ${isVoided ? "#991B1B" : "#92400E"};border-radius:4px;background:${isVoided ? "#FEF2F2" : "#FFFBEB"};color:${isVoided ? "#991B1B" : "#92400E"};font-size:11px;font-weight:900;text-align:center">
        حالة السند: ${esc(resolvedStatusLabel)} — لا يُعدّ سند تسليم أو استلام نافذاً
      </div>`
    : "";

  const cards = infoCards([
    {
      title: isIn ? "المورّد المانح" : "العميل المستفيد",
      variant: "green",
      bigLine: { primary: d.partyName || "—", secondary: d.giftType ? `النوع: ${d.giftType}` : undefined },
      fields: d.reason ? [{ label: "السبب", value: d.reason }] : [],
    },
  ]);

  const hasDigitalMeta = d.lines.some(
    (l) => l.providerReference || l.studentName || l.subscriptionDurationDays,
  );
  const table = docTableV2(
    hasDigitalMeta
      ? [
          { key: "name", label: "البطاقة / الاشتراك", width: 200 },
          { key: "ref", label: "رقم العملية / الاشتراك", width: 130 },
          { key: "subscriber", label: "المشترك والصلاحية", width: 160 },
          { key: "qty", label: "الكمية", width: 60, emphasize: true },
        ]
      : [
          { key: "name", label: "المنتج", width: 250 },
          { key: "sku", label: "رمز الصنف", width: 120 },
          { key: "unit", label: "الوحدة", width: 90 },
          { key: "qty", label: "الكمية", width: 90, emphasize: true },
        ],
    d.lines.map((l) => {
      const subParts = [
        l.studentName ? `${l.studentName}${l.studentPhone ? ` (${l.studentPhone})` : ""}` : null,
        l.subscriptionDurationDays ? `${l.subscriptionDurationDays} يوم${l.expiresAt ? ` — ينتهي ${l.expiresAt}` : ""}` : null,
      ].filter(Boolean);
      return {
        name: l.productName,
        sku: l.sku || "—",
        unit: l.unit,
        ref: l.providerReference || "—",
        subscriber: subParts.length ? subParts.join(" · ") : "—",
        qty: fmtQty(l.quantity),
      };
    }),
    {},
  );

  const note = `<div style="margin-top:10px;padding:8px 14px;border:1px dashed #0D6B52;border-radius:4px;background:#F0FAF6">
    <span style="font-size:11px;font-weight:800;color:#0D6B52">هدية مجانية — لا تُحتسب قيمةً بيعيةً ولا يترتّب عليها أيّ دفع.</span></div>`;

  const sig = isApprovedOrDelivered
    ? signaturesBlock({
        qrSvg: qrSvg || null,
        qrCaption: qrSvg ? "للتحقّق من صحّة السند" : null,
        qrSize: 52,
        items: isIn
          ? [
              { kind: "sig", label: "المورّد / المُسلِّم", width: 150 },
              { kind: "sig", label: "أمين المخزن / المُستلِم", width: 150 },
            ]
          : [
              { kind: "sig", label: "المُسلِّم (المكتبة)", width: 150 },
              { kind: "sig", label: "العميل / المُستلِم", width: 150 },
            ],
      })
    : "";

  const body = `${pageBodyOpen()}${header}${statusBanner}${cards}${table}${note}${sig}${pageBodyClose()}${pageFooter(d.settings, { rightText: `مرجع: ${d.giftNumber}` })}`;
  return openPrintWindow(wrapA4Doc(`سند هدية ${d.giftNumber}`, body));
}
