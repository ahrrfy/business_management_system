/* ============================================================================
 * ورقة دفع راتب الموظف — A4 بالتصميم الموحّد المتطابق 100% مع <PayslipDocument />
 * ========================================================================== */
import { CASH_BUCKET_LABELS, type PayslipDto } from "@shared/hr";
import { paymentMethodProse } from "@shared/terms";
import { formatArabicMoneyWords } from "@shared/tafqit";
import {
  docTableV2,
  grandTotalBar,
  infoCards,
  pageBodyClose,
  pageBodyOpen,
  pageFooter,
  pageHeader,
  tafqitLine,
  wrapA4Doc,
  wrapMultiA4Doc,
  type CompanySettings,
} from "./docHtml";
import { esc, fmt, openPrintWindow, type PrintWindowOptions } from "./brand";
import { printDoc, type PrintDoc, type PrintResult } from "./print";
import { D, round2 } from "@/lib/money";
import {
  buildPayrollPayslipBreakdown,
  buildVisiblePayslipSections,
} from "@/lib/payrollPayslipBreakdown";

export interface PayslipData {
  runId: number;
  period: string;
  statusLabel: string;
  employeeName: string;
  employeeId: number;
  position?: string | null;
  department?: string | null;
  branchName?: string | null;
  revisionNo?: number | null;
  accrualDate?: string | null;
  legalPolicyHash?: string | null;
  approvalSnapshotHash?: string | null;
  itemSnapshotHash?: string | null;
  payTypeLabel: string;
  baseSalary?: string | null;
  allowances?: string | null;
  hours?: string | null;
  gross: string;
  overtime: string;
  commission: string;
  deductions: string;
  advanceDeduction?: string | null;
  penaltyDeduction?: string | null;
  socialSecurityEmployee?: string | null;
  incomeTax?: string | null;
  socialSecurityEmployer?: string | null;
  endOfServiceAccrual?: string | null;
  net: string;
  note?: string | null;
  paidAt?: string | null;
  paidAmount?: string | null;
  entitlementSettled?: string | null;
  signedDifference?: string | null;
  settlementClassification?: string | null;
  settlementEventId?: number | null;
  settlementEvidenceVersion?: number | null;
  paymentMethod?: string | null;
  paymentReference?: string | null;
  receiptId?: number | null;
  settings?: CompanySettings;
}

export type PrintablePayslipInput =
  | (PayslipDto & { settings?: CompanySettings })
  | PayslipData;

function isPayslipDto(input: PrintablePayslipInput): input is PayslipDto & { settings?: CompanySettings } {
  return "grossEarnedTotal" in input && "statusKey" in input;
}

function formatDtoRailLabel(dto: PayslipDto): string | null {
  if (!dto.paymentMethod) return null;
  if (dto.paymentMethod === "CASH") {
    return dto.cashBucket === "TREASURY"
      ? `نقداً — ${CASH_BUCKET_LABELS.TREASURY}`
      : dto.cashBucket === "DRAWER"
        ? `نقداً — ${CASH_BUCKET_LABELS.DRAWER}`
        : "نقداً";
  }
  return paymentMethodProse(dto.paymentMethod);
}

function renderPayslipDtoHtml(dto: PayslipDto & { settings?: CompanySettings }): string {
  const vm = buildVisiblePayslipSections(dto);
  const railLabel = formatDtoRailLabel(dto);
  const isSettledOrPaid =
    dto.statusKey === "paid" || dto.statusKey === "settled_zero_net";

  const header = pageHeader(
    {
      title: "ورقة دفع راتب الموظف",
      subtitle: `بيان الاستحقاقات والاستقطاعات وتسوية السلف لشهر ${dto.period}`,
      fields: [
        { label: "الشهر", value: dto.period },
        { label: "رقم المسيّر", value: `PR-${dto.runId}` },
        ...(dto.accrualDate ? [{ label: "تاريخ الاستحقاق", value: dto.accrualDate }] : []),
        ...(dto.paidAt
          ? [{ label: "تاريخ الصرف الفعلي", value: dto.paidAt }]
          : dto.settledZeroNetAt
            ? [{ label: "تاريخ التسوية بالسلف", value: dto.settledZeroNetAt }]
            : []),
      ],
      badge: {
        label: dto.statusLabel,
        color: isSettledOrPaid ? "#0D6B52" : dto.statusKey === "approved" ? "#1D4ED8" : "#B7791F",
      },
    },
    dto.settings,
  );

  const zeroBadgeHtml = vm.showZeroNetGreenBadge
    ? `<div style="margin-bottom:8px;padding:8px 12px;border:1px solid #059669;border-radius:4px;background:#ECFDF5;color:#065F46;font-size:11px;font-weight:700">
        ${esc(vm.zeroNetBadgeLabel)}
      </div>`
    : "";

  const cards = infoCards([
    {
      title: "بيانات الموظف",
      variant: "green",
      fields: [
        { label: "الموظف", value: dto.employeeName },
        { label: "الفرع", value: dto.branchName || "—" },
        { label: "الوظيفة / القسم", value: [dto.jobTitle, dto.department].filter(Boolean).join(" · ") || "—" },
      ],
    },
    {
      title: "التعاقد والدوام والصرف",
      variant: "gray",
      fields: [
        { label: "طريقة الأجر", value: dto.payTypeLabel },
        ...(dto.payType === "monthly"
          ? [
              { label: "الراتب التعاقدي", value: `${fmt(dto.contractSalary)} د.ع` },
              ...(D(dto.contractAllowances).gt(0)
                ? [{ label: "البدلات الثابتة", value: `${fmt(dto.contractAllowances)} د.ع` }]
                : []),
            ]
          : dto.workedHours && D(dto.workedHours).gt(0)
            ? [{ label: "الساعات المستحقّة", value: `${fmt(dto.workedHours)} ساعة` }]
            : []),
        ...(dto.workedDays != null && dto.scheduledDays != null
          ? [{ label: "الدوام", value: `${dto.workedDays}/${dto.scheduledDays} يوم` }]
          : []),
        ...(railLabel ? [{ label: "طريقة الصرف", value: railLabel }] : []),
        ...(dto.paymentReference ? [{ label: "مرجع الصرف", value: dto.paymentReference }] : []),
      ],
    },
  ]);

  const earningTable = docTableV2(
    [
      { key: "band", label: "الاستحقاقات والإضافات (+)", width: 410 },
      { key: "earn", label: "المبلغ (د.ع)", width: 150 },
    ],
    [
      ...vm.earningRows.map((r) => ({ band: r.label, earn: fmt(r.amount) })),
      { band: "إجمالي الاستحقاقات", earn: fmt(dto.grossEarnedTotal) },
    ],
    { hideIndex: true },
  );

  const deductTableHtml =
    vm.deductionRows.length > 0
      ? docTableV2(
          [
            {
              key: "band",
              label:
                dto.penaltyLines.length > 0 || D(dto.penaltyDeductionAmount).gt(0)
                  ? "الاستقطاعات واستقطاع العقوبات (−)"
                  : "الاستقطاعات (−)",
              width: 410,
            },
            { key: "deduct", label: "المبلغ (د.ع)", width: 150, color: "#B42318" },
          ],
          vm.deductionRows.map((r) => ({
            band: r.subNote ? `${r.label} — ${r.subNote}` : r.label,
            deduct: `−${fmt(r.amount)}`,
          })),
          { hideIndex: true },
        )
      : "";

  const advanceTableHtml = vm.showAdvanceTable
    ? `<div style="margin-top:8px">
        <div style="font-size:11px;font-weight:800;margin-bottom:4px;color:#0F172A">تسوية السلف والأقساط:</div>
        ${docTableV2(
          [
            { key: "label", label: "البيان ورقم السند", width: 230 },
            { key: "prev", label: "الرصيد السابق", width: 110 },
            { key: "now", label: "المستقطع الآن", width: 110, color: "#B42318" },
            { key: "rem", label: "المتبقي بذمتك", width: 110 },
          ],
          vm.advanceRows.map((a) => ({
            label: [
              a.voucherNumber ? `${a.label} (${a.voucherNumber})` : a.label,
              a.carryoverNote ? `ترحيل متبقٍ: ${a.carryoverNote}` : "",
            ]
              .filter(Boolean)
              .join(" — "),
            prev: fmt(a.previousBalance),
            now: `−${fmt(a.deductedNow)}`,
            rem: fmt(a.remainingBalance),
          })),
          { hideIndex: true },
        )}
      </div>`
    : "";

  const deductSummaryBar = D(dto.totalDeductionsAndAdvances).gt(0)
    ? `<div style="margin-top:6px;padding:6px 12px;border:1px solid #FECACA;border-radius:4px;background:#FEF2F2;display:flex;justify-content:space-between;font-size:11px;font-weight:800;color:#991B1B">
        <span>إجمالي الاستقطاعات والسلف</span>
        <span dir="ltr">−${fmt(dto.totalDeductionsAndAdvances)} د.ع</span>
      </div>`
    : "";

  const roundingHtml = vm.showRoundingRow
    ? `<div style="margin-top:8px;padding:6px 12px;border:1px solid #CBD5E1;border-radius:4px;background:#F8FAFC;display:flex;justify-content:space-between;font-size:10.5px;color:#334155">
        <span>صافي الاستحقاق الحسابي: <b dir="ltr">${fmt(dto.accountingNet)} د.ع</b></span>
        <span>تدوير الفئة النقدية (250): <b dir="ltr">${D(dto.cashRoundingDiff).gt(0) ? "+" : ""}${fmt(dto.cashRoundingDiff)} د.ع</b></span>
      </div>`
    : "";

  const grand = grandTotalBar(
    dto.paidAt ? "المبلغ الصافي المسلّم" : "صافي المستحقّ",
    fmt(dto.netPaidAmount),
    { big: true },
  );
  const words = tafqitLine(dto.tafqitWords || formatArabicMoneyWords(dto.netPaidAmount));

  const noteHtml = dto.note
    ? `<div style="margin-top:6px;padding:6px 12px;border:1px dashed #1D4ED8;border-radius:4px;background:#EFF6FF;font-size:10px">
        <b>ملاحظة الاحتساب:</b> ${esc(dto.note)}
      </div>`
    : "";

  const isDisbursed = dto.statusKey === "paid" || dto.statusKey === "settled_zero_net";
  const isVoided = dto.statusKey === "cancelled" || dto.statusKey === "reversed";
  const empSigLabel = isDisbursed
    ? "توقيع الموظف المستلم"
    : isVoided
      ? "قسيمة ملغاة — لا يُوقَّع للاستلام"
      : "توقيع الموظف (اطلعت)";
  const voidBannerHtml = isVoided
    ? `<div style="margin-top:8px;padding:6px 12px;border:2px solid #991B1B;border-radius:4px;background:#FEF2F2;color:#991B1B;text-align:center;font-size:11px;font-weight:900">قسيمة راتب ملغاة / معكوسة — لا تصلح سنداً للصرف</div>`
    : "";
  const signatures = `${voidBannerHtml}<div style="margin-top:12px;font-size:10px;color:#334155">${esc(vm.legalReceiptClause)}</div>
  <div style="margin-top:24px;display:flex;justify-content:space-between;gap:32px">
    <div style="flex:1;text-align:center"><div style="height:28px"></div><div style="border-top:1px solid #0F1613;padding-top:5px;font-size:10.5px;font-weight:700">أمين الصندوق / المحاسب</div></div>
    <div style="flex:1;text-align:center"><div style="height:28px"></div><div style="border-top:1px solid #0F1613;padding-top:5px;font-size:10.5px;font-weight:700">${empSigLabel}</div></div>
  </div>`;

  const priorPayoutsHtml = vm.showPriorDirectPayouts
    ? `<div style="margin-top:12px;padding:8px 12px;border:1px dashed #94A3B8;border-radius:4px;background:#F8FAFC;font-size:9.75px;color:#334155">
        <div style="font-weight:800;margin-bottom:3px">معلومة للعلم (خارج الصافي أعلاه):</div>
        ${dto.priorDirectPayouts
          .map(
            (p) =>
              `<div>• استلمتَ ${p.kind === "SPOT_BONUS" ? "مكافأة فورية مباشرة" : "بدل تعويض إجازات مباشر"}${p.voucherNumber ? ` بسند ${esc(p.voucherNumber)}` : ""} بتاريخ ${esc(p.paidAt)} بمبلغ <b dir="ltr">${fmt(p.amount)} د.ع</b> (${esc(p.reason)}).</div>`,
          )
          .join("")}
      </div>`
    : "";

  return `<div class="payslip-frame" data-employee-id="${esc(dto.employeeId)}">
    <div class="payslip-content">
      ${pageBodyOpen()}
      <div class="payslip-header">${header}</div>
      ${zeroBadgeHtml}
      <div class="payslip-cards">${cards}</div>
      <div class="payslip-table">${earningTable}${deductTableHtml}${advanceTableHtml}${deductSummaryBar}</div>
      ${roundingHtml}
      <div class="payslip-note">${noteHtml}</div>
      <div class="payslip-total">${grand}</div>
      <div class="payslip-words">${words}</div>
      <div class="payslip-signatures">${signatures}</div>
      ${priorPayoutsHtml}
      ${pageBodyClose()}
      ${pageFooter(dto.settings, { rightText: `PR-${dto.runId} / ${dto.period}` })}
    </div>
  </div>`;
}

function line(label: string, value: string | null | undefined): { bandLabel: string; amount: string } | null {
  const n = D(value ?? 0);
  if (n.isZero()) return null;
  const absolute = round2(n.abs()).toFixed(2);
  return { bandLabel: label, amount: fmt(absolute) };
}

function renderLegacyPayslipDataHtml(d: PayslipData): string {
  const breakdown = buildPayrollPayslipBreakdown({
    gross: d.gross,
    allowances: d.allowances,
    baseSalary: d.baseSalary,
    overtime: d.overtime,
    commission: d.commission,
    deductions: d.deductions,
    advanceDeduction: d.advanceDeduction,
    penaltyDeduction: d.penaltyDeduction,
    socialSecurityEmployee: d.socialSecurityEmployee,
    incomeTax: d.incomeTax,
    net: d.net,
  });
  const zeroSettlement =
    d.paidAmount != null && D(d.paidAmount).isZero() && d.settlementEvidenceVersion === 2;
  const header = pageHeader(
    {
      title: "كشف راتب",
      subtitle: "بيان احتساب الأجر الشهري — الاستحقاق والاستقطاع والصافي",
      fields: [
        { label: "الشهر", value: d.period },
        { label: "رقم المسيّر", value: `PR-${d.runId}` },
        ...(d.accrualDate ? [{ label: "تاريخ الاستحقاق", value: d.accrualDate }] : []),
        ...(d.paidAt ? [{ label: zeroSettlement ? "تاريخ التسوية" : "تاريخ الصرف الفعلي", value: d.paidAt }] : []),
      ],
      badge: {
        label: d.statusLabel,
        color: d.statusLabel === "مدفوع" ? "#0D6B52" : d.statusLabel === "معتمد" ? "#1D4ED8" : "#B7791F",
      },
    },
    d.settings,
  );
  const cards = infoCards([
    {
      title: "الموظف",
      variant: "green",
      fields: [
        { label: "الاسم", value: d.employeeName },
        { label: "الوظيفة", value: d.position || "—" },
        { label: "الفرع", value: d.branchName || "—" },
      ],
    },
    {
      title: "أساس الاحتساب",
      variant: "gray",
      fields: [
        { label: "طريقة الأجر", value: d.payTypeLabel },
        ...(d.paymentMethod ? [{ label: "طريقة الصرف", value: d.paymentMethod }] : []),
        ...(d.paymentReference ? [{ label: "مرجع الصرف", value: d.paymentReference }] : []),
      ],
    },
  ]);
  const earnings = [
    line("الأجر الإجمالي (يشمل المخصصات)", breakdown.gross),
    line("عمل إضافي", breakdown.overtime),
    line("عمولة مبيعات", breakdown.commission),
  ].filter(Boolean) as Array<{ bandLabel: string; amount: string }>;
  const deducts = [
    line("استقطاع سلفة", breakdown.advanceDeduction),
    line("استقطاع العقوبات", breakdown.penaltyDeduction),
    line("ضمان اجتماعي (حصة الموظف)", breakdown.socialSecurityEmployee),
    line("ضريبة الدخل", breakdown.incomeTax),
    line("خفض الأجر وخصومات أخرى", breakdown.otherDeductions),
  ].filter(Boolean) as Array<{ bandLabel: string; amount: string }>;
  const table = docTableV2(
    [
      { key: "band", label: "البند", width: 320 },
      { key: "earn", label: "استحقاق", width: 130 },
      { key: "deduct", label: "استقطاع", width: 130, color: "#B42318" },
    ],
    [
      ...earnings.map((e) => ({ band: e.bandLabel, earn: e.amount, deduct: "—" })),
      ...deducts.map((x) => ({ band: x.bandLabel, earn: "—", deduct: `−${x.amount}` })),
      {
        band: "المجموع",
        earn: fmt(breakdown.totalEarnings),
        deduct: D(breakdown.totalDeductions).gt(0) ? `−${fmt(breakdown.totalDeductions)}` : "—",
      },
    ],
    { hideIndex: true },
  );
  const settlement =
    d.paidAmount != null
      ? infoCards([
          {
            title: zeroSettlement ? "تسوية تقريب بلا صرف نقدي" : "تسوية المستحق والصرف الفعلي",
            variant: "gray",
            fields: [
              { label: "المدفوع فعلياً", value: `${fmt(d.paidAmount)} د.ع` },
              ...(d.entitlementSettled != null
                ? [{ label: "المستحق المسوّى", value: `${fmt(d.entitlementSettled)} د.ع` }]
                : []),
              ...(d.signedDifference != null
                ? [{ label: "فرق التقريب", value: `${D(d.signedDifference).gt(0) ? "+" : ""}${fmt(d.signedDifference)} د.ع` }]
                : []),
              {
                label: "التصنيف",
                value:
                  d.settlementClassification === "ROUNDING_DIFF"
                    ? "حساب فروق التقريب المعتمد"
                    : d.settlementClassification === "EXACT"
                      ? "تسوية مطابقة"
                      : "فرق تاريخي غير مصنف",
              },
            ],
          },
        ])
      : "";
  const isPaidOrSettled =
    Boolean(d.paidAt) ||
    zeroSettlement ||
    (d.paidAmount != null && D(d.paidAmount).gt(0)) ||
    /مدفوع|مصروف|مسوّى/.test(d.statusLabel ?? "");
  const signatures = isPaidOrSettled
    ? `<div style="margin-top:24px;display:flex;justify-content:space-between;gap:24px">
    ${["أمين الصندوق / المحاسب", !zeroSettlement ? "توقيع الموظف (استلمت)" : "توقيع الموظف (مسوّى)"]
      .map((l) => `<div style="flex:1;text-align:center"><div style="height:28px"></div><div style="border-top:1px solid #0F1613;padding-top:5px;font-size:10.25px;font-weight:600">${esc(l)}</div></div>`)
      .join("")}
  </div>`
    : `<div style="margin-top:18px;padding:8px 12px;border:1px dashed #92400E;border-radius:4px;background:#FFFBEB;color:#92400E;text-align:center;font-size:10.5px;font-weight:800">مسودة / غير مصروف — لا يُعدّ إقرار استلام</div>`;
  return `<div class="payslip-frame" data-employee-id="${esc(d.employeeId)}">
    <div class="payslip-content">
      ${pageBodyOpen()}
      <div class="payslip-header">${header}</div>
      <div class="payslip-cards">${cards}</div>
      <div class="payslip-table">${table}</div>
      <div class="payslip-total">${grandTotalBar("صافي المستحقّ", fmt(breakdown.net), { big: true })}</div>
      <div class="payslip-words">${tafqitLine(formatArabicMoneyWords(breakdown.net))}</div>
      <div class="payslip-settlement">${settlement}</div>
      <div class="payslip-signatures">${signatures}</div>
      ${pageBodyClose()}
      ${pageFooter(d.settings, { rightText: `PR-${d.runId}/${d.period}` })}
    </div>
  </div>`;
}

export function renderPayslipHtml(d: PrintablePayslipInput): string {
  return isPayslipDto(d) ? renderPayslipDtoHtml(d) : renderLegacyPayslipDataHtml(d);
}

export function buildPayslipThermalDoc(d: PrintablePayslipInput): PrintDoc {
  if (isPayslipDto(d)) {
    const vm = buildVisiblePayslipSections(d);
    const railLabel = formatDtoRailLabel(d);
    const meta: string[] = [
      `الموظف: ${d.employeeName}`,
      `الشهر: ${d.period} · مسيّر PR-${d.runId}`,
      `الحالة: ${d.statusLabel}`,
      ...(d.branchName ? [`الفرع: ${d.branchName}`] : []),
      ...(d.jobTitle ? [`الوظيفة: ${d.jobTitle}`] : []),
      ...(d.workedDays != null && d.scheduledDays != null
        ? [`الدوام: ${d.workedDays}/${d.scheduledDays} يوم`]
        : []),
      ...(railLabel ? [`طريقة الصرف: ${railLabel}`] : []),
      ...(d.paidAt ? [`تاريخ الصرف: ${d.paidAt}`] : []),
      ...(d.paymentReference ? [`المرجع: ${d.paymentReference}`] : []),
    ];
    const rows: string[][] = [
      ...vm.earningRows.map((r) => [`+ ${r.label}`, fmt(r.amount)]),
      ...vm.deductionRows.map((r) => [
        `− ${r.subNote ? `${r.label} (${r.subNote})` : r.label}`,
        `−${fmt(r.amount)}`,
      ]),
      ...vm.advanceRows.map((a) => [
        `− ${a.voucherNumber ? `${a.label} (${a.voucherNumber})` : a.label}${D(a.remainingBalance).gt(0) ? ` [متبقي ${fmt(a.remainingBalance)}]` : ""}`,
        `−${fmt(a.deductedNow)}`,
      ]),
    ];
    const totals: { label: string; value: string; emphasize?: boolean }[] = [
      { label: "إجمالي الاستحقاقات", value: `${fmt(d.grossEarnedTotal)} د.ع` },
      ...(D(d.totalDeductionsAndAdvances).gt(0)
        ? [{ label: "إجمالي الاستقطاعات والسلف", value: `−${fmt(d.totalDeductionsAndAdvances)} د.ع` }]
        : []),
      ...(vm.showRoundingRow
        ? [
            { label: "صافي الاستحقاق الحسابي", value: `${fmt(d.accountingNet)} د.ع` },
            {
              label: "تدوير الفئة (250)",
              value: `${D(d.cashRoundingDiff).gt(0) ? "+" : ""}${fmt(d.cashRoundingDiff)} د.ع`,
            },
          ]
        : []),
      {
        label: d.paidAt ? "المبلغ الصافي المسلّم" : "صافي المستحقّ",
        value: `${fmt(d.netPaidAmount)} د.ع`,
        emphasize: true,
      },
      {
        label: "تفقيط المبلغ",
        value: d.tafqitWords || formatArabicMoneyWords(d.netPaidAmount),
      },
    ];
    return {
      kind: "receipt",
      title: "إيصال راتب موظف",
      subtitle: `شهر ${d.period} · PR-${d.runId}`,
      meta,
      columns: ["البند", "المبلغ (د.ع)"],
      rows,
      totals,
      barcodeSet: {
        qrPayload: `PAYSLIP:PR-${d.runId}-EMP-${d.employeeId}-${d.period}`,
        barcode128: `PR-${d.runId}-E${d.employeeId}`,
        displayLabel: `PR-${d.runId} / ${d.period} — ${d.employeeName}`,
      },
      footer:
        d.statusKey === "paid" || d.statusKey === "settled_zero_net"
          ? `${vm.legalReceiptClause}\nتوقيع المستلم: ____________________`
          : "مسودة / غير مصروف — لا يُعدّ إقرار استلام",
    };
  }

  const breakdown = buildPayrollPayslipBreakdown({
    gross: d.gross,
    allowances: d.allowances,
    baseSalary: d.baseSalary,
    overtime: d.overtime,
    commission: d.commission,
    deductions: d.deductions,
    advanceDeduction: d.advanceDeduction,
    penaltyDeduction: d.penaltyDeduction,
    socialSecurityEmployee: d.socialSecurityEmployee,
    incomeTax: d.incomeTax,
    net: d.net,
  });
  const rows: string[][] = [];
  const addLine = (lbl: string, val: string | null | undefined, neg = false) => {
    const n = D(val ?? 0);
    if (n.isZero()) return;
    const absVal = fmt(round2(n.abs()).toFixed(2));
    rows.push([neg ? `− ${lbl}` : `+ ${lbl}`, neg ? `−${absVal}` : absVal]);
  };
  addLine("الأجر الإجمالي", breakdown.gross);
  addLine("عمل إضافي", breakdown.overtime);
  addLine("عمولة مبيعات", breakdown.commission);
  addLine("استقطاع سلفة", breakdown.advanceDeduction, true);
  addLine("استقطاع العقوبات", breakdown.penaltyDeduction, true);
  addLine("ضمان اجتماعي (الموظف)", breakdown.socialSecurityEmployee, true);
  addLine("ضريبة الدخل", breakdown.incomeTax, true);
  addLine("خصومات أخرى", breakdown.otherDeductions, true);

  return {
    kind: "receipt",
    title: "إيصال راتب موظف",
    subtitle: `شهر ${d.period} · PR-${d.runId}`,
    meta: [
      `الموظف: ${d.employeeName}`,
      `الحالة: ${d.statusLabel}`,
      ...(d.branchName ? [`الفرع: ${d.branchName}`] : []),
      ...(d.position ? [`الوظيفة: ${d.position}`] : []),
      ...(d.paymentMethod ? [`طريقة الصرف: ${d.paymentMethod}`] : []),
      ...(d.paidAt ? [`تاريخ الصرف: ${d.paidAt}`] : []),
    ],
    columns: ["البند", "المبلغ (د.ع)"],
    rows,
    totals: [
      { label: "إجمالي الاستحقاق", value: `${fmt(breakdown.totalEarnings)} د.ع` },
      ...(D(breakdown.totalDeductions).gt(0)
        ? [{ label: "إجمالي الاستقطاعات", value: `−${fmt(breakdown.totalDeductions)} د.ع` }]
        : []),
      {
        label: d.paidAmount != null ? "المدفوع فعلياً" : "صافي المستحقّ",
        value: `${fmt(d.paidAmount ?? breakdown.net)} د.ع`,
        emphasize: true,
      },
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(d.paidAmount ?? breakdown.net) },
    ],
    barcodeSet: {
      qrPayload: `PAYSLIP:PR-${d.runId}-EMP-${d.employeeId}-${d.period}`,
      barcode128: `PR-${d.runId}-E${d.employeeId}`,
      displayLabel: `PR-${d.runId} / ${d.period}`,
    },
    footer:
      Boolean(d.paidAt) ||
      (d.paidAmount != null && D(d.paidAmount).isZero() && d.settlementEvidenceVersion === 2) ||
      (d.paidAmount != null && D(d.paidAmount).gt(0)) ||
      /مدفوع|مصروف|مسوّى/.test(d.statusLabel ?? "")
        ? "توقيع الموظف بالاستلام: ____________________"
        : "مسودة / غير مصروف — لا يُعدّ إقرار استلام",
  };
}

export async function printPayslipThermal(
  d: PrintablePayslipInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildPayslipThermalDoc(d), options);
}

export function printPayslip(d: PrintablePayslipInput): boolean {
  return openPrintWindow(
    wrapA4Doc(`كشف راتب ${d.employeeName} — ${d.period}`, renderPayslipHtml(d), {
      layout: "payslip",
    }),
  );
}

export function printBatchPayslips(
  slips: PrintablePayslipInput[],
  meta?: { title?: string; period?: string },
): boolean {
  if (slips.length === 0) return false;
  const period = meta?.period ?? slips[0]?.period ?? "";
  const title = meta?.title ?? `قسائم رواتب ${period} — ${slips.length} موظف`;
  const pagesHtml = slips.map((d) => renderPayslipHtml(d));
  return openPrintWindow(
    wrapMultiA4Doc(title, pagesHtml, {
      badgeLabel: `مسيّر رواتب ${period} (${slips.length} موظف)`,
      layout: "payslip",
    }),
  );
}
