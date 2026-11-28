/**
 * إيصال تسوية كشف شركة توصيل حراري (80mm)
 * يُطبع عند توريد نقد كشف شركة التوصيل لإثبات المبالغ المسددة، الاستقطاعات، والصافي المورّد للدرج.
 */
import { CO, esc, fmt, logoUrl } from "./brand";
import { wrapReceiptDoc } from "./docHtml";
import { code128Svg } from "./barcode";
import { qrCodeSvgSync } from "./qr";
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

export interface CompanyStatementReceiptData extends DeliveryDocumentAudit {
  companyName: string;
  statementNumber: string;
  remittanceNumber: string | null;
  deliveriesConfirmed: number;
  /** Count of the committed request's selected consignments, independent of replay's new-confirmation count. */
  statementConsignmentCount?: number;
  collectedTotal: string;
  deductionsTotal?: string | null;
  netRemitted: string;
  remainingOpenCount?: number;
  remainingOpenAmount?: string;
  settledAt?: Date | string | null;
  notes?: string | null;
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
  const collectedNum = Number(d.collectedTotal || 0);
  const deductionsNum = Number(d.deductionsTotal || 0);
  const netNum = Number(d.netRemitted || 0);

  const meta = [
    `شركة التوصيل: ${d.companyName}`,
    `رقم كشف الشركة: ${d.statementNumber}`,
    ...(d.remittanceNumber ? [`رقم سند التوريد: ${d.remittanceNumber}`] : []),
    ...statementAuditLines(d, now),
    d.statementConsignmentCount != null
      ? `عدد إرساليات الكشف: ${d.statementConsignmentCount}`
      : `تسليمات أثبتتها المعاملة: ${d.deliveriesConfirmed}`,
    ...(d.remainingOpenCount != null && d.remainingOpenCount > 0
      ? [
          `الطرود المتبقية: ${d.remainingOpenCount} طرد${d.remainingOpenAmount ? ` (${fmt(d.remainingOpenAmount)} د.ع)` : ""}`,
        ]
      : []),
    ...(d.notes ? [`ملاحظات: ${d.notes}`] : []),
  ];

  const totals = [
    { label: "إجمالي التحصيل (COD)", value: `${fmt(collectedNum)} د.ع` },
    {
      label: "استقطاعات الشركة (أجور/عمولات)",
      value: `- ${fmt(deductionsNum)} د.ع`,
    },
    { label: "صافي النقد المورّد للدرج", value: `${fmt(netNum)} د.ع` },
  ];

  const qrPayload = d.statementNumber
    ? `https://alarabiya.online/stmt/${encodeURIComponent(d.statementNumber)}`
    : `REMIT:${d.remittanceNumber ?? ""}`;

  return {
    kind: "zreport",
    title: "إيصال تسوية كشف شركة توصيل",
    subtitle: `${CO.name} — ${d.companyName}`,
    meta,
    totals,
    footer:
      "توقيع الكاشير: ____________  توقيع ممثل الشركة: ____________\nسند تسوية مالي موثق بنظام إدارة أعمال الرؤية العربية",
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
