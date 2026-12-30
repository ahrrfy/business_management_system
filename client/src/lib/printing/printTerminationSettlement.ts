import { formatArabicMoneyWords } from "@shared/tafqit";
import { BRAND, esc, fmt, openPrintWindow, type PrintWindowOptions } from "./brand";
import { infoCards, pageBodyClose, pageBodyOpen, pageFooter, pageHeader, tafqitLine, wrapA4Doc } from "./docHtml";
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
  /** صريح فقط عندما صُرف مبلغ المخالصة فعلياً؛ يمنع طباعة إقرار إبراء الذمة والبصمة على المعلّق/المعكوس/المسودة. */
  isPaid?: boolean;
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
        `<tr><td>${esc(label)}</td><td class="term-num">${esc(amount(value))}</td></tr>`,
    )
    .join("");
  const advanceVouchersHtml =
    input.advanceVouchers && input.advanceVouchers.length > 0
      ? `<div style="margin-top:10px">
          <div style="font-weight:800;color:${BRAND.green};margin-bottom:4px">تفصيل سندات السلف والقروض المشمولة بالتسوية:</div>
          <table class="term-table">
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
                      <td class="term-num">${esc(a.voucherNumber || (a.id != null ? `ADV-${a.id}` : "—"))}</td>
                      <td>${esc(a.deductionMonth || "—")}</td>
                      <td class="term-num">${esc(amount(a.amount || "0"))}</td>
                      <td class="term-num">${esc(amount(a.deductedAmount ?? a.remainingAmount ?? a.amount ?? "0"))}</td>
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
      ? `<div class="term-note"><b>معالجة فائض الذمة:</b> إعفاء وشطب محاسبي معتمد من المالك بمبلغ ${esc(amount(waivedAmt.toFixed(2)))}.</div>`
      : input.excessDebtHandling === "KEEP_AS_CLAIMABLE_RECEIVABLE"
        ? `<div class="term-note"><b>معالجة فائض الذمة:</b> إبقاء الرصيد المتبقي ذمة مالية قابلة للمطالبة والتحصيل اللاحق.</div>`
        : "";
  const draft = !input.snapshotHash;
  const isPaid = !draft && (input.isPaid === true || input.status === "مصروفة");
  const documentState = draft
    ? `<div style="border:2px solid #991b1b;color:#991b1b;background:#fef2f2;text-align:center;font-weight:800;padding:6px;margin:10px 0">مسودة غير معتمدة — لا تصلح سنداً للصرف</div>`
    : !isPaid
      ? `<div style="border:2px solid #92400e;color:#92400e;background:#fffbeb;text-align:center;font-weight:800;padding:6px;margin:10px 0">بيان غير مصروف (${esc(input.status)}) — لا يُعدّ إقراراً بالاستلام أو إبراءً للذمة</div>`
      : "";
  const extraStyles = `<style>
.term-table{width:100%;border-collapse:collapse;margin-top:8px;font-size:11px}
.term-table th,.term-table td{border:1px solid ${BRAND.borderDk};padding:6px 8px}
.term-table th{background:${BRAND.greenPale};font-weight:800}
.term-num{text-align:left;direction:ltr;unicode-bidi:isolate;font-variant-numeric:tabular-nums;font-weight:700;white-space:nowrap}
.term-total td{font-size:13px;font-weight:900;background:${BRAND.orangePale}}
.term-note{margin-top:8px;border:1px solid ${BRAND.border};border-radius:4px;padding:7px 10px;font-size:10.5px;line-height:1.6}
.term-disclosure{margin-top:8px;padding:8px 10px;background:${BRAND.greenPale};border-inline-start:3px solid ${BRAND.green};border-radius:4px;font-size:10.5px;line-height:1.65}
.term-release{margin-top:10px;padding:9px 10px;border:1px solid ${BRAND.borderDk};border-radius:4px;background:#fffbeb;line-height:1.75;font-size:10.5px}
.term-sign{display:grid;grid-template-columns:1fr 1fr 1.2fr;gap:24px;margin-top:24px;break-inside:avoid;page-break-inside:avoid}
.term-sign>div{border-top:1px solid #222;text-align:center;padding-top:6px;font-weight:700;font-size:10.5px}
.term-thumb{margin:6px 0 0;border:1px dashed #475569;height:42px;display:flex;align-items:center;justify-content:center;font-size:10px;color:#334155;font-weight:600}
@media print{.term-sign,.term-release{break-inside:avoid;page-break-inside:avoid}}
</style>`;
  const headerHtml = pageHeader({
    title: "بيان ومخالصة تسوية نهاية خدمة",
    fields: [
      { label: "رقم الإجراء", value: String(input.id) },
      { label: "آخر يوم عمل", value: input.lastDay },
    ],
    badge: { label: input.status, color: isPaid ? BRAND.green : draft ? "#991b1b" : "#92400e" },
  });
  const cardsHtml = infoCards([
    {
      title: "بيانات الموظف وإنهاء الخدمة",
      variant: "green",
      fields: [
        { label: "الموظف", value: input.employeeName },
        { label: "نوع الإنهاء", value: input.terminationType },
        { label: "آخر يوم عمل", value: input.lastDay },
      ],
    },
    {
      title: "بيانات التسوية والصرف",
      variant: "gray",
      fields: [
        { label: "طريقة الدفع", value: input.paymentMethod },
        { label: "الحالة المالية", value: input.status },
      ],
    },
  ]);
  const body = `${extraStyles}${headerHtml}${documentState}${cardsHtml}
<table class="term-table"><thead><tr><th>${draft ? "التصنيف المُدخل بانتظار الاعتماد" : "التصنيف المعتمد"}</th><th style="width:170px">المبلغ</th></tr></thead><tbody>${rowsHtml}<tr class="term-total"><td>إجمالي التسوية الصافي للمخالصة</td><td class="term-num">${esc(amount(input.total))}</td></tr></tbody></table>
${advanceVouchersHtml}
${tafqitLine(totalWords)}
<div class="term-disclosure">بيان تسوية مُعتمد بمراجعة بشرية؛ رصيد السلفة الظاهر لقطة ثابتة وقت الاعتماد لا يتغيّر بسدادٍ لاحق، ويُصرف المبلغ باعتماد مستقل.</div>
${excessDecisionNote}
<div class="term-note"><b>مرجع المراجعة ومصدر القيم:</b> ${esc(input.evidenceNote)}</div>
<div class="term-note"><b>السبب / الملاحظات:</b> ${esc(input.reason?.trim() || "—")}</div>
${isPaid ? `<div class="term-release"><b>إقرار المخالصة الشاملة وإبراء الذمة القانوني:</b> أقرّ أنا الموظف المذكور أعلاه باستلامي كامل حقوقي ومستحقاتي المالية والعمالية وصحة مقاصة السلف والالتزامات المبينة في هذا الكشف حتى تاريخ انتهاء خدمتي، وبذلك أبرئ ذمة الشركة إبراءً شاملاً ونهائياً لا رجعة فيه عن فترة عملي لديها.</div>` : ""}
<div class="term-sign"><div>معدّ البيان / المحاسب</div><div>${draft ? "مساحة اعتماد المراجع" : "المراجع / المدير المفوّض"}</div><div>${isPaid ? `توقيع وبصمة الموظف المستلم<p class="term-thumb">مكان البصمة والتوقيع الحي</p>` : "لا يُوقَّع إقرار الاستلام قبل الصرف الفعلي"}</div></div>`;
  return wrapA4Doc(
    `بيان تسوية نهاية خدمة #${input.id}`,
    `${pageBodyOpen()}${body}${pageBodyClose()}${pageFooter(undefined, { rightText: `المرجع: تسوية #${input.id}` })}`,
  );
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
  const isPaid = !draft && (input.isPaid === true || input.status === "مصروفة");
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
      qrPayload: "",
      barcode128: `TERM-${input.id}`,
      displayLabel: `تسوية نهاية خدمة #${input.id}`,
    },
    footer: isPaid
      ? "توقيع وبصمة الموظف بالمخالصة وإبراء الذمة: ____________________"
      : draft
        ? "مسودة للمراجعة — لا تصلح سنداً للصرف"
        : `بيان غير مصروف (${input.status}) — لا يُعدّ إقراراً بالاستلام`,
  };
}

export async function printTerminationSettlementThermal(
  input: TerminationSettlementPrintInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildTerminationSettlementThermalDoc(input), options);
}
