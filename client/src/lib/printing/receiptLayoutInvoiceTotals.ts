import { D } from "@/lib/money";
import {
  resolvePrintedExtraChargesTotals,
  type InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import { BRAND as B } from "./brand";
import { totalsBox } from "./docHtml";
import {
  invoicePrintAmounts,
  type InvoicePrintAmountsInput,
} from "./receiptLayoutInvoiceAmounts";

export interface InvoiceTotalsPrintInput extends InvoicePrintAmountsInput {
  subtotal: string | number;
  discountAmount?: string | number | null;
  taxAmount?: string | number | null;
  taxRate?: number | null;
  cashRounding?: string | number | null;
  cashRoundingAdjustment?: string | number | null;
  heldDeliveryFee?: string | number | null;
  deliveryFee?: string | number | null;
  deliveryFree?: boolean | null;
  deliveryWaivedAmount?: string | number | null;
  courierDelivery?: {
    partyName: string;
    fee: string | number;
    feeCollection: "COURIER" | "COUNTER" | "SHOP";
  } | null;
  paymentLegs?: ReadonlyArray<{ method: string; amount: string | number }> | null;
  extraCharges?: InvoiceExtraChargesSummary | null;
}
type MoneyFormat = (value: string | number | null | undefined) => string;
type TaxLabel = (
  amount: string | number | null | undefined,
  rate: number | null | undefined,
  subtotal: string | number,
  discount: string | number | null | undefined,
) => string;

export function salesInvoiceTotals(
  data: InvoiceTotalsPrintInput,
  money: MoneyFormat,
  taxLabel: TaxLabel,
): string {
  const facts = invoicePrintAmounts(data);
  const extra = resolvePrintedExtraChargesTotals({
    goodsTotal: data.total,
    goodsCurrentTotal: facts.currentTotal,
    goodsPaid: data.paidAmount,
    goodsRemaining: facts.remainingAmount,
    courierGoodsDue: facts.courierGoodsDue,
    paymentMode: data.paymentMode,
    collectCreditOnDelivery: data.collectCreditOnDelivery,
    isDead: facts.dead,
    extraCharges: data.extraCharges,
  });
  const remaining = D(extra.combinedRemaining);
  const courierGoodsDue = D(extra.combinedCourierDue);
  const isPureCredit =
    data.paymentMode === "CREDIT" && data.collectCreditOnDelivery !== true;
  const creditDue =
    !facts.dead && isPureCredit ? D(extra.combinedRemaining) : D(0);
  const hasCredit = creditDue.gt(0);
  const returned = D(facts.returnedTotal);
  const extraRefunded = D(extra.extraRefunded);
  const after = facts.balanceAfter == null ? null : D(facts.balanceAfter);
  const courier = data.courierDelivery;
  const effectiveFeeCollection =
    courier && data.deliveryFree && courier.feeCollection === "COURIER"
      ? "SHOP"
      : courier?.feeCollection;
  const fee = D(courier?.fee ?? 0);
  const cashRoundD = D(data.cashRounding ?? data.cashRoundingAdjustment ?? 0);
  const hasUpfrontPayment =
    D(extra.combinedPaid ?? 0).gt(0) ||
    Boolean(data.paymentLegs && data.paymentLegs.length > 0);
  const heldOrCounterFeeD = !facts.dead
    ? data.heldDeliveryFee !== undefined && data.heldDeliveryFee !== null
      ? D(data.heldDeliveryFee).clamp(0, Infinity)
      : data.heldDeliveryFee === undefined &&
          hasUpfrontPayment &&
          courier?.feeCollection === "COUNTER"
        ? D(courier.fee ?? 0)
            .minus(D(data.deliveryWaivedAmount ?? 0))
            .clamp(0, Infinity)
        : D(0)
    : D(0);
  const totalCollectedWithDeliveryD =
    heldOrCounterFeeD.gt(0)
      ? D(extra.combinedPaid ?? 0).plus(heldOrCounterFeeD)
      : null;
  const hasGoodsRevision =
    returned.gt(0) || !D(facts.currentTotal).eq(D(data.total));
  const returnedLines =
    hasGoodsRevision || extraRefunded.gt(0)
      ? [
          ...(hasGoodsRevision
            ? [
                {
                  label: "المرتجع",
                  value: money(facts.returnedTotal),
                  color: B.orange,
                },
              ]
            : []),
          ...(extraRefunded.gt(0)
            ? [
                {
                  label: "مسترد الأجور الإضافية",
                  value: money(extra.extraRefunded),
                  color: B.orange,
                },
              ]
            : []),
          {
            label: "القيمة الحالية للفاتورة",
            value: money(extra.combinedCurrentTotal),
          },
        ]
      : [];

  const postGrandLines = [
    ...(D(data.deliveryFee ?? 0).isZero() &&
    data.deliveryFree &&
    !(courier && (fee.gt(0) || effectiveFeeCollection === "SHOP") && effectiveFeeCollection === "SHOP")
      ? [
          {
            label: "التوصيل (عرض ترويجي)",
            value: D(data.deliveryWaivedAmount ?? 0).gt(0)
              ? `مجاناً - وفّرت ${money(data.deliveryWaivedAmount)}`
              : "مجاناً (على حساب المكتبة)",
            color: B.green,
          },
        ]
      : []),
    ...(courier && (fee.gt(0) || effectiveFeeCollection === "SHOP") && D(data.deliveryFee ?? 0).isZero()
      ? [
          data.deliveryFree && effectiveFeeCollection === "SHOP"
            ? {
                label: `أجرة التوصيل${facts.dead ? "" : ` (${courier.partyName} — على المكتبة / هدية عرض ترويجي)`}`,
                value: D(data.deliveryWaivedAmount ?? 0).gt(0)
                  ? `مجاناً - وفّرت ${money(data.deliveryWaivedAmount)}`
                  : "مجاناً (على حساب المكتبة)",
                color: B.green,
              }
            : effectiveFeeCollection === "SHOP"
              ? {
                  label: `أجرة التوصيل${facts.dead ? "" : ` (${courier.partyName ? `${courier.partyName} — ` : ""}على المكتبة)`}`,
                  value: "مجاناً (تتحمّلها المكتبة)",
                  color: B.green,
                }
              : {
                  label: `أجرة التوصيل${facts.dead ? "" : ` (${effectiveFeeCollection === "COUNTER" ? "مقبوضة في الاستقبال" : `يقبضها ${courier.partyName} من الزبون`})`}`,
                  value: money(courier.fee),
                  sign: "+" as const,
                  color: B.orange,
                },
          ...(facts.dead
            ? []
            : effectiveFeeCollection === "COURIER"
              ? courierGoodsDue.isZero()
                ? [
                    {
                      label:
                        hasCredit
                          ? "المطلوب عند الاستلام (أجرة التوصيل فقط)"
                          : "المطلوب من الزبون (أجرة التوصيل فقط — البضاعة مدفوعة مسبقاً)",
                      value: money(courier.fee),
                    },
                  ]
                : [
                    {
                      label: "المجموع النهائي (يدفعه الزبون شاملاً التوصيل)",
                      value: money(courierGoodsDue.plus(fee).toFixed(2)),
                    },
                  ]
              : courierGoodsDue.gt(0)
                ? [
                    {
                      label: "المطلوب من الزبون (متبقي الفاتورة)",
                      value: money(extra.combinedCourierDue),
                    },
                  ]
                : [
                    {
                      label: hasCredit ? "المطلوب عند الاستلام" : "المطلوب من الزبون",
                      value: hasCredit ? "0 د.ع" : "0 د.ع (مدفوع بالكامل)",
                    },
                  ]),
          ...(hasCredit
            ? [{ label: "رصيد البضاعة آجل؛ لا يحصله المندوب", value: money(creditDue.toFixed(2)) }]
            : []),
        ]
      : []),
    ...(totalCollectedWithDeliveryD
      ? [
          {
            label: "أجرة التوصيل (مدفوعة الآن للمندوب)",
            value: money(heldOrCounterFeeD.toFixed(2)),
          },
          {
            label: "إجمالي المقبوض من العميل (شاملاً التوصيل)",
            value: money(totalCollectedWithDeliveryD.toFixed(2)),
            color: B.green,
          },
        ]
      : []),
  ];

  return totalsBox({
    lines: [
      { label: "المجموع الفرعي", value: money(data.subtotal) },
      ...(D(data.discountAmount ?? 0).gt(0)
        ? [
            {
              label: "الخصم",
              value: money(data.discountAmount),
              color: B.orange,
              sign: "−" as const,
            },
          ]
        : []),
      ...(D(data.taxAmount ?? 0).gt(0)
        ? [
            {
              label: taxLabel(
                data.taxAmount,
                data.taxRate,
                data.subtotal,
                data.discountAmount,
              ),
              value: money(data.taxAmount),
              sign: "+" as const,
            },
          ]
        : []),
      ...(!cashRoundD.isZero()
        ? [
            {
              label: "تقريب نقدي",
              value: money(cashRoundD.abs().toFixed(2)),
              sign: cashRoundD.gt(0) ? ("+" as const) : ("−" as const),
            },
          ]
        : []),
      ...(extra.hasExtraCharges && data.extraCharges
        ? data.extraCharges.lines.map((line) => ({
            label: `أجور إضافية — ${line.description}`,
            value: money(line.amount),
            sign: "+" as const,
          }))
        : []),
      ...returnedLines,
      ...(D(data.deliveryFee ?? 0).gt(0)
        ? [
            {
              label: "أجرة التوصيل",
              value: money(data.deliveryFee),
              sign: "+" as const,
            },
          ]
        : []),
    ],
    grandTotal: {
      label: returnedLines.length
        ? "إجمالي الفاتورة الأصلي"
        : "الإجمالي المستحق",
      value: money(extra.combinedTotal),
    },
    paid:
      data.paidAmount != null || extra.hasExtraCharges
        ? { label: "المدفوع", value: money(extra.combinedPaid) }
        : null,
    remaining: remaining.gt(0)
      ? { label: hasCredit ? "المتبقّي (حساب آجل)" : "المتبقّي", value: money(extra.combinedRemaining) }
      : null,
    postGrandLines,
    balance: after
      ? {
          beforeLabel: "الرصيد السابق",
          before: money(facts.balanceBefore ?? 0),
          afterLabel: "الرصيد النهائي (الحساب الكلي)",
          after: money(after.abs().toFixed(2)),
          direction: after.abs().lt("0.01")
            ? "خالص"
            : after.gt(0)
              ? "لنا"
              : "علينا",
          directionColor: B.alert,
        }
      : null,
  });
}
