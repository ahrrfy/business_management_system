import { fmt } from "@/lib/money";
import {
  printDoc,
  type PrintDoc,
  type PrintResult,
  type PrintWindowOptions,
} from "@/lib/printing/print";
import { notify } from "@/lib/notify";
import {
  createDeliveryDocumentSnapshot,
  deliveryDocumentAuditLines,
  type DeliveryDocumentAudit,
} from "@/lib/printing/deliveryDocumentSnapshot";

export interface RemittanceAllocationPrintRow {
  readonly consignmentNumber?: string | null;
  readonly invoiceNumber?: string | null;
  readonly orderNumber?: string | null;
  readonly recipientName?: string | null;
  readonly recipientPhone?: string | null;
  readonly grossApplied?: string | null;
  readonly feeOffset?: string | null;
  readonly cashReceived?: string | null;
  readonly paymentMethod?: string | null;
}

export interface RemittanceReceiptData extends DeliveryDocumentAudit {
  readonly remittanceNumber: string | null;
  readonly collectedTotal: string;
  readonly feesTotal: string;
  readonly netRemitted: string;
  readonly shortfallTotal: string;
  readonly courierCommissionAmount?: string | null;
  readonly cashReceived?: string | null;
  readonly receivedAt?: Date | string | null;
  readonly branchName?: string | null;
  readonly branchId?: number | null;
  readonly shiftId?: number | null;
  readonly cashierName?: string | null;
  readonly receivedByName?: string | null;
  readonly paymentMethod?: string | null;
  readonly cashBucket?: string | null;
  readonly allocations?: readonly RemittanceAllocationPrintRow[];
}

/** يبني إيصالاً من لقطة التوريد الممرّرة فقط؛ لا يعيد قراءة قيم حية عند إعادة الطباعة. */
export function buildRemittanceReceiptDoc(
  partyName: string,
  r: RemittanceReceiptData,
  now = new Date(),
): PrintDoc | null {
  if (!r.remittanceNumber) return null;
  const snapshot = createDeliveryDocumentSnapshot({
    documentType: "REMITTANCE_RECEIPT",
    payload: r,
    audit: {
      eventAt: r.receivedAt ?? r.eventAt,
      printedAt: r.printedAt,
      copy: r.copy,
    },
    now,
  });
  const actualCash = r.cashReceived ?? r.netRemitted;
  const totals: Array<{ label: string; value: string }> = [
    {
      label: "إجمالي تحصيل العميل المسوّى",
      value: `${fmt(r.collectedTotal)} د.ع`,
    },
    { label: "النقد المستلم فعلياً", value: `${fmt(actualCash)} د.ع` },
    {
      label: "استقطاع أجور توصيل على المكتبة (مستحق الجهة)",
      value: `${fmt(r.feesTotal)} د.ع`,
    },
  ];
  if (r.courierCommissionAmount != null) {
    totals.push({
      label: "عمولة العقد المحسوبة",
      value: `${fmt(r.courierCommissionAmount)} د.ع`,
    });
  }
  totals.push(
    { label: "صافي التوريد للمكتبة", value: `${fmt(r.netRemitted)} د.ع` },
    { label: "عجز باقٍ في عهدة الجهة", value: `${fmt(r.shortfallTotal)} د.ع` },
  );

  const allocations = r.allocations ?? [];
  return {
    kind: "zreport",
    title: "إيصال توريد جهة التوصيل",
    subtitle: r.remittanceNumber,
    meta: [
      `جهة التوصيل: ${partyName}`,
      r.branchName
        ? `الفرع: ${r.branchName}`
        : r.branchId != null
          ? `الفرع: #${r.branchId}`
          : "",
      r.shiftId != null ? `الوردية: #${r.shiftId}` : "",
      r.cashierName || r.receivedByName
        ? `الموظف المستلم: ${r.cashierName ?? r.receivedByName}`
        : "",
      r.paymentMethod ? `طريقة الدفع: ${r.paymentMethod}` : "",
      r.cashBucket ? `وجهة النقد: ${r.cashBucket}` : "",
      ...deliveryDocumentAuditLines("وقت التوريد", snapshot),
    ].filter(Boolean),
    ...(allocations.length > 0
      ? {
          columns: ["تخصيص الإرسالية", "المبالغ"],
          itemBlocks: allocations.map((line) => ({
            name: [
              line.consignmentNumber || "إرسالية بلا رقم",
              line.invoiceNumber
                ? `فاتورة ${line.invoiceNumber}`
                : line.orderNumber
                  ? `طلب ${line.orderNumber}`
                  : null,
              line.recipientName || null,
            ]
              .filter(Boolean)
              .join(" · "),
            quantityPrice:
              [
                line.recipientPhone ? `هاتف ${line.recipientPhone}` : null,
                line.paymentMethod ? `دفع ${line.paymentMethod}` : null,
                line.feeOffset != null && Number(line.feeOffset) > 0
                  ? `استقطاع أجرة على المكتبة ${fmt(line.feeOffset)}`
                  : line.feeOffset != null
                    ? `أجرة ${fmt(line.feeOffset)}`
                    : null,
              ]
                .filter(Boolean)
                .join(" · ") || "تخصيص مالي",
            total: [
              `مخصص ${fmt(line.grossApplied ?? "0")}`,
              `نقد ${fmt(line.cashReceived ?? "0")}`,
            ].join("\n"),
          })),
        }
      : {
          columns: ["بيان التوريد", "القيمة"],
          rows: [
            ["إجمالي التسوية", `${fmt(r.collectedTotal)} د.ع`],
            ["النقد المستلم", `${fmt(actualCash)} د.ع`],
            ["مستحق الجهة", `${fmt(r.feesTotal)} د.ع`],
            ["العجز", `${fmt(r.shortfallTotal)} د.ع`],
          ],
        }),
    totals,
    // لا QR: لا يوجد في التطبيق مسار تحقق عام مثبت لسند التوريد.
    barcodeSet: {
      qrPayload: "",
      barcode128: r.remittanceNumber,
      displayLabel: `سند توريد: ${r.remittanceNumber}\nجهة التوصيل: ${partyName}`,
    },
    footer:
      "هذا السند يثبت نقل عهدة النقد إلى المكتبة، ولا يمثل تحصيلاً جديداً من العميل.\nتوقيع جهة التوصيل: ____________  توقيع المستلم: ____________",
  };
}

export function printRemittanceReceipt(
  partyName: string,
  r: RemittanceReceiptData,
  options?: PrintWindowOptions,
): void {
  void printRemittanceReceiptAsync(partyName, r, options)
    .then((result) => {
      if (!result.ok)
        notify.err(
          "حُجبت نافذة الطباعة؛ أعد طباعة السند المحفوظ ولا تسجل التوريد مرة أخرى",
          "التوريد مثبت؛ تعذرت الطباعة فقط",
        );
    })
    .catch((error) => {
      notify.err(
        error,
        "التوريد مثبت؛ تعذرت الطباعة فقط. أعد طباعة السند المحفوظ",
      );
    });
}

export async function printRemittanceReceiptAsync(
  partyName: string,
  r: RemittanceReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  const doc = buildRemittanceReceiptDoc(partyName, r);
  if (!doc)
    throw new Error(
      "لا يوجد رقم سند توريد مثبت للطباعة؛ افتح السند الأصلي ثم أعد المحاولة",
    );
  return printDoc(doc, options);
}

export interface ShopFeeSettlementVoucherData extends DeliveryDocumentAudit {
  readonly consignmentNumber: string;
  readonly referenceNumber?: string | null;
  readonly recipientName?: string | null;
  readonly deliveryFee: string;
  readonly settledAmount: string;
  readonly offsetAmount?: string | null;
  readonly cashPaidAmount?: string | null;
  readonly settlementLabel: string;
  readonly voucherReference?: string | null;
  readonly partyBalanceBefore?: string | null;
  readonly partyBalanceAfter?: string | null;
  readonly actorName?: string | null;
  readonly settledAt?: Date | string | null;
  readonly branchId?: number | null;
}

export function buildShopFeeSettlementVoucherDoc(
  partyName: string,
  v: ShopFeeSettlementVoucherData,
  now = new Date(),
): PrintDoc {
  const refCode =
    v.voucherReference || `SHOP-FEE-${v.consignmentNumber}`;
  const snapshot = createDeliveryDocumentSnapshot({
    documentType: "SHOP_FEE_SETTLEMENT",
    payload: v,
    audit: {
      eventAt: v.settledAt ?? v.eventAt,
      printedAt: v.printedAt,
      copy: v.copy,
    },
    now,
  });
  const rows: string[][] = [
    ["الإرسالية", v.consignmentNumber],
    ...(v.referenceNumber ? [["المرجع / الفاتورة", v.referenceNumber]] : []),
    ...(v.recipientName ? [["المستلم", v.recipientName]] : []),
    ["طريقة التسوية", v.settlementLabel],
    ["أجرة التوصيل على المكتبة", `${fmt(v.deliveryFee)} د.ع`],
    ...(v.offsetAmount != null && Number(v.offsetAmount) > 0 && v.cashPaidAmount != null && Number(v.cashPaidAmount) > 0
      ? [
          ["المستقطع من الذمة / التوريد", `${fmt(v.offsetAmount)} د.ع`],
          ["المدفوع نقداً بسند صرف", `${fmt(v.cashPaidAmount)} د.ع`],
        ]
      : []),
    ["المبلغ المسوّى الإجمالي", `${fmt(v.settledAmount)} د.ع`],
    ...(v.partyBalanceBefore != null
      ? [["ذمة الجهة قبل الحركة", `${fmt(v.partyBalanceBefore)} د.ع`]]
      : []),
    ...(v.partyBalanceAfter != null
      ? [["ذمة الجهة بعد الحركة", `${fmt(v.partyBalanceAfter)} د.ع`]]
      : []),
  ];
  return {
    kind: "zreport",
    title: "سند تسوية أجرة توصيل على المكتبة",
    subtitle: refCode,
    meta: [
      `جهة التوصيل: ${partyName}`,
      v.branchId != null ? `الفرع: #${v.branchId}` : "",
      v.actorName ? `الموظف: ${v.actorName}` : "",
      ...deliveryDocumentAuditLines("وقت الحركة", snapshot),
    ].filter(Boolean),
    columns: ["البيان", "القيمة"],
    rows,
    totals: [
      {
        label: "أجرة التوصيل على حساب المكتبة",
        value: `${fmt(v.deliveryFee)} د.ع`,
      },
      {
        label: "صافي المسوّى لجهة التوصيل",
        value: `${fmt(v.settledAmount)} د.ع`,
      },
    ],
    barcodeSet: {
      qrPayload: "",
      barcode128: refCode,
      displayLabel: `تسوية أجرة على المكتبة: ${refCode}\nجهة التوصيل: ${partyName}`,
    },
    footer:
      "يثبت هذا السند تحمّل المكتبة لأجرة التوصيل واستقطاعها من ذمة/توريد جهة التوصيل أو سدادها لها.\nتوقيع جهة التوصيل: ____________  توقيع الموظف: ____________",
  };
}

export function printShopFeeSettlementVoucher(
  partyName: string,
  v: ShopFeeSettlementVoucherData,
  options?: PrintWindowOptions,
): void {
  const doc = buildShopFeeSettlementVoucherDoc(partyName, v);
  void printDoc(doc, options)
    .then((res) => {
      if (!res.ok) {
        notify.err("حُجبت نافذة الطباعة؛ اسمح بالنوافذ المنبثقة لإعادة طباعة سند التسوية.");
      }
    })
    .catch((err) => notify.err(err));
}
