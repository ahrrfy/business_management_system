import {
  deliverySourceView,
  type DeliverySourceReference,
} from "@shared/deliverySource";
import { moneyInput, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { CO, fmt } from "./brand";
import { printDoc, type PrintDoc, type PrintResult, type PrintWindowOptions } from "./print";
import { printedItemSummary } from "./printedItemSummary";
import {
  createDeliveryDocumentSnapshot,
  deliveryDocumentAuditLines,
  type DeliveryDocumentAudit,
} from "./deliveryDocumentSnapshot";

export interface DispatchSlipData
  extends DeliverySourceReference, DeliveryDocumentAudit {
  consignmentNumber: string;
  orderNumber: string;
  orderKind?:
    | "workOrder"
    | "invoice"
    | "onlineOrder"
    | "fulfillmentRequest"
    | "aftercare";
  partyName: string;
  recipientName: string;
  recipientPhone: string;
  deliveryAddress: string;
  governorate?: string | null;
  /** قد تغيب عن اللقطة التاريخية القديمة؛ لا تُستبدل بقيمة حية. */
  salePrice: string | null;
  deposit?: string | null;
  codAmount: string | null;
  deliveryFee?: string | null;
  feeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  title?: string | null;
  items?:
    | readonly {
        name?: string | null;
        productName?: string | null;
        title?: string | null;
        unitName?: string | null;
        unit?: string | null;
        quantity?: number | string | null;
        price?: number | string | null;
        unitPrice?: number | string | null;
        total?: number | string | null;
      }[]
    | null;
  notes?: string | null;
  /** وقت الإسناد المثبت في الخادم؛ لا يُستبدل بوقت إعادة الطباعة. */
  dispatchedAt?: Date | string | null;
  /** رابط تحقق عام حقيقي فقط. إن غاب يبقى Code128 بلا QR. */
  qrUrl?: string | null;
}

export function buildDeliveryDispatchSlipDoc(
  d: DispatchSlipData,
  now = new Date(),
): PrintDoc {
  const aftercare =
    d.sourceType === "AFTERCARE_EXECUTION" || d.orderKind === "aftercare";
  if (
    aftercare &&
    (d.codAmount == null ||
      !round2(moneyInput(d.codAmount)).isZero() ||
      d.feeCollection !== "SHOP")
  ) {
    throw new Error("بوليصة المعالجة تتطلب تحصيلاً صفرياً وأجرة على المكتبة");
  }

  const snapshot = createDeliveryDocumentSnapshot({
    documentType: "DISPATCH_SLIP",
    payload: d,
    audit: {
      eventAt: d.dispatchedAt ?? d.eventAt,
      printedAt: d.printedAt,
      copy: d.copy,
    },
    now,
  });
  const sourceLabel = aftercare
    ? "دفعة معالجة — لا يُطلب مبلغ من العميل"
    : d.sourceType
      ? deliverySourceView(d).reference
      : `رقم ${d.orderKind === "invoice" ? "الفاتورة" : "الطلب"}: #${d.orderNumber}`;
  const hasCod = d.codAmount != null;
  const hasFee = d.deliveryFee != null;
  const codDec = round2(moneyInput(d.codAmount));
  const feeDec = round2(moneyInput(d.deliveryFee));
  const courierFee = d.feeCollection === "COURIER";
  const totalAtDoorKnown = hasCod && (!courierFee || hasFee);
  const totalAtDoor = (courierFee ? round2(codDec.plus(feeDec)) : codDec).toFixed(2);
  const feeExplanation =
    d.feeCollection === "SHOP"
      ? "على المكتبة (مجاناً)"
      : d.feeCollection === "COUNTER"
        ? "مقبوضة مسبقاً"
        : d.feeCollection === "COURIER"
          ? "يقبضها المندوب"
          : "جهة التحمل غير متاحة تاريخياً";
  const hasSalePrice = d.salePrice != null;
  const hasDeposit = d.deposit != null;
  const depositDec = round2(moneyInput(d.deposit));
  const salePriceDec = round2(moneyInput(d.salePrice));
  const isFullyPrepaid =
    hasSalePrice &&
    hasDeposit &&
    hasCod &&
    depositDec.gte(salePriceDec) &&
    codDec.isZero();
  const rows = d.items?.length
    ? d.items.map((item) => {
        const quantityDec = moneyInput(item.quantity ?? 1);
        const lineTotal =
          item.total != null
            ? item.total
            : round2(moneyInput(item.unitPrice ?? item.price).times(quantityDec)).toFixed(2);
        return [
          item.title || item.productName || item.name || "بند الطلب",
          String(item.quantity ?? 1),
          item.total != null || item.unitPrice != null || item.price != null
            ? `${fmt(lineTotal)} د.ع`
            : "غير متاح تاريخياً",
        ];
      })
    : [
        [
          d.title || sourceLabel,
          "1",
          hasSalePrice ? `${fmt(d.salePrice)} د.ع` : "غير متاح تاريخياً",
        ],
      ];

  return {
    kind: "receipt",
    title: aftercare ? "بوليصة استكمال نقص / معالجة" : "بوليصة إسناد وتوصيل",
    subtitle: `${CO.name} — ${CO.sub}`,
    meta: [
      `رقم الإرسالية: ${d.consignmentNumber}`,
      sourceLabel,
      `جهة التوصيل: ${d.partyName}`,
      ...deliveryDocumentAuditLines("وقت الإسناد", snapshot),
      `المستلم: ${d.recipientName || "—"}`,
      `هاتف المستلم: ${d.recipientPhone || "—"}`,
      `العنوان: ${d.deliveryAddress || "غير محدد"}${d.governorate ? ` (${d.governorate})` : ""}`,
      ...(d.notes ? [`ملاحظات: ${d.notes}`] : []),
    ],
    columns: ["البند", "الكمية", "المبلغ"],
    rows,
    totals: [
      ...(d.items && d.items.length > 0
        ? [{ label: "ملخّص الأصناف", value: printedItemSummary(d.items.map((item) => ({ quantity: item.quantity ?? 1, unitName: item.unitName ?? item.unit ?? null }))) }]
        : []),
      ...(hasSalePrice
        ? [{ label: "قيمة الطلب", value: `${fmt(d.salePrice!)} د.ع` }]
        : []),
      ...(hasDeposit && depositDec.gt(0)
        ? [
            {
              label: isFullyPrepaid ? "مدفوع مسبقاً بالكامل" : "العربون",
              value: `${fmt(d.deposit!)} د.ع`,
            },
          ]
        : []),
      ...(d.feeCollection === "SHOP"
        ? [
            {
              label: "أجرة التوصيل على العميل",
              value: "مجاناً (على المكتبة)",
            },
          ]
        : [
            {
              label: `أجرة التوصيل — ${feeExplanation}`,
              value: hasFee
                ? feeDec.gt(0)
                  ? `${fmt(feeDec.toFixed(2))} د.ع`
                  : "مجاناً"
                : "غير متاحة تاريخياً",
            },
          ]),
      {
        label:
          isFullyPrepaid && courierFee
            ? "المطلوب تحصيله عند الاستلام (أجرة التوصيل فقط)"
            : "المطلوب تحصيله عند الاستلام",
        value: totalAtDoorKnown
          ? `${fmt(totalAtDoor)} د.ع`
          : "غير متاح تاريخياً",
      },
    ],
    footer: aftercare
      ? "لا يطالب العميل بأي مبلغ — أجرة الإعادة على المكتبة\nتوقيع المندوب: ____________  توقيع العميل: ____________"
      : "توقيع واستلام المندوب: ____________  توقيع العميل: ____________\nيرجى التأكد من محتويات الطرد ومطابقة المبلغ قبل الاستلام",
    barcodeSet: {
      barcode128: d.consignmentNumber,
      qrPayload: d.qrUrl?.trim() ?? "",
      displayLabel: `إرسالية: ${d.consignmentNumber}\n${sourceLabel}`,
    },
  };
}

export function printDeliveryDispatchSlip(d: DispatchSlipData, options?: PrintWindowOptions): Promise<boolean> {
  return printDeliveryDispatchSlipAsync(d, options)
    .then((result) => {
      const ok = typeof result === "boolean" ? result : result.ok;
      if (!ok) {
        notify.err("تعذّر فتح نافذة طباعة بوليصة التوصيل — تحقق من السماح بالنوافذ المنبثقة.");
      }
      return ok;
    })
    .catch((error) => {
      console.warn("[dispatch-slip] فشل الطباعة:", error);
      notify.err("تعذّر طباعة بوليصة التوصيل.");
      return false;
    });
}

export function printDeliveryDispatchSlipAsync(
  d: DispatchSlipData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildDeliveryDispatchSlipDoc(d), options);
}
