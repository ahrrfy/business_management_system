/**
 * إيصال تسوية كشف شركة توصيل حراري (80mm)
 * يُطبع عند توريد نقد كشف شركة التوصيل لإثبات المبالغ المسددة، الاستقطاعات، والصافي المورّد للدرج.
 */
import Decimal from "decimal.js";
import { D } from "@/lib/money";
import {
  formatCashContainerLabelAr,
  formatPaymentMethodLabelAr,
  summarizeTenderLegs,
  type TenderBreakdownLeg,
} from "@shared/tenderBreakdown";
import { CO, fmt } from "./brand";
import {
  printDoc,
  type PrintDoc,
  type PrintResult,
  type PrintWindowOptions,
} from "./print";
import { notify } from "../notify";
import {
  createDeliveryDocumentSnapshot,
  deliveryDocumentAuditLines,
  type DeliveryDocumentAudit,
} from "./deliveryDocumentSnapshot";

export interface CompanyStatementLinePrintRow {
  readonly reference: string;
  readonly customerName?: string | null;
  readonly codAmount: string;
  readonly feeAmount?: string | null;
  readonly isFreeDelivery?: boolean;
}

export interface CompanyStatementReceiptData extends DeliveryDocumentAudit {
  companyName: string;
  statementNumber: string;
  remittanceNumber: string | null;
  deliveriesConfirmed: number;
  /** Count of the committed request's selected consignments, independent of replay's new-confirmation count. */
  statementConsignmentCount?: number;
  collectedTotal: string;
  /** مقاصة أجور توصيل على المكتبة (SHOP) أو مدفوعة مسبقاً بالبطاقة (COUNTER). */
  feesTotal?: string | null;
  /** استقطاعات/فروقات إضافية فوق أجور الشحنات المحتسبة. */
  extraDeductionsTotal?: string | null;
  deductionsTotal?: string | null;
  /** أجور متبقية لذمة الشركة (عند الاستقطاع الجزئي أو كشف COD=0 / صافي سالب). */
  remainingFeeDueToCompany?: string | null;
  /** مبلغ فرق الأجور المصروف فوراً نقداً من درج الوردية المفتوحة لجهة التوصيل. */
  feeTopupPaid?: string | null;
  /** تفاصيل أسطر الكشف شاملة طرود التوصيل المجاني (COD=0). */
  lines?: readonly CompanyStatementLinePrintRow[];
  netRemitted: string;
  cashRemitted?: string | null;
  cardRemitted?: string | null;
  cardReference?: string | null;
  paymentMethod?: string | null;
  cashBucket?: "DRAWER" | "TREASURY" | string | null;
  shiftId?: number | string | null;
  shiftUserName?: string | null;
  payments?: readonly TenderBreakdownLeg[];
  remainingOpenCount?: number;
  remainingOpenAmount?: string;
  settledAt?: Date | string | null;
  notes?: string | null;
  qrPayload?: string | null;
}

function statementAuditLines(
  d: CompanyStatementReceiptData,
  now: Date,
): string[] {
  const eventAt = d.settledAt ?? d.eventAt;
  const snapshot = createDeliveryDocumentSnapshot({
    documentType: "REMITTANCE_RECEIPT",
    payload: d,
    audit: { eventAt, printedAt: d.printedAt, copy: d.copy },
    now,
  });
  return [
    ...(!eventAt ? ["تاريخ التسوية: غير متاح في السجل"] : []),
    ...deliveryDocumentAuditLines("تاريخ التسوية", snapshot),
  ];
}

export function buildCompanyStatementReceiptDoc(
  d: CompanyStatementReceiptData,
  now = new Date(),
): PrintDoc {
  const collectedD = D(d.collectedTotal || 0);
  const netD = D(d.netRemitted || 0);
  const explicitFeesD = d.feesTotal != null ? Decimal.max(0, D(d.feesTotal || 0)) : D(0);
  const explicitDeductionsD =
    d.deductionsTotal != null ? Decimal.max(0, D(d.deductionsTotal || 0)) : null;

  let feesD = explicitFeesD;
  let deductionsD: Decimal;
  if (d.extraDeductionsTotal != null) {
    deductionsD = Decimal.max(0, D(d.extraDeductionsTotal || 0));
  } else if (explicitDeductionsD != null) {
    if (
      feesD.gt(0) &&
      !collectedD.minus(feesD).minus(explicitDeductionsD).eq(netD) &&
      collectedD.minus(explicitDeductionsD).eq(netD) &&
      explicitDeductionsD.gte(feesD)
    ) {
      deductionsD = explicitDeductionsD.minus(feesD);
    } else {
      deductionsD = explicitDeductionsD;
    }
  } else {
    deductionsD = Decimal.max(0, collectedD.minus(netD).minus(feesD));
  }
  const remainingFeeDueD =
    d.remainingFeeDueToCompany != null
      ? Decimal.max(0, D(d.remainingFeeDueToCompany || 0))
      : D(0);
  const feeTopupPaidD =
    d.feeTopupPaid != null ? Decimal.max(0, D(d.feeTopupPaid || 0)) : D(0);

  const hasLegs = Boolean(d.payments && d.payments.length > 0);
  const legSummary = hasLegs ? summarizeTenderLegs(d.payments) : null;
  let cashD: Decimal;
  let cardD: Decimal;
  let cardRefs: string[] = [];
  let effectiveMethod: string;

  if (legSummary && D(legSummary.grandTotal).gt(0)) {
    cashD = D(legSummary.cashTotal);
    cardD = D(legSummary.cardTotal).plus(D(legSummary.otherNonCashTotal));
    cardRefs = legSummary.cardReferences;
    effectiveMethod = legSummary.effectiveMethod;
  } else if (d.cashRemitted != null || d.cardRemitted != null) {
    cardD = Decimal.max(0, D(d.cardRemitted ?? 0));
    cashD =
      d.cashRemitted != null
        ? Decimal.max(0, D(d.cashRemitted))
        : Decimal.max(0, netD.minus(cardD));
    if (d.cardReference?.trim()) cardRefs = [d.cardReference.trim()];
    effectiveMethod =
      cashD.gt(0) && cardD.gt(0) ? "MIXED" : cardD.gt(0) ? "CARD" : "CASH";
  } else if ((d.paymentMethod ?? "").trim().toUpperCase() === "CARD") {
    cashD = D(0);
    cardD = netD;
    if (d.cardReference?.trim()) cardRefs = [d.cardReference.trim()];
    effectiveMethod = "CARD";
  } else {
    cashD = netD;
    cardD = D(0);
    effectiveMethod = d.paymentMethod?.trim() || "CASH";
  }

  const cashLeg = d.payments?.find(
    (leg) => (leg.method ?? "").trim().toUpperCase() === "CASH" && D(leg.amount ?? 0).gt(0),
  );
  const cashContainer = formatCashContainerLabelAr({
    cashBucket: cashLeg?.cashBucket ?? d.cashBucket,
    shiftId: cashLeg?.shiftId ?? d.shiftId,
    shiftUserName: cashLeg?.shiftUserName ?? d.shiftUserName,
  });
  const showTenderMeta =
    hasLegs ||
    d.paymentMethod != null ||
    d.cashRemitted != null ||
    d.cardRemitted != null ||
    d.cashBucket != null;

  const isZeroInboundSettlement = netD.isZero() && cashD.isZero() && cardD.isZero();
  const tenderMethodLabelAr = isZeroInboundSettlement
    ? feeTopupPaidD.gt(0)
      ? "صرف نقدي من الدرج لجهة التوصيل"
      : "تسوية كشف بدون قبض نقدي"
    : formatPaymentMethodLabelAr(effectiveMethod);

  const meta = [
    `شركة التوصيل: ${d.companyName}`,
    `رقم كشف الشركة: ${d.statementNumber}`,
    ...(d.remittanceNumber ? [`رقم سند التوريد: ${d.remittanceNumber}`] : []),
    ...(showTenderMeta ? [`طريقة السداد: ${tenderMethodLabelAr}`] : []),
    ...(cashD.gt(0) && cashContainer ? [`وجهة النقد: ${cashContainer}`] : []),
    ...(cardRefs.length > 0 ? [`مرجع البطاقة: #${cardRefs.join("، ")}`] : []),
    ...statementAuditLines(d, now),
    d.statementConsignmentCount != null
      ? `عدد إرساليات الكشف: ${d.statementConsignmentCount}`
      : `تسليمات أثبتتها المعاملة: ${d.deliveriesConfirmed}`,
    ...(d.remainingOpenCount != null && d.remainingOpenCount > 0
      ? [
          `الطرود المتبقية: ${d.remainingOpenCount} طرد${d.remainingOpenAmount ? ` (${fmt(D(d.remainingOpenAmount).toFixed(2))} د.ع)` : ""}`,
        ]
      : []),
    ...(d.notes ? [`ملاحظات: ${d.notes}`] : []),
  ];

  const totals: NonNullable<PrintDoc["totals"]> = [
    { label: "إجمالي التحصيل عند الاستلام", value: `${fmt(collectedD.toFixed(2))} د.ع` },
    ...(feesD.gt(0)
      ? [
          {
            label: "أجور الشحنات المحتسبة (مقاصة أجور توصيل على المكتبة / مدفوعة مسبقاً)",
            value: `- ${fmt(feesD.toFixed(2))} د.ع`,
          },
        ]
      : []),
    ...(deductionsD.gt(0) || (feesD.isZero() && remainingFeeDueD.isZero())
      ? [
          {
            label: "استقطاعات/فروقات إضافية (أجور/عمولات الشركة)",
            value: `- ${fmt(deductionsD.toFixed(2))} د.ع`,
          },
        ]
      : []),
    ...(feeTopupPaidD.gt(0)
      ? [
          {
            label: "المصروف نقداً من الدرج لجهة التوصيل",
            value: `${fmt(feeTopupPaidD.toFixed(2))} د.ع`,
          },
        ]
      : []),
    ...(remainingFeeDueD.gt(0)
      ? [
          {
            label: "أجور متبقية لذمة الشركة",
            value: `${fmt(remainingFeeDueD.toFixed(2))} د.ع`,
          },
        ]
      : []),
  ];

  const cashTargetNoun =
    (cashLeg?.cashBucket ?? d.cashBucket) === "TREASURY" ? "للخزينة" : "للدرج";
  if (cardD.gt(0) && cashD.isZero()) {
    totals.push(
      { label: `النقد الفعلي الداخل ${cashTargetNoun}`, value: "0 د.ع" },
      {
        label: cardRefs.length
          ? `المسدّد بالبطاقة (مرجع #${cardRefs.join("، ")})`
          : "المسدّد بالبطاقة",
        value: `${fmt(cardD.toFixed(2))} د.ع`,
        emphasize: true,
      },
    );
  } else if (cardD.gt(0) && cashD.gt(0)) {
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
      {
        label: "صافي تسوية الكشف المستلم",
        value: `${fmt(netD.toFixed(2))} د.ع`,
        emphasize: true,
      },
    );
  } else {
    totals.push({
      label:
        (cashLeg?.cashBucket ?? d.cashBucket) === "TREASURY"
          ? "صافي النقد المورّد للخزينة"
          : "صافي النقد المورّد للدرج",
      value: `${fmt(netD.toFixed(2))} د.ع`,
      emphasize: true,
    });
  }

  const qrPayload = d.qrPayload?.trim() ?? "";
  const detailLines = d.lines ?? [];

  return {
    kind: "zreport",
    title: "إيصال تسوية كشف شركة توصيل",
    subtitle: `${CO.name} — ${d.companyName}`,
    meta,
    ...(detailLines.length > 0
      ? {
          columns: ["الإرسالية / البيان", "التحصيل والأجرة"],
          itemBlocks: detailLines.map((line) => {
            const lineCod = D(line.codAmount || 0);
            const lineFee = D(line.feeAmount || 0);
            return {
              name: [line.reference, line.customerName || null]
                .filter(Boolean)
                .join(" · "),
              quantityPrice: line.isFreeDelivery
                ? "توصيل مجاني (على المكتبة)"
                : lineFee.gt(0)
                  ? `أجرة مستحقة للجهة ${fmt(lineFee.toFixed(2))} د.ع`
                  : "تحصيل كشف",
              total: [
                `تحصيل ${fmt(lineCod.toFixed(2))}`,
                ...(lineFee.gt(0) ? [`أجرة ${fmt(lineFee.toFixed(2))}`] : []),
              ].join("\n"),
            };
          }),
        }
      : {}),
    totals,
    footer:
      "توقيع الكاشير: ____________  توقيع ممثل الشركة: ____________\nسند تسوية مالي موثق — مكتبة ومطبعة العربية",
    barcodeSet: {
      barcode128: d.statementNumber,
      qrPayload,
      displayLabel: `تسوية شركة: ${d.companyName} · كشف ${d.statementNumber}`,
    },
  };
}

/**
 * طباعة إيصال تسوية كشف شركة التوصيل الحراري بالأولوية المتدرجة الصامتة:
 *  ١) جسر الخادم الحراري الصامت (حين يكون مفعّلاً ومضبوطاً)
 *  ٢) WebUSB لطابعة الإيصالات الحرارية المتصلة عبر Zadig WinUSB (ربط تلقائي صامت)
 *  ٣) نافذة حوار المتصفح (بديل أخير إن تعذّرت النواقل الصامتة)
 * الغلاف القديم يعيد وعد النتيجة الفعلية، ولا يعتبر بدء الإرسال نجاحاً للطباعة.
 */
export async function printCompanyStatementReceipt(
  d: CompanyStatementReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  try {
    const result = await printCompanyStatementReceiptAsync(d, options);
    if (!result.ok)
      notify.err(
        "حُجبت نافذة الطباعة؛ أعد طباعة الكشف المحفوظ دون تسجيل تسوية جديدة",
        "التسوية مثبتة؛ تعذرت الطباعة فقط",
      );
    return result;
  } catch (error) {
    notify.err(
      error,
      "التسوية مثبتة؛ تعذرت الطباعة فقط. أعد طباعة الكشف المحفوظ",
    );
    throw error;
  }
}

export async function printCompanyStatementReceiptAsync(
  d: CompanyStatementReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  const doc = buildCompanyStatementReceiptDoc(d);
  return printDoc(doc, options);
}
