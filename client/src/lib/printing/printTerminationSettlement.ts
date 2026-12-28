import { formatArabicMoneyWords } from "@shared/tafqit";
import { BRAND, CAIRO_FONT, CO, FONT_ORIGIN, esc, fmt, logoUrl, openPrintWindow, type PrintWindowOptions } from "./brand";
import { printDoc, type PrintDoc, type PrintResult } from "./print";
import { D, round2 } from "@/lib/money";

export interface TerminationAdvanceVoucherLine {
  id?: number;
  voucherNumber?: string | null;
  deductionMonth?: string | null;
  amount?: string;
  remainingAmount?: string;
  deductedAmount?: string;
  note?: string | null;
}

export interface TerminationSettlementPrintInput {
  id: number;
  employeeName: string;
  terminationType: string;
  lastDay: string;
  earnedGrossWages: string;
  wageReductions: string;
  advanceRecovery: string;
  advanceVouchers?: TerminationAdvanceVoucherLine[];
  penaltyRecovery?: string;
  commissionClawbackRecovery?: string;
  incomeTax: string;
  employeeSocialSecurity: string;
  employerSocialSecurity: string;
  leaveCompensation: string;
  noticeCompensation: string;
  eosBenefit: string;
  otherSettlement: string;
  otherSettlementLabel?: string | null;
  evidenceNote: string;
  remainingAdvanceAtRecognition: string;
  excessDebtHandling?: string | null;
  excessDebtWaivedAmount?: string | null;
  total: string;
  paymentMethod: string;
  status: string;
  reason?: string | null;
  snapshotHash?: string | null;
}

const amount = (value: string) => {
  const [whole, fraction] = round2(D(value || "0")).toFixed(2).split(".");
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction} د.ع`;
};

export function terminationSettlementHtml(
  input: TerminationSettlementPrintInput,
): string {
  const earnedNet = round2(
    D(input.earnedGrossWages)
      .minus(D(input.wageReductions))
      .minus(D(input.incomeTax))
      .minus(D(input.employeeSocialSecurity)),
  ).toFixed(2);
  const waivedAmt = round2(D(input.excessDebtWaivedAmount || "0"));
  const rows: Array<[string, string]> = [
    ["إجمالي الأجور المكتسبة حتى آخر يوم", input.earnedGrossWages],
    ["تخفيضات الأجر (تُخصم)", input.wageReductions],
    ["استرداد السلفة (يُخصم)", input.advanceRecovery],
    ...(D(input.penaltyRecovery || "0").gt(0)
      ? ([["استرداد العقوبات المعتمدة (يُخصم)", input.penaltyRecovery ?? "0"]] as Array<[string, string]>)
      : []),
    ...(D(input.commissionClawbackRecovery || "0").gt(0)
      ? ([["استرداد العمولات المستردة (يُخصم)", input.commissionClawbackRecovery ?? "0"]] as Array<[string, string]>)
      : []),
    ...(waivedAmt.gt(0)
      ? ([["إعفاء وشطب فائض مديونية الموظف بقرار المالك", waivedAmt.toFixed(2)]] as Array<[string, string]>)
      : []),
    [
      "رصيد السلفة بعد هذه التسوية — لقطة الاعتماد",
      input.remainingAdvanceAtRecognition,
    ],
    ["ضريبة الدخل (تُخصم)", input.incomeTax],
    ["حصة الموظف من الضمان (تُخصم)", input.employeeSocialSecurity],
    ["صافي الأجور المكتسبة قبل المقاصة", earnedNet],
    ["حصة الشركة من الضمان — مصروف مستقل", input.employerSocialSecurity],
    ["تعويض رصيد الإجازات", input.leaveCompensation],
    ["بدل الإشعار", input.noticeCompensation],
    ["مكافأة نهاية الخدمة", input.eosBenefit],
    [input.otherSettlementLabel?.trim() || "مستحق آخر مصنّف", input.otherSettlement],
  ];
  const rowsHtml = rows
    .map(
      ([label, value]) =>
        `<tr><td>${esc(label)}</td><td class="num">${esc(amount(value))}</td></tr>`,
    )
    .join("");
  const advanceVouchersHtml =
    input.advanceVouchers && input.advanceVouchers.length > 0
      ? `<div style="margin-top:10px">
          <div style="font-weight:800;color:${BRAND.green};margin-bottom:4px">تفصيل سندات السلف والقروض المشمولة بالتسوية:</div>
          <table>
            <thead>
              <tr>
                <th>رقم السند / السلفة</th>
                <th>شهر الاستقطاع</th>
                <th>قيمة السلفة</th>
                <th>المتبقي / المستقطع</th>
                <th>البيان</th>
              </tr>
            </thead>
            <tbody>
              ${input.advanceVouchers
                .map(
                  (a) =>
                    `<tr>
                      <td class="num">${esc(a.voucherNumber || (a.id != null ? `ADV-${a.id}` : "—"))}</td>
                      <td>${esc(a.deductionMonth || "—")}</td>
                      <td class="num">${esc(amount(a.amount || "0"))}</td>
                      <td class="num">${esc(amount(a.deductedAmount ?? a.remainingAmount ?? a.amount ?? "0"))}</td>
                      <td>${esc(a.note || "—")}</td>
                    </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>`
      : "";
  const totalWords = formatArabicMoneyWords(round2(D(input.total || "0")).toFixed(2));
  const excessDecisionNote =
    input.excessDebtHandling === "WRITE_OFF_WITH_WAIVER"
      ? `<div class="note"><b>معالجة فائض الذمة:</b> إعفاء وشطب محاسبي معتمد من المالك بمبلغ ${esc(amount(waivedAmt.toFixed(2)))}.</div>`
      : input.excessDebtHandling === "KEEP_AS_CLAIMABLE_RECEIVABLE"
        ? `<div class="note"><b>معالجة فائض الذمة:</b> إبقاء الرصيد المتبقي ذمة مالية قابلة للمطالبة والتحصيل اللاحق.</div>`
        : "";
  const draft = !input.snapshotHash;
  const documentState = draft
    ? `<div class="draft">مسودة غير معتمدة — لا تصلح سنداً للصرف</div>`
    : "";
  return `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8">
<title>بيان تسوية نهاية خدمة #${input.id}</title>${CAIRO_FONT}
<style>
*{box-sizing:border-box}body{margin:0;background:${BRAND.page};color:${BRAND.text};font-family:'Cairo',sans-serif;font-size:12px}.page{width:210mm;min-height:297mm;margin:auto;background:#fff;padding:13mm}.head{display:flex;align-items:center;gap:12px;border-bottom:2px solid ${BRAND.green};padding-bottom:9px}.head img{width:48px;height:48px;object-fit:contain}.company{font-size:16px;font-weight:800;color:${BRAND.green}}h1{text-align:center;font-size:18px;margin:12px 0 10px}.draft{border:2px solid #991b1b;color:#991b1b;text-align:center;font-weight:800;padding:6px;margin:0 0 10px}.meta{display:grid;grid-template-columns:1fr 1fr;gap:6px 20px;border:1px solid ${BRAND.border};padding:9px;margin-bottom:10px}.meta b{color:${BRAND.green}}table{width:100%;border-collapse:collapse}th,td{border:1px solid ${BRAND.borderDk};padding:6px 8px}th{background:${BRAND.greenPale}}.num{text-align:left;direction:ltr;font-weight:700}.total td{font-size:14px;font-weight:900;background:${BRAND.orangePale}}.tafqit{margin-top:8px;padding:7px 10px;border:1px solid ${BRAND.border};font-weight:700;background:#f8fafc}.note{margin-top:8px;border:1px solid ${BRAND.border};padding:8px}.disclosure{margin-top:8px;padding:8px;background:${BRAND.greenPale};border-right:3px solid ${BRAND.green};line-height:1.7}.release{margin-top:10px;padding:9px;border:1px solid ${BRAND.borderDk};background:#fffbeb;line-height:1.8;font-size:11px}.sign{display:grid;grid-template-columns:1fr 1fr 1.2fr;gap:24px;margin-top:28px}.sign div{border-top:1px solid #222;text-align:center;padding-top:6px;font-weight:700}.thumb{margin-top:6px;border:1px dashed #64748b;height:42px;display:flex;align-items:center;justify-content:center;font-size:10px;color:#64748b;font-weight:400}.footer{margin-top:16px;border-top:1px solid ${BRAND.border};padding-top:7px;text-align:center;color:${BRAND.textFaint};font-size:10px}@media print{body{background:#fff}.page{margin:0}@page{size:A4;margin:0}}
</style></head><body data-auto-print="true" data-print-delay="250"><div class="page">
<div class="head"><img src="${esc(logoUrl())}" alt=""><div class="company">${esc(CO.name)}<div style="font-size:11px;color:${BRAND.text}">${esc(CO.sub)}</div></div></div>
<h1>بيان تفكيك ومخالصة تسوية نهاية الخدمة</h1>${documentState}
<div class="meta"><div><b>رقم الإجراء:</b> ${input.id}</div><div><b>الموظف:</b> ${esc(input.employeeName)}</div><div><b>نوع الإنهاء:</b> ${esc(input.terminationType)}</div><div><b>آخر يوم عمل:</b> ${esc(input.lastDay)}</div><div><b>طريقة الدفع:</b> ${esc(input.paymentMethod)}</div><div><b>الحالة:</b> ${esc(input.status)}</div></div>
<table><thead><tr><th>${draft ? "التصنيف المُدخل بانتظار الاعتماد" : "التصنيف المعتمد يدوياً"}</th><th>المبلغ</th></tr></thead><tbody>${rowsHtml}<tr class="total"><td>إجمالي التسوية الصافي للمخالصة</td><td class="num">${esc(amount(input.total))}</td></tr></tbody></table>
${advanceVouchersHtml}
<div class="tafqit">المبلغ كتابةً: ${esc(totalWords)}.</div>
<div class="disclosure">بيان تسوية مُعتمد بإدخال ومراجعة بشرية؛ رصيد السلفة الظاهر لقطة ثابتة وقت الاعتماد لا يتغيّر بسدادٍ لاحق، ويُصرف المبلغ باعتماد مستقل.</div>
${excessDecisionNote}
<div class="note"><b>مرجع المراجعة ومصدر القيم:</b> ${esc(input.evidenceNote)}</div>
<div class="note"><b>السبب / الملاحظات:</b> ${esc(input.reason?.trim() || "—")}</div>
${draft ? "" : `<div class="release"><b>إقرار المخالصة الشاملة وإبراء الذمة القانوني:</b> أقرّ أنا الموظف المذكور أعلاه باستلامي كامل حقوقي ومستحقاتي المالية والعمالية وصحة مقاصة السلف والالتزامات المبينة في هذا الكشف حتى تاريخ انتهاء خدمتي، وبذلك أبرئ ذمة الشركة إبراءً شاملاً ونهائياً لا رجعة فيه عن فترة عملي لديها.</div>`}
<div class="sign"><div>معدّ البيان / المحاسب</div><div>${draft ? "مساحة اعتماد المراجع" : "المراجع / المدير المفوّض"}</div><div>${draft ? "لا يُوقَّع إقرار الاستلام قبل الاعتماد والصرف" : `توقيع وبصمة الموظف المستلم<p class="thumb">مكان البصمة والتوقيع الحي</p>`}</div></div><div class="footer">${esc(CO.footerLine)}</div>
</div><script src="${FONT_ORIGIN}/vendor/doc-toolbar.js"></script></body></html>`;
}

export function printTerminationSettlement(
  input: TerminationSettlementPrintInput,
): boolean {
  return openPrintWindow(terminationSettlementHtml(input));
}

export function buildTerminationSettlementThermalDoc(
  input: TerminationSettlementPrintInput,
): PrintDoc {
  const draft = !input.snapshotHash;
  const rows: string[][] = [
    ["إجمالي الأجور المكتسبة", fmt(input.earnedGrossWages)],
    ...(D(input.wageReductions).gt(0) ? [["تخفيضات الأجر", `−${fmt(input.wageReductions)}`]] : []),
    ...(D(input.advanceRecovery).gt(0) ? [["استرداد السلف", `−${fmt(input.advanceRecovery)}`]] : []),
    ...(input.advanceVouchers ?? []).map((a) => [
      `• سلفة ${a.voucherNumber || (a.id != null ? `#${a.id}` : "")}`,
      fmt(a.deductedAmount ?? a.remainingAmount ?? a.amount ?? "0"),
    ]),
    ...(D(input.penaltyRecovery || "0").gt(0)
      ? [["استرداد العقوبات", `−${fmt(input.penaltyRecovery ?? "0")}`]]
      : []),
    ...(D(input.commissionClawbackRecovery || "0").gt(0)
      ? [["استرداد العمولات", `−${fmt(input.commissionClawbackRecovery ?? "0")}`]]
      : []),
    ...(D(input.incomeTax).gt(0) ? [["ضريبة الدخل", `−${fmt(input.incomeTax)}`]] : []),
    ...(D(input.employeeSocialSecurity).gt(0)
      ? [["ضمان الموظف", `−${fmt(input.employeeSocialSecurity)}`]]
      : []),
    ...(D(input.leaveCompensation).gt(0) ? [["تعويض الإجازات", fmt(input.leaveCompensation)]] : []),
    ...(D(input.noticeCompensation).gt(0) ? [["بدل الإشعار", fmt(input.noticeCompensation)]] : []),
    ...(D(input.eosBenefit).gt(0) ? [["مكافأة نهاية الخدمة", fmt(input.eosBenefit)]] : []),
    ...(D(input.otherSettlement).gt(0)
      ? [[input.otherSettlementLabel?.trim() || "مستحق آخر", fmt(input.otherSettlement)]]
      : []),
  ];

  const totalFixed = round2(D(input.total || "0")).toFixed(2);
  return {
    kind: "receipt",
    title: "إيصال مخالصة نهاية خدمة",
    subtitle: draft ? `مسودة #${input.id} — غير معتمدة` : `مخالصة معتمدة #${input.id}`,
    meta: [
      `الموظف: ${input.employeeName}`,
      `نوع الإنهاء: ${input.terminationType}`,
      `آخر يوم عمل: ${input.lastDay}`,
      `طريقة الدفع: ${input.paymentMethod}`,
      `الحالة: ${input.status}`,
      `رصيد السلفة بعد التسوية: ${fmt(input.remainingAdvanceAtRecognition)} د.ع`,
    ],
    columns: ["البند", "المبلغ (د.ع)"],
    rows,
    totals: [
      { label: "صافي المخالصة النهائي", value: `${fmt(totalFixed)} د.ع`, emphasize: true },
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(totalFixed) },
    ],
    barcodeSet: {
      qrPayload: `TERM:${input.id}`,
      barcode128: `TERM-${input.id}`,
      displayLabel: `تسوية نهاية خدمة #${input.id}`,
    },
    footer: draft
      ? "مسودة للمراجعة — لا تصلح سنداً للصرف"
      : "توقيع وبصمة الموظف بالمخالصة وإبراء الذمة: ____________________",
  };
}

export async function printTerminationSettlementThermal(
  input: TerminationSettlementPrintInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildTerminationSettlementThermalDoc(input), options);
}
