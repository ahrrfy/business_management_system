/**
 * ملصق شحن بقياسٍ يحدّده المستخدم (الافتراضي 80×120مم) — يُلصَق على الطرد قبل تسليمه للمندوب.
 *
 * يُطبع على طابعة ملصقات (Zebra/Xprinter عبر تعريف Windows) أو أي طابعة/PDF عبر نافذة المتصفّح
 * (`@page{size:<w>mm <h>mm}`). تصميم متّجه مباشر (HTML + SVG، بلا نقطية) بأبعاد مباشرة مطابقة
 * للملصق في الطولي (80×120، 100×150)، العرضي (120×80)، والمدمج (80×50).
 *
 * التسلسل الهرميّ (فلسفة الملصق التجاريّ): **المستلِم** أبرز كتلة (المندوب يحتاجه)، ثم **مبلغ COD**
 * بصندوقٍ ضخم (الأهمّ ماليّاً)، ثم **باركود Code128 + QR** لرقم الطلب (مسحٌ ⇒ ربط الطرد بالطلب بلا
 * إدخال يدوي، Poka-Yoke). كلّه أسود على أبيض بخطوطٍ ثقيلة وحدودٍ سميكة (آمنٌ للطباعة الحرارية).
 */
import { GOVERNORATES, governorateById } from "@shared/governorates";
import { publicVerificationOrigin } from "../siteHosts";
import { fmtDate as formatDate } from "../date";
import { D, moneyInput, round2 } from "../money";
import { code128Svg } from "./barcode";
import { qrCodeSvg } from "./qr";
import { CAIRO_FONT, CO, FONT_ORIGIN, esc, fmt, logoUrl } from "./brand";
import { fmtQty } from "@shared/quantityFormat";
import { formatArabicMoneyWords } from "./tafqit";
import {
  DEFAULT_SHIPPING_LABEL_SIZE,
  getSavedShippingLabelSize,
  type ShippingLabelSize,
} from "./shippingLabelSize";

export interface ShippingLabelItem {
  productName: string;
  unitName: string;
  quantity: string;
}

export interface ShippingLabelData {
  orderNumber: string;
  /** القيمة المرمَّزة بالباركود (إن غابت: orderNumber). */
  barcodeValue?: string | null;
  customerName: string | null;
  customerPhone: string | null;
  governorate: string | null;
  addressText: string | null;
  latitude?: string | null;
  longitude?: string | null;
  notes?: string | null;
  /** مبلغ التحصيل عند الاستلام (COD) — إجمالي الطلب. */
  /** قد لا يتوفر في لقطة تاريخية سابقة لنظام snapshots؛ لا يُفترض صفراً. */
  total: string | null;
  /** إجمالي سعر المنتجات/الخدمات قبل رسوم التوصيل. */
  subtotal?: string | null;
  /** رسوم التوصيل (يُضاف للـCOD عند تحصيله من المستلم). */
  shippingFee?: string | null;
  /** المبلغ المدفوع مسبقاً (عربون/دفعة أولى). */
  paidAmount?: string | null;
  /** الفاتورة المدفوعة بالكامل تُوسَم مدفوعة ولا تطلب من المندوب تحصيل صفرٍ «نقداً». */
  paymentState?: "COD" | "PREPAID" | "CREDIT" | "CLOSED";
  /** Customer debt payable to the shop, outside the amount collected at the door. */
  creditAmount?: string | null;
  deliveryPartyName?: string | null;
  /** رقم التتبع أو مرجع إيصال شركة التوصيل (اختياري). */
  externalTrackingRef?: string | null;
  /** وقت حدث التجهيز/الإسناد المحفوظ، وليس وقت إعادة الطباعة. */
  createdAt?: Date | string | null;
  /** وقت إنتاج هذه النسخة؛ مستقل عن وقت الحدث أعلاه. */
  printedAt?: Date | string | null;
  items: ShippingLabelItem[];
  /** رابط عام موقّع للملصق؛ عند المسح يفتح ملخص الطلب بدلاً من نص باركود غير مفيد. */
  qrUrl?: string | null;
  isReprint?: boolean;
  /** وسم عرض التوصيل المجاني على ملصق الطرد ليظهر بوضوح للعميل والمندوب. */
  freeShippingPromo?: boolean;
  /** التوصيل على حساب المكتبة (SHOP) بدون عرض ترويجي. */
  shopBorneDelivery?: boolean;
  waivedShippingAmount?: string | number | null;
  /** جهة تحصيل أجرة التوصيل — لطباعة تحذير عدم قبض الأجرة عند COUNTER. */
  feeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  /** أجرة التوصيل المدفوعة مسبقاً في المكتبة (COUNTER). */
  paidShippingFee?: string | number | null;
  promoTitle?: string | null;
}

export function resolveShippingLabelQrTarget(
  o: Pick<
    ShippingLabelData,
    "orderNumber" | "qrUrl" | "latitude" | "longitude"
  >,
  origin = typeof window !== "undefined" ? window.location.origin : "",
): string | null {
  if (o.latitude && o.longitude) {
    return `https://maps.google.com/?q=${encodeURIComponent(`${o.latitude},${o.longitude}`)}`;
  }
  if (o.qrUrl?.trim()) {
    const rawQr = o.qrUrl.trim();
    try {
      const parsed = new URL(rawQr);
      if (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        (parsed.pathname === "/verify" ||
          parsed.pathname.startsWith("/verify/") ||
          parsed.pathname === "/store" ||
          parsed.pathname.startsWith("/store/"))
      ) {
        const normalizedOrigin = publicVerificationOrigin(parsed.origin);
        if (normalizedOrigin) {
          return `${normalizedOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
        }
      }
    } catch {
      /* non-URL payload */
    }
    return rawQr;
  }
  const orderNumber = o.orderNumber.trim();
  const verificationOrigin = publicVerificationOrigin(origin);
  // مسار التحقق يدعم مراجع الطلبات والفواتير وأوامر الشغل والشراء.
  // أرقام الإرساليات CN تبقى Code128 ما لم يصل رابط QR صريح أو خريطة.
  if (
    /^(?:ORD|INV|WO|PO)-[A-Z0-9][A-Z0-9-]*$/i.test(orderNumber) &&
    /^https?:\/\//i.test(verificationOrigin)
  )
    return `${verificationOrigin}/verify?ref=${encodeURIComponent(orderNumber)}`;
  return null;
}

/** حالة الملصق مشتقة من كامل المطلوب عند الباب، بما فيه أجرة جهة التوصيل. */
export function resolveShippingLabelPaymentState(
  totalAtDoor: number | null,
  opts?: { isCredit?: boolean },
): ShippingLabelData["paymentState"] {
  if (totalAtDoor == null || !Number.isFinite(totalAtDoor)) return undefined;
  if (totalAtDoor === 0) return opts?.isCredit ? "CREDIT" : "PREPAID";
  return "COD";
}

function fmtDate(d: Date | string | null | undefined): string {
  return d ? formatDate(d) : "";
}

/** يبني وثيقة HTML كاملة لملصق شحن بالقياس المطلوب (تُطبع تلقائياً بعد جهوز الخطّ). */
export async function shippingLabelHtml(
  o: ShippingLabelData,
  size: ShippingLabelSize = DEFAULT_SHIPPING_LABEL_SIZE,
): Promise<string> {
  const w = size.widthMm;
  const h = size.heightMm;
  const isCompact = h <= 60;
  const isLandscape = !isCompact && w > h;
  const rawGov = o.governorate?.trim() ?? "";
  const inferredGov = !rawGov && o.addressText?.trim()
    ? (GOVERNORATES.find((g) => o.addressText!.trim().startsWith(g.name))?.name ?? "")
    : "";
  const govName = rawGov
    ? (governorateById(rawGov)?.name ?? rawGov)
    : inferredGov;
  let barcode = "";
  try {
    const bcVal = o.barcodeValue === undefined ? o.orderNumber : (o.barcodeValue ?? "");
    if (bcVal.trim() && bcVal.trim() !== "—") barcode = code128Svg(bcVal.trim(), {
      moduleWidth: 2,
      height: isCompact ? 38 : 45,
      showText: false,
      fitToBox: !isCompact,
    }).svg;
  } catch {
    barcode = "";
  }
  let qr = "";
  const hasMap = Boolean(o.latitude && o.longitude);
  try {
    const targetPayload = resolveShippingLabelQrTarget(o);
    if (targetPayload) qr = await qrCodeSvg(targetPayload, { margin: 1 });
  } catch {
    qr = "";
  }

  const safeItems = Array.isArray(o.items) ? o.items : [];
  const itemCount = round2(
    safeItems.reduce((sum, it) => sum.plus(moneyInput(it.quantity)), D(0)),
  ).toNumber();
  const isPrepaid = o.paymentState === "PREPAID";
  const isClosed = o.paymentState === "CLOSED";
  const isCredit = o.paymentState === "CREDIT";
  const hasCredit = moneyInput(o.creditAmount).gt(0);
  const totalKnown = o.total != null;
  const dueAmountText = isPrepaid || isCredit || isClosed
    ? "0"
    : totalKnown
      ? fmt(o.total!)
      : "غير متاح تاريخياً";
  const totalWords =
    !isPrepaid && !isCredit && !isClosed && totalKnown && moneyInput(o.total).gt(0)
      ? formatArabicMoneyWords(o.total!)
      : "";
  const collectionTitle = isClosed
    ? "مستند مغلق؛ لا تحصيل"
    : isCredit
      ? "آجل — بلا تحصيل"
      : isPrepaid
        ? "مدفوع مسبقا"
        : hasCredit && totalKnown
          ? "المطلوب عند الاستلام (أجرة التوصيل فقط)"
          : totalKnown
            ? "الدفع عند الاستلام"
            : "المبلغ وقت الإسناد غير متاح";
  const collectionInstruction = isClosed
    ? "لا يطلب من المستلم مبلغ لهذا المستند"
    : isCredit
      ? "0 د.ع — حساب آجل (لا يحصّل المندوب رصيد البضاعة)"
      : hasCredit
        ? "تحصيل أجرة التوصيل فقط"
        : isPrepaid
          ? "لا يُحصَّل أي مبلغ نقدي من المستلم"
          : totalKnown
            ? "تحصيل نقدي إلزامي قبل تسليم الطرد"
            : "تحقق من المطالبة الحالية قبل التسليم";
  const creditNotice = hasCredit
    ? `<div style="font-size:${isCompact ? "5.3" : "6"}pt;font-weight:800;margin-top:0.2mm;">رصيد البضاعة آجل؛ لا يحصله المندوب: <span dir="ltr">${fmt(o.creditAmount)} د.ع</span></div>`
    : "";
  const waivedShipD = moneyInput(o.waivedShippingAmount);
  const paidShipD = moneyInput(o.paidShippingFee);
  const isCounterPaidShip =
    !isClosed &&
    !o.freeShippingPromo &&
    !o.shopBorneDelivery &&
    (o.feeCollection === "COUNTER" || paidShipD.gt(0));
  const freeShippingStripRow =
    !isClosed && o.freeShippingPromo
      ? `<tr data-testid="shipping-label-free-shipping-strip" style="background:#000;color:#fff;"><td colspan="2" style="border-top:1.5px solid #000;padding:0.35mm 0.8mm;text-align:center;font-size:6.2pt;font-weight:900;">عرض التوصيل المجاني${o.promoTitle ? ` (${esc(o.promoTitle)})` : ""} · عرض توصيل مجاني — لا تقبض أجرة توصيل من الزبون${waivedShipD.gt(0) ? ` (وفّر العميل ${fmt(waivedShipD.toFixed(2))} د.ع على حساب المكتبة)` : " (على حساب المكتبة)"}</td></tr>`
      : !isClosed && o.shopBorneDelivery
        ? `<tr data-testid="shipping-label-free-shipping-strip" style="background:#000;color:#fff;"><td colspan="2" style="border-top:1.5px solid #000;padding:0.35mm 0.8mm;text-align:center;font-size:6.2pt;font-weight:900;">التوصيل على حساب المكتبة — لا تُحصَّل أجرة توصيل من الزبون${waivedShipD.gt(0) ? ` (أجرة الجهة: ${fmt(waivedShipD.toFixed(2))} د.ع)` : ""}</td></tr>`
        : isCounterPaidShip
          ? `<tr data-testid="shipping-label-counter-paid-strip" style="background:#000;color:#fff;"><td colspan="2" style="border-top:1.5px solid #000;padding:0.35mm 0.8mm;text-align:center;font-size:6.2pt;font-weight:900;">أجرة التوصيل (${fmt((paidShipD.gt(0) ? paidShipD : moneyInput(o.shippingFee)).toFixed(2))} د.ع) مدفوعة مسبقا في المكتبة : لا تطلب أجرة توصيل من الزبون</td></tr>`
          : "";
  const logo = logoUrl();

  // حساب سعة الأصناف ديناميكياً حسب الارتفاع المتاح لمنع تجاوز صفحة واحدة
  let maxItems = 2;
  if (isLandscape) {
    maxItems = h >= 90 ? 4 : 2;
  } else if (h >= 140) {
    maxItems = 10;
  } else if (h >= 115) {
    maxItems = 6;
  } else if (h >= 95) {
    maxItems = 4;
  }

  const displayItems = safeItems.slice(0, maxItems);
  const remainingCount = safeItems.length - maxItems;
  const addrLen = (o.addressText ?? "").trim().length;
  const notesLen = (o.notes ?? "").trim().length;
  const isDense =
    displayItems.length >= 4 ||
    addrLen + notesLen > 70 ||
    (!isCompact && !isLandscape && h <= 105 && displayItems.length >= 3);
  const isUltraDense =
    displayItems.length >= 6 ||
    addrLen + notesLen > 140 ||
    (h <= 105 && (displayItems.length >= 4 || addrLen + notesLen > 80));
  const containerPad = isCompact
    ? "1.6mm"
    : isUltraDense
      ? "1.8mm"
      : isDense
        ? "2.2mm"
        : "3mm";
  const gridCellPad = isUltraDense
    ? "0.25mm 0.55mm"
    : isDense
      ? "0.35mm 0.65mm"
      : "0.5mm 0.8mm";
  const itemFontPt = isUltraDense ? "6pt" : isDense ? "6.4pt" : "6.8pt";
  const itemCellPad = isDense ? "0.18mm 0.45mm" : "0.25mm 0.6mm";
  const bcHeightMm = isUltraDense ? "5.2mm" : isDense ? "6mm" : "7mm";
  const bcCompactHeightMm = addrLen + notesLen > 60 ? "4.8mm" : "5.8mm";
  const qrBoxMm = isUltraDense ? "11mm" : isDense ? "12mm" : "13mm";
  const sigGapMm = isUltraDense ? "2mm" : isDense ? "2.6mm" : "3.5mm";

  const itemsRows =
    displayItems
      .map(
        (it) => `
    <tr>
      <td style="border:1px solid #000;text-align:center;font-weight:900;font-size:${itemFontPt};padding:${itemCellPad};width:10%;">[ &nbsp; ]</td>
      <td style="border:1px solid #000;font-weight:800;padding:${itemCellPad};font-size:${itemFontPt};line-height:1.15;overflow-wrap:anywhere;word-break:break-word;">${esc(it.productName)}${it.unitName ? ` (${esc(it.unitName)})` : ""}</td>
      <td style="border:1px solid #000;text-align:center;font-weight:900;padding:${itemCellPad};font-size:${itemFontPt};direction:ltr;width:18%;font-variant-numeric:tabular-nums;white-space:nowrap;">×${fmtQty(it.quantity)}</td>
    </tr>
  `,
      )
      .join("") +
    (remainingCount > 0
      ? `
    <tr>
      <td style="border:1px solid #000;text-align:center;font-weight:900;font-size:6.2pt;padding:0.18mm;">[ &nbsp; ]</td>
      <td style="border:1px solid #000;font-weight:800;padding:0.18mm 0.5mm;font-size:6.2pt;" colspan="2">+ ${remainingCount} صنف إضافي في الفاتورة المرفقة</td>
    </tr>
  `
      : "");

  const sharedCss = `
    @page{size:${w}mm ${h}mm;margin:0mm !important}
    html,body{
      width:${w}mm;
      min-height:${h}mm;
      max-width:${w}mm;
      margin:0 !important;
      padding:0 !important;
      background:#fff;
      color:#000;
      direction:rtl;
      page-break-after:avoid !important;
      page-break-inside:avoid !important;
      break-after:avoid !important;
      break-inside:avoid !important;
    }
    *{box-sizing:border-box;margin:0;padding:0;font-family:'Cairo',sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    .lbl-container{
      width:${w}mm;
      min-height:${h}mm;
      max-width:${w}mm;
      box-sizing:border-box;
      padding:${containerPad};
      display:flex;
      flex-direction:column;
      justify-content:flex-start;
      gap:0;
      background:#fff;
      color:#000;
      direction:rtl;
      page-break-after:avoid !important;
      page-break-inside:avoid !important;
      break-after:avoid !important;
      break-inside:avoid !important;
    }
    table.grid{width:100%;border-collapse:collapse;border:1.5px solid #000;margin:0;color:#000;background:#fff;page-break-inside:avoid !important;break-inside:avoid !important}
    table.grid th,table.grid td{border:1px solid #000;padding:${gridCellPad};vertical-align:middle;page-break-inside:avoid !important;break-inside:avoid !important}
    .mono-logo{width:7.5mm;height:7.5mm;object-fit:contain;filter:grayscale(100%) contrast(1000%)}
    .bc-svg svg{width:100%;height:${bcHeightMm};max-height:7.5mm;display:block}
    .bc-compact-svg svg{max-width:100%;width:auto;height:${bcCompactHeightMm};max-height:6.2mm;display:block;margin:0 auto}
    .qr-svg svg{width:100%;height:100%;display:block}

    @media print{
      @page{size:${w}mm ${h}mm;margin:0mm !important}
      html,body{
        width:${w}mm !important;
        min-height:${h}mm !important;
        max-width:${w}mm !important;
        margin:0 !important;
        padding:0 !important;
        page-break-after:avoid !important;
        page-break-inside:avoid !important;
        break-after:avoid !important;
        break-inside:avoid !important;
      }
      .lbl-container{
        width:${w}mm !important;
        min-height:${h}mm !important;
        padding:${containerPad} !important;
        page-break-after:avoid !important;
        page-break-inside:avoid !important;
        break-after:avoid !important;
        break-inside:avoid !important;
      }
      *{page-break-inside:avoid !important;break-inside:avoid !important}
    }
  `;

  // 1. تخطيط بوليصة الشحن الطولية القياسية (80×120 أو 100×150)
  const portraitHtml = `
    <!-- 1. ترويسة المُرسِل ومدينة الوجهة -->
    <table class="grid" style="border-bottom:2px solid #000;">
      <tr>
        <td style="width:58%;border-left:1.5px solid #000;padding:0.6mm 0.8mm;">
          <div style="display:flex;align-items:center;gap:1mm;">
            <img src="${esc(logo)}" class="mono-logo" alt="" onerror="this.style.display='none'">
            <div>
              <div style="font-weight:900;font-size:8.5pt;line-height:1.1;">${esc(CO.short)}</div>
              <div style="font-weight:700;font-size:6pt;line-height:1.15;">${esc(CO.address)}</div>
              <div style="font-weight:900;font-size:6.8pt;direction:ltr;text-align:right;">${esc(CO.phones[1]?.n ?? CO.phones[0]?.n ?? "")}</div>
            </div>
          </div>
        </td>
        <td style="width:42%;text-align:center;background:#000;color:#fff;padding:0.6mm 0.8mm;">
          <div style="font-size:6pt;font-weight:800;line-height:1;">وجهة الشحنة</div>
          <div style="font-size:13.5pt;font-weight:900;line-height:1.15;letter-spacing:0.5px;">${esc(govName || "غير محددة")}</div>
        </td>
      </tr>
    </table>

    <!-- 2. بيانات المستلِم -->
    <table class="grid" style="border-top:none;border-bottom:2px solid #000;">
      <tr>
        <td style="padding:0.8mm 1mm;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="background:#000;color:#fff;font-weight:900;font-size:6.5pt;padding:0.2mm 1.2mm;">المستلِم</span>
            <span style="font-weight:900;font-size:7pt;font-variant-numeric:tabular-nums;">رقم الطلب: #${esc(o.orderNumber)}</span>
          </div>
          <div style="font-size:11pt;font-weight:900;line-height:1.2;margin-top:0.3mm;word-break:break-word;">
            ${esc(o.customerName ?? "عميل")}
          </div>
          ${
            o.customerPhone
              ? `
            <div style="font-size:14pt;font-weight:900;line-height:1.15;letter-spacing:0.5px;font-variant-numeric:tabular-nums;direction:ltr;text-align:right;margin:0.2mm 0;">
              ${esc(o.customerPhone)}
            </div>
          `
              : ""
          }
          <div style="font-size:${isDense ? "6.8" : "7.2"}pt;font-weight:800;line-height:1.2;overflow-wrap:anywhere;word-break:break-word;">
            <b>العنوان:</b> ${esc(o.addressText || "—")}
          </div>
          ${
            o.notes
              ? `
            <div style="font-size:${isDense ? "6.4" : "6.8"}pt;font-weight:900;border:1px solid #000;padding:0.3mm 0.6mm;margin-top:0.3mm;overflow-wrap:anywhere;word-break:break-word;">
              <b>ملاحظة المندوب:</b> ${esc(o.notes)}
            </div>
          `
              : ""
          }
        </td>
      </tr>
    </table>

    <!-- 3. صندوق التحصيل المالي مع التفقيط -->
    <table class="grid" style="border-top:none;border-bottom:2px solid #000;">
      <tr>
        <td style="width:58%;border-left:1.5px solid #000;padding:0.6mm 0.8mm;background:${isPrepaid ? "#000" : "#fff"};color:${isPrepaid ? "#fff" : "#000"};">
          <div style="font-size:7.5pt;font-weight:900;">${collectionTitle}</div>
          <div style="font-size:6pt;font-weight:800;margin-top:0.2mm;">${collectionInstruction}</div>
          ${creditNotice}
          ${totalWords ? `<div style="font-size:6.2pt;font-weight:900;margin-top:0.3mm;border-top:1px dashed #000;padding-top:0.2mm;">${totalWords}</div>` : ""}
        </td>
        <td style="width:42%;text-align:center;padding:0.6mm 0.8mm;vertical-align:middle;">
          <div style="font-size:6pt;font-weight:800;">المبلغ المطلوب</div>
          <div style="font-size:15pt;font-weight:900;direction:ltr;font-variant-numeric:tabular-nums;line-height:1;">
            ${dueAmountText} ${totalKnown || isPrepaid ? '<span style="font-size:8pt;font-weight:900;">د.ع</span>' : ""}
          </div>
        </td>
      </tr>
      ${freeShippingStripRow}
    </table>

    <!-- 4. جدول فحص الأصناف والتجهيز -->
    <table class="grid" style="border-top:none;border-bottom:2px solid #000;">
      <thead>
        <tr style="background:#000;color:#fff;font-size:6pt;">
          <th style="width:10%;border:1px solid #000;padding:0.3mm;text-align:center;">فحص</th>
          <th style="border:1px solid #000;padding:0.3mm 0.6mm;text-align:right;">محتويات الطرد (${itemCount} قطعة)</th>
          <th style="width:18%;border:1px solid #000;padding:0.3mm;text-align:center;">الكمية</th>
        </tr>
      </thead>
      <tbody>
        ${itemsRows || `<tr><td colspan="3" style="text-align:center;font-size:6.8pt;padding:0.5mm;">—</td></tr>`}
      </tbody>
    </table>

    <!-- 5. باركود التتبع عالي الدقة -->
    <table class="grid" style="border-top:none;border-bottom:2px solid #000;">
      <tr>
        <td style="padding:0.6mm 0.8mm;text-align:center;">
          ${barcode ? `<div class="bc-svg">${barcode}</div>` : ""}
          <div style="font-size:8.5pt;font-weight:900;letter-spacing:1px;font-variant-numeric:tabular-nums;margin-top:0.2mm;">
            ${esc(o.orderNumber)}${o.isReprint ? " [ إعادة طباعة ]" : ""}
          </div>
        </td>
      </tr>
    </table>

    <!-- 6. كود QR للملاحة، بيانات الشحن، وتوقيع الاستلام -->
    <table class="grid" style="border-top:none;">
      <tr>
        ${
          qr
            ? `<td style="width:16mm;border-left:1.5px solid #000;padding:0.4mm;text-align:center;vertical-align:middle;">
          <div class="qr-svg" style="width:${qrBoxMm};height:${qrBoxMm};margin:0 auto;">${qr}</div>
          <div style="font-size:5pt;font-weight:900;margin-top:0.2mm;">${hasMap ? "خرائط Google" : "تتبع الشحنة"}</div>
        </td>`
            : ""
        }
        <td style="border-left:1.5px solid #000;padding:0.5mm 0.8mm;vertical-align:top;font-size:6.2pt;line-height:1.2;">
          <div><b>تاريخ الإسناد:</b> ${esc(fmtDate(o.createdAt))}</div>
          ${o.printedAt ? `<div><b>تاريخ الطباعة:</b> ${esc(fmtDate(o.printedAt))}</div>` : ""}
          <div><b>شركة الشحن:</b> ${esc(o.deliveryPartyName || "توصيل داخلي")}</div>
          ${o.externalTrackingRef ? `<div><b>المرجع:</b> <span dir="ltr" style="font-weight:900;font-family:monospace">${esc(o.externalTrackingRef)}</span></div>` : ""}
          ${hasMap ? `<div style="font-size:5.8pt;font-weight:800;margin-top:0.2mm;">إحداثيات: <span dir="ltr">${esc(String(o.latitude).slice(0, 8))},${esc(String(o.longitude).slice(0, 8))}</span></div>` : ""}
        </td>
        <td style="width:18mm;padding:0.5mm;text-align:center;vertical-align:top;font-size:5.8pt;">
          <div style="font-weight:900;margin-bottom:${sigGapMm};">توقيع المستلِم</div>
          <div style="border-top:1px solid #000;padding-top:0.2mm;font-weight:800;">الاستلام والتاريخ</div>
        </td>
      </tr>
    </table>
  `;

  // 2. تخطيط بوليصة الشحن العرضية (120×80) بتنظيم شبكي مزدوج
  const landscapeHtml = `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:1.2mm;height:100%;">
      <!-- العمود الأيمن: الترويسة، المستلم، والتحصيل المالي -->
      <div style="display:flex;flex-direction:column;justify-content:space-between;">
        <table class="grid" style="border-bottom:2px solid #000;">
          <tr>
            <td style="width:58%;border-left:1.5px solid #000;padding:0.8mm;">
              <div style="display:flex;align-items:center;gap:1mm;">
                <img src="${esc(logo)}" class="mono-logo" alt="" onerror="this.style.display='none'">
                <div>
                  <div style="font-weight:900;font-size:8.5pt;line-height:1.1;">${esc(CO.short)}</div>
                  <div style="font-weight:700;font-size:6pt;line-height:1.15;">${esc(CO.address)}</div>
                </div>
              </div>
            </td>
            <td style="width:42%;text-align:center;background:#000;color:#fff;padding:0.8mm;">
              <div style="font-size:6pt;font-weight:800;">وجهة الشحنة</div>
              <div style="font-size:12pt;font-weight:900;line-height:1.1;">${esc(govName || "غير محددة")}</div>
            </td>
          </tr>
        </table>

        <table class="grid" style="border-top:none;border-bottom:2px solid #000;margin-top:0.8mm;">
          <tr>
            <td style="padding:1mm;vertical-align:top;">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <span style="background:#000;color:#fff;font-weight:900;font-size:6.5pt;padding:0.2mm 1.2mm;">المستلِم</span>
                <span style="font-weight:900;font-size:7pt;">#${esc(o.orderNumber)}</span>
              </div>
              <div style="font-size:11pt;font-weight:900;line-height:1.15;margin-top:0.3mm;">
                ${esc(o.customerName ?? "عميل")}
              </div>
              ${
                o.customerPhone
                  ? `
                <div style="font-size:13pt;font-weight:900;letter-spacing:0.5px;font-variant-numeric:tabular-nums;direction:ltr;text-align:right;margin:0.3mm 0;">
                  ${esc(o.customerPhone)}
                </div>
              `
                  : ""
              }
              <div style="font-size:7.2pt;font-weight:800;line-height:1.2;overflow-wrap:anywhere;word-break:break-word;">
                <b>العنوان:</b> ${esc(o.addressText || "—")}
              </div>
              ${
                o.notes
                  ? `
                <div style="font-size:6.6pt;font-weight:900;border:1px solid #000;padding:0.35mm 0.7mm;margin-top:0.3mm;overflow-wrap:anywhere;word-break:break-word;">
                  <b>الملاحظة:</b> ${esc(o.notes)}
                </div>
              `
                  : ""
              }
            </td>
          </tr>
        </table>

        <table class="grid" style="border-top:none;margin-top:0.8mm;">
          <tr>
            <td style="width:55%;border-left:1.5px solid #000;padding:0.8mm;background:${isPrepaid ? "#000" : "#fff"};color:${isPrepaid ? "#fff" : "#000"};">
              <div style="font-size:7.5pt;font-weight:900;">${collectionTitle}</div>
              <div style="font-size:6pt;font-weight:800;">${collectionInstruction}</div>
              ${creditNotice}
              ${totalWords ? `<div style="font-size:6.5pt;font-weight:900;margin-top:0.3mm;border-top:1px dashed #000;">${totalWords}</div>` : ""}
            </td>
            <td style="width:45%;text-align:center;padding:0.8mm;vertical-align:middle;">
              <div style="font-size:6.5pt;font-weight:800;">المبلغ المطلوب</div>
              <div style="font-size:15pt;font-weight:900;direction:ltr;font-variant-numeric:tabular-nums;line-height:1;">
                ${dueAmountText} ${totalKnown || isPrepaid ? '<span style="font-size:8pt;">د.ع</span>' : ""}
              </div>
            </td>
          </tr>
          ${freeShippingStripRow}
        </table>
      </div>

      <!-- العمود الأيسر: جدول الأصناف، الباركود، والكيو آر مع التوقيع -->
      <div style="display:flex;flex-direction:column;justify-content:space-between;">
        <table class="grid" style="border-bottom:2px solid #000;">
          <thead>
            <tr style="background:#000;color:#fff;font-size:6.5pt;">
              <th style="width:10%;border:1px solid #000;padding:0.4mm;text-align:center;">فحص</th>
              <th style="border:1px solid #000;padding:0.4mm 0.8mm;text-align:right;">الأصناف (${itemCount} قطعة)</th>
              <th style="width:18%;border:1px solid #000;padding:0.4mm;text-align:center;">الكمية</th>
            </tr>
          </thead>
          <tbody>
            ${itemsRows || `<tr><td colspan="3" style="text-align:center;font-size:7pt;padding:0.6mm;">—</td></tr>`}
          </tbody>
        </table>

        <table class="grid" style="border-top:none;border-bottom:2px solid #000;margin-top:0.8mm;">
          <tr>
            <td style="padding:0.6mm 0.8mm;text-align:center;">
              ${barcode ? `<div class="bc-svg">${barcode}</div>` : ""}
              <div style="font-size:8.5pt;font-weight:900;letter-spacing:1px;font-variant-numeric:tabular-nums;">
                ${esc(o.orderNumber)}${o.isReprint ? " [ إعادة طباعة ]" : ""}
              </div>
            </td>
          </tr>
        </table>

        <table class="grid" style="border-top:none;margin-top:0.8mm;">
          <tr>
            ${
              qr
                ? `<td style="width:17mm;border-left:1.5px solid #000;padding:0.6mm;text-align:center;vertical-align:middle;">
              <div class="qr-svg" style="width:14mm;height:14mm;margin:0 auto;">${qr}</div>
              <div style="font-size:5.5pt;font-weight:900;">${hasMap ? "خرائط Google" : "تتبع الشحنة"}</div>
            </td>`
                : ""
            }
            <td style="border-left:1.5px solid #000;padding:0.8mm;vertical-align:top;font-size:6.5pt;line-height:1.25;">
              <div><b>تاريخ الإسناد:</b> ${esc(fmtDate(o.createdAt))}</div>
              ${o.printedAt ? `<div><b>تاريخ الطباعة:</b> ${esc(fmtDate(o.printedAt))}</div>` : ""}
              <div><b>الشحن:</b> ${esc(o.deliveryPartyName || "توصيل")}</div>
              ${o.externalTrackingRef ? `<div><b>المرجع:</b> <span dir="ltr" style="font-weight:900;">${esc(o.externalTrackingRef)}</span></div>` : ""}
            </td>
            <td style="width:18mm;padding:0.6mm;text-align:center;vertical-align:top;font-size:6pt;">
              <div style="font-weight:900;margin-bottom:3.5mm;">استلام الزبون</div>
              <div style="border-top:1px solid #000;padding-top:0.2mm;font-weight:800;">التوقيع</div>
            </td>
          </tr>
        </table>
      </div>
    </div>
  `;

  // 3. تخطيط ملصق الطرود الصغير المدمج (80×50) — ميزانية ارتفاع داخلي صارمة <= 44مم
  const compactHtml = `
    <!-- الترويسة والمحافظة (~6.8مم) -->
    <table class="grid" style="border-bottom:1.5px solid #000;table-layout:fixed;">
      <tr>
        <td style="width:62%;border-left:1.5px solid #000;padding:0.4mm 0.7mm;">
          <div style="display:flex;align-items:center;gap:0.8mm;">
            <img src="${esc(logo)}" class="mono-logo" alt="" style="width:5.5mm;height:5.5mm;flex-shrink:0;" onerror="this.style.display='none'">
            <div style="min-width:0;overflow:hidden;">
              <div style="font-weight:900;font-size:7.8pt;line-height:1.05;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(CO.short)}</div>
              <div style="font-weight:800;font-size:5.6pt;line-height:1.05;direction:ltr;text-align:right;">${esc(CO.phones[1]?.n ?? CO.phones[0]?.n ?? "")}</div>
            </div>
          </div>
        </td>
        <td style="width:38%;text-align:center;background:#000;color:#fff;padding:0.4mm 0.6mm;">
          <div style="font-size:5.2pt;font-weight:800;line-height:1;">وجهة الشحنة</div>
          <div style="font-size:10.5pt;font-weight:900;line-height:1.1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(govName || "غير محددة")}</div>
        </td>
      </tr>
    </table>

    <!-- المستلم والهاتف والعنوان المختصر (~10-12مم) -->
    <table class="grid" style="border-top:none;border-bottom:1.5px solid #000;table-layout:fixed;">
      <tr>
        <td style="padding:0.5mm 0.8mm;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:1mm;">
            <span style="font-weight:900;font-size:9pt;line-height:1.15;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:56%;">${esc(o.customerName ?? "عميل")}</span>
            <span style="font-weight:900;font-size:10.5pt;line-height:1.15;direction:ltr;font-variant-numeric:tabular-nums;white-space:nowrap;">${esc(o.customerPhone || "")}</span>
          </div>
          <div style="font-size:6.4pt;font-weight:800;line-height:1.15;margin-top:0.2mm;overflow-wrap:anywhere;word-break:break-word;">
            <b>العنوان:</b> ${esc(o.addressText || "—")}
          </div>
          ${
            o.notes
              ? `
          <div style="font-size:5.8pt;font-weight:900;line-height:1.15;border-top:1px dashed #000;padding-top:0.15mm;margin-top:0.15mm;overflow-wrap:anywhere;word-break:break-word;">
            <b>ملاحظة:</b> ${esc(o.notes)}
          </div>
          `
              : ""
          }
        </td>
      </tr>
    </table>

    <!-- الصف الأول: التحصيل المالي + QR (إن وُجد) | الصف الثاني: باركود بعرض كامل بدون تشويه -->
    <table class="grid" style="border-top:none;table-layout:fixed;">
      <tr>
        <td ${qr ? "" : 'colspan="2"'} style="${qr ? "border-left:1.5px solid #000;" : ""}padding:0.5mm 0.8mm;text-align:right;vertical-align:middle;background:${isPrepaid ? "#000" : "#fff"};color:${isPrepaid ? "#fff" : "#000"};">
          <div style="display:flex;justify-content:space-between;align-items:baseline;gap:1mm;">
            <span style="font-size:6pt;font-weight:900;">${isClosed ? "مستند مغلق؛ لا تحصيل" : isCredit ? "آجل — بلا تحصيل" : isPrepaid ? "مدفوع مسبقا" : hasCredit && totalKnown ? "أجرة التوصيل فقط" : totalKnown ? "الدفع عند الاستلام" : "المبلغ غير متاح"}</span>
            <span style="font-size:5.6pt;font-weight:800;white-space:nowrap;">${esc(o.deliveryPartyName || "توصيل")}${!isClosed && o.freeShippingPromo ? " • توصيل مجاني" : !isClosed && o.shopBorneDelivery ? " • على المكتبة" : ""} • ${itemCount} قطعة</span>
          </div>
          <div style="font-size:12.5pt;font-weight:900;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;line-height:1.05;margin-top:0.2mm;">
            ${dueAmountText} ${totalKnown || isPrepaid ? '<span style="font-size:7pt;">د.ع</span>' : ""}
          </div>
          ${creditNotice}
        </td>
        ${
          qr
            ? `<td style="width:13.5mm;padding:0.35mm;text-align:center;vertical-align:middle;">
          <div class="qr-svg" style="width:12mm;height:12mm;margin:0 auto;">${qr}</div>
        </td>`
            : ""
        }
      </tr>
      <tr>
        <td colspan="2" style="border-top:1.5px solid #000;padding:0.4mm 0.6mm;text-align:center;vertical-align:middle;">
          ${barcode ? `<div class="bc-compact-svg">${barcode}</div>` : ""}
          <div style="font-size:6.8pt;font-weight:900;letter-spacing:0.5px;line-height:1.1;margin-top:0.2mm;font-variant-numeric:tabular-nums;">#${esc(o.orderNumber)}${o.isReprint ? " [ إعادة طباعة ]" : ""}</div>
        </td>
      </tr>
    </table>
  `;

  const selectedBody = isCompact
    ? compactHtml
    : isLandscape
      ? landscapeHtml
      : portraitHtml;

  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>ملصق شحن ${esc(o.orderNumber)} (${w}×${h}مم)</title>
${CAIRO_FONT}
<style>${sharedCss}</style></head>
<body data-auto-print="true" data-auto-close="true" data-print-delay="80">
  <div class="lbl-container">
    ${selectedBody}
  </div>
  <script src="${FONT_ORIGIN}/vendor/doc-toolbar.js"></script>
</body></html>`;
}

/** يفتح نافذة الملصق **متزامناً مع إيماءة النقر** (قبل أي await) بمحتوى انتظار مؤقّت —
 *  مانع النوافذ المنبثقة يسمح فقط بما فُتح داخل مكدّس نداء الإيماءة، وأيّ await قبله
 *  (طلب شبكة/توليد QR) يُفقده الإيماءة على Safari والمتصفّحات المتشدّدة (مراجعة Codex PR #185).
 *  مرّر الناتج لـ`printShippingLabel({ into })` ليُملأ بعد جهوز البيانات. */
export function preopenShippingLabelWindow(
  size?: ShippingLabelSize,
): Window | null {
  if (typeof window === "undefined") return null;
  const effective = size ?? getSavedShippingLabelSize();
  // نافذة المعاينة تحاكي نسبة الملصق (لا تؤثّر على @page الفعلية).
  const winH = Math.round(460 * (effective.heightMm / effective.widthMm)) + 120;
  const w = window.open(
    "",
    "_blank",
    `width=460,height=${Math.min(winH, 900)}`,
  );
  if (w) {
    try {
      w.document.write(
        `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>ملصق الشحن</title></head>` +
          `<body style="font-family:sans-serif;padding:2rem;color:#444">جارٍ تجهيز ملصق الشحن…</body></html>`,
      );
    } catch {
      /* نافذة بلا وثيقة قابلة للكتابة — تُملأ لاحقاً */
    }
  }
  return w;
}

/** يطبع ملصق شحن عبر نافذة المتصفّح (طابعة الملصقات بتعريف Windows أو PDF) بالقياس المُمرَّر،
 *  أو بالقياس المحفوظ في الإعداد المشترك (الافتراضي 80×120مم) إن لم يُمرَّر.
 *  تُفتَح النافذة **قبل** بناء المحتوى (متزامنة مع إيماءة النقر عند النداء المباشر منها)؛
 *  وعند النداء بعد await (كتأكيد الإرسال) مرّر نافذةً سبق فتحها عبر `into` من `preopenShippingLabelWindow`.
 *  يعيد `{ ok }` — false إن حُجبت النافذة المنبثقة (ليُبلَّغ المستخدم). */
export async function printShippingLabel(
  o: ShippingLabelData,
  opts?: { size?: ShippingLabelSize; into?: Window | null },
): Promise<{ ok: boolean }> {
  const effective = opts?.size ?? getSavedShippingLabelSize();
  // `into` مُمرَّرة (ولو null = حُجبت عند الفتح المسبق) ⇒ لا نفتح ثانية؛ غيابها ⇒ افتح الآن فوراً.
  const win =
    opts && "into" in opts ? opts.into : preopenShippingLabelWindow(effective);
  const html = await shippingLabelHtml(o, effective);
  if (!win || win.closed) return { ok: false };
  try {
    win.document.open();
    win.document.write(html);
    win.document.close();
    win.focus();
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
