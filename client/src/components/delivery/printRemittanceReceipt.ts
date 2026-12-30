import Decimal from "decimal.js";
import { D, fmt, round2 } from "@/lib/money";
import {
  formatCashContainerLabelAr,
  formatPaymentMethodLabelAr,
  summarizeTenderLegs,
  type TenderBreakdownLeg,
} from "@shared/tenderBreakdown";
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
  readonly companyStatementNumber?: string | null;
  readonly isReversed?: boolean | null;
  readonly collectedTotal: string;
  readonly feesTotal: string;
  readonly deductionsTotal?: string | null;
  readonly feeTopupPaid?: string | null;
  readonly netRemitted: string;
  readonly shortfallTotal: string;
  readonly courierCommissionAmount?: string | null;
  readonly cashReceived?: string | null;
  readonly cashRemitted?: string | null;
  readonly cardRemitted?: string | null;
  readonly cardReference?: string | null;
  readonly payments?: readonly TenderBreakdownLeg[];
  readonly receivedAt?: Date | string | null;
  readonly branchName?: string | null;
  readonly branchId?: number | null;
  readonly shiftId?: number | null;
  readonly shiftUserName?: string | null;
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

  const netD = D(r.netRemitted || 0);
  const shortfallD = D(r.shortfallTotal || 0);
  const hasLegs = Boolean(r.payments && r.payments.length > 0);
  const legSummary = hasLegs ? summarizeTenderLegs(r.payments) : null;
  let cashD: Decimal;
  let cardD: Decimal;
  let cardRefs: string[] = [];
  let effectiveMethod: string | null = r.paymentMethod ?? null;

  if (legSummary && D(legSummary.grandTotal).gt(0)) {
    cashD = D(legSummary.cashTotal);
    cardD = D(legSummary.cardTotal).plus(D(legSummary.otherNonCashTotal));
    cardRefs = legSummary.cardReferences;
    effectiveMethod = legSummary.effectiveMethod;
  } else if (r.cashRemitted != null || r.cardRemitted != null) {
    cardD = Decimal.max(0, D(r.cardRemitted ?? 0));
    cashD =
      r.cashRemitted != null
        ? Decimal.max(0, D(r.cashRemitted))
        : r.cashReceived != null
          ? Decimal.max(0, D(r.cashReceived))
          : Decimal.max(0, netD.minus(cardD));
    if (r.cardReference?.trim()) cardRefs = [r.cardReference.trim()];
    effectiveMethod =
      cashD.gt(0) && cardD.gt(0) ? "MIXED" : cardD.gt(0) ? "CARD" : "CASH";
  } else if ((r.paymentMethod ?? "").trim().toUpperCase() === "CARD") {
    cashD = D(0);
    cardD = netD;
    if (r.cardReference?.trim()) cardRefs = [r.cardReference.trim()];
    effectiveMethod = "CARD";
  } else if (r.cashReceived != null && netD.gt(0)) {
    cashD = Decimal.min(netD, Decimal.max(0, round2(D(r.cashReceived))));
    cardD = Decimal.max(0, round2(netD.minus(cashD)));
    if (r.cardReference?.trim()) cardRefs = [r.cardReference.trim()];
    if (!effectiveMethod || effectiveMethod.trim() === "") {
      effectiveMethod =
        cashD.gt(0) && cardD.gt(0) ? "MIXED" : cardD.gt(0) ? "CARD" : "CASH";
    } else if (cardD.gt(0) && effectiveMethod.trim().toUpperCase() === "CASH") {
      effectiveMethod = cashD.gt(0) ? "MIXED" : "CARD";
    }
  } else {
    cashD = D(r.cashReceived ?? r.netRemitted ?? 0);
    cardD = D(0);
  }

  const cashLeg = r.payments?.find(
    (leg) => (leg.method ?? "").trim().toUpperCase() === "CASH" && D(leg.amount ?? 0).gt(0),
  );
  const effectiveBucket = cashLeg?.cashBucket ?? r.cashBucket;
  const cashContainerLabel = formatCashContainerLabelAr({
    cashBucket: effectiveBucket,
    shiftId: cashLeg?.shiftId ?? r.shiftId,
    shiftUserName:
      cashLeg?.shiftUserName ??
      r.shiftUserName ??
      r.cashierName ??
      r.receivedByName,
  });
  const feeTopupPaidD =
    r.feeTopupPaid != null ? Decimal.max(0, D(r.feeTopupPaid || 0)) : D(0);
  const isZeroInboundSettlement =
    netD.isZero() && cashD.isZero() && cardD.isZero();
  const methodLabelAr = isZeroInboundSettlement
    ? feeTopupPaidD.gt(0)
      ? "صرف نقدي من الدرج لجهة التوصيل"
      : "تسوية كشف بدون قبض نقدي"
    : effectiveMethod
      ? formatPaymentMethodLabelAr(effectiveMethod)
      : null;
  const cashTargetNoun = effectiveBucket === "TREASURY" ? "للخزينة" : "للدرج";

  const totals: NonNullable<PrintDoc["totals"]> = [
    {
      label: "إجمالي تحصيل العميل المسوّى",
      value: `${fmt(D(r.collectedTotal || 0).toFixed(2))} د.ع`,
    },
    {
      label: "استقطاع أجور توصيل على المكتبة (مستحق الجهة)",
      value: `${fmt(D(r.feesTotal || 0).toFixed(2))} د.ع`,
    },
  ];
  const extraDeductionsD =
    r.deductionsTotal != null ? Decimal.max(0, D(r.deductionsTotal || 0)) : D(0);
  if (extraDeductionsD.gt(0)) {
    totals.push({
      label: "استقطاعات إضافية في الكشف",
      value: `${fmt(extraDeductionsD.toFixed(2))} د.ع`,
    });
  }
  if (feeTopupPaidD.gt(0)) {
    totals.push({
      label: "المصروف نقداً من الدرج لتغطية فرق الأجور",
      value: `${fmt(feeTopupPaidD.toFixed(2))} د.ع`,
    });
  }
  if (r.courierCommissionAmount != null) {
    totals.push({
      label: "عمولة العقد المحسوبة",
      value: `${fmt(D(r.courierCommissionAmount || 0).toFixed(2))} د.ع`,
    });
  }
  if (cardD.gt(0)) {
    totals.push(
      {
        label: `النقد الفعلي الداخل ${cashTargetNoun}`,
        value: `${fmt(cashD.toFixed(2))} د.ع`,
      },
      {
        label: cardRefs.length
          ? `المسدّد بالبطاقة (مرجع #${cardRefs.join("، ")})`
          : "المسدّد بالبطاقة",
        value: `${fmt(cardD.toFixed(2))} د.ع`,
      },
    );
  } else {
    totals.push({
      label: `النقد الفعلي الداخل ${cashTargetNoun}`,
      value: `${fmt(cashD.toFixed(2))} د.ع`,
    });
  }
  totals.push({
    label: "صافي التوريد المستلم",
    value: `${fmt(netD.toFixed(2))} د.ع`,
    emphasize: true,
  });
  if (shortfallD.gt(0)) {
    totals.push({
      label: "عجز باقٍ في عهدة الجهة",
      value: `${fmt(shortfallD.toFixed(2))} د.ع`,
    });
  }

  const allocations = r.allocations ?? [];
  return {
    kind: "zreport",
    title: r.isReversed ? "إيصال توريد جهة التوصيل — معكوس" : "إيصال توريد جهة التوصيل",
    subtitle: r.remittanceNumber,
    meta: [
      `جهة التوصيل: ${partyName}`,
      r.companyStatementNumber ? `رقم كشف الشركة: ${r.companyStatementNumber}` : "",
      r.isReversed ? "حالة السند: معكوس (ملغى محاسبياً)" : "",
      r.branchName
        ? `الفرع: ${r.branchName}`
        : r.branchId != null
          ? `الفرع: #${r.branchId}`
          : "",
      r.shiftId != null ? `الوردية: #${r.shiftId}` : "",
      r.cashierName || r.receivedByName
        ? `الموظف المستلم: ${r.cashierName ?? r.receivedByName}`
        : "",
      methodLabelAr ? `طريقة الدفع: ${methodLabelAr}` : "",
      cashD.gt(0) && cashContainerLabel ? `وجهة النقد: ${cashContainerLabel}` : "",
      cardRefs.length > 0 ? `مرجع البطاقة: #${cardRefs.join("، ")}` : "",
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
                line.paymentMethod
                  ? `دفع ${formatPaymentMethodLabelAr(line.paymentMethod)}`
                  : null,
                line.feeOffset != null && D(line.feeOffset).gt(0)
                  ? `استقطاع أجرة على المكتبة ${fmt(D(line.feeOffset).toFixed(2))}`
                  : line.feeOffset != null
                    ? `أجرة ${fmt(D(line.feeOffset).toFixed(2))}`
                    : null,
              ]
                .filter(Boolean)
                .join(" · ") || "تخصيص مالي",
            total: [
              `مخصص ${fmt(D(line.grossApplied ?? 0).toFixed(2))}`,
              `نقد ${fmt(D(line.cashReceived ?? 0).toFixed(2))}`,
            ].join("\n"),
          })),
        }
      : {
          columns: ["بيان التوريد", "القيمة"],
          rows: [
            ["إجمالي التسوية", `${fmt(D(r.collectedTotal || 0).toFixed(2))} د.ع`],
            [`النقد الفعلي الداخل ${cashTargetNoun}`, `${fmt(cashD.toFixed(2))} د.ع`],
            ...(cardD.gt(0)
              ? [["المسدّد بالبطاقة", `${fmt(cardD.toFixed(2))} د.ع`]]
              : []),
            ["مستحق الجهة", `${fmt(D(r.feesTotal || 0).toFixed(2))} د.ع`],
            ...(shortfallD.gt(0)
              ? [["العجز", `${fmt(shortfallD.toFixed(2))} د.ع`]]
              : []),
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
      "هذا السند يثبت نقل عهدة التحصيل إلى المكتبة، ولا يمثل تحصيلاً جديداً من العميل.\nتوقيع جهة التوصيل: ____________  توقيع المستلم: ____________",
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
    ["أجرة التوصيل على المكتبة", `${fmt(D(v.deliveryFee || 0).toFixed(2))} د.ع`],
    ...(v.offsetAmount != null && D(v.offsetAmount).gt(0) && v.cashPaidAmount != null && D(v.cashPaidAmount).gt(0)
      ? [
          ["المستقطع من الذمة / التوريد", `${fmt(D(v.offsetAmount).toFixed(2))} د.ع`],
          ["المدفوع نقداً بسند صرف", `${fmt(D(v.cashPaidAmount).toFixed(2))} د.ع`],
        ]
      : []),
    ["المبلغ المسوّى الإجمالي", `${fmt(D(v.settledAmount || 0).toFixed(2))} د.ع`],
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
