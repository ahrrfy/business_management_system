/* ============================================================================
 * كشف عمولة موظف — A4 (V2) + حراري 80مم (وحدة الأهداف والعمولات).
 *
 * ملف مستقل عن printTemplatesV2.ts عمداً (ملكية شريحة العمولات — مساعدات docHtml
 * و printDoc المشتركة كلها مُصدَّرة). يُستدعى من تشغيلات العمولة وملف الموظف و«أدائي».
 * ========================================================================== */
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
  type CompanySettings,
  type DocHeaderBarcode,
} from "./docHtml";
import { esc, fmt, openPrintWindow, type PrintWindowOptions } from "./brand";
import { printDoc, type PrintResult } from "./print";
import type { PrintDoc } from "./render";
import { formatArabicMoneyWords } from "./tafqit";
import { resolveDocBarcode } from "./printTemplatesV2";

export type CommissionPayoutStatusPrint =
  | "draft"
  | "approved_pending"
  | "payroll_captured"
  | "payroll_paid"
  | "standalone_paid";

export interface CommissionStatementV2Data {
  runId: number;
  period: string; // YYYY-MM
  statusLabel: string; // «مسوّدة» | «معتمدة»
  employeeName: string;
  position?: string | null;
  branchName?: string | null;
  planName: string;
  planBasis?: "NET_SALES" | "COLLECTED" | "PROFIT" | null;
  tierMode: "TARGET_PCT" | "AMOUNT_SLAB";
  baseSales: string;
  baseReturns: string;
  /** حصص مودِعي بضاعة الأمانة المستثناة من وعاء العمولة (design §٣، القرار ٤: الهامش فقط). */
  consignDeduction?: string | null;
  badDebtWriteOffs?: string | null;
  carryIn: string;
  effectiveBase: string;
  targetAmount?: string | null;
  achievementPct?: string | null;
  tierApplied: boolean;
  tierThreshold?: string | null;
  ratePct: string;
  fixedBonus: string;
  perInvoiceCommission?: string | null;
  eligibleInvoiceShareCount?: string | null;
  activityBounties?: {
    workOrderBounty?: string | null;
    fulfillerBounty?: string | null;
    totalBounties?: string | null;
  } | null;
  cashierBonus?: {
    eligible?: boolean;
    bonusAmount?: string | null;
    reason?: string | null;
  } | null;
  historicalClawback?: string | null;
  commissionAmount: string;
  carryOut: string;
  payoutStatus?: CommissionPayoutStatusPrint | null;
  payrollRunId?: number | null;
  standaloneVoucherNumber?: string | null;
  standalonePaidAt?: string | null;
  computedAt?: string | null;
  settings?: CompanySettings;
  barcode?: DocHeaderBarcode | string | boolean | null;
  barcodePlacement?: "beside" | "below";
}

const PLAN_BASIS_LABEL: Record<"NET_SALES" | "COLLECTED" | "PROFIT", string> = {
  NET_SALES: "صافي المبيعات",
  COLLECTED: "المحصّل فعلياً",
  PROFIT: "صافي الربح",
};

function resolvePlanBasisLabel(basis: CommissionStatementV2Data["planBasis"]): string {
  if (basis === "COLLECTED" || basis === "PROFIT" || basis === "NET_SALES") {
    return PLAN_BASIS_LABEL[basis];
  }
  return PLAN_BASIS_LABEL.NET_SALES;
}

function resolvePayoutStatusLabel(d: CommissionStatementV2Data): string {
  if (d.payoutStatus === "standalone_paid" || d.standaloneVoucherNumber) {
    return d.standaloneVoucherNumber
      ? `صُرفت مستقلة — سند ${d.standaloneVoucherNumber}`
      : "صُرفت مستقلة";
  }
  if (d.payoutStatus === "payroll_paid") {
    return d.payrollRunId
      ? `صُرفت ضمن مسيّر الرواتب #${d.payrollRunId}`
      : "صُرفت ضمن مسيّر الرواتب";
  }
  if (d.payoutStatus === "payroll_captured" || d.payrollRunId != null) {
    return d.payrollRunId
      ? `مُدرجة في مسيّر الرواتب #${d.payrollRunId}`
      : "مُدرجة في مسيّر الرواتب";
  }
  if (d.payoutStatus === "approved_pending" || d.statusLabel === "معتمدة") {
    return "معتمدة — بانتظار الصرف";
  }
  return "مسوّدة قيد المراجعة";
}

function resolvePayoutFooterNote(d: CommissionStatementV2Data): string {
  if (d.payoutStatus === "standalone_paid" || d.standaloneVoucherNumber) {
    const vText = d.standaloneVoucherNumber
      ? `بسند صرف مستقل رقم ${d.standaloneVoucherNumber}`
      : "عبر مسار الصرف المستقل";
    const dateText = d.standalonePaidAt ? ` بتاريخ ${d.standalonePaidAt}` : "";
    return `تم صرف هذه العمولة بشكل مستقل ${vText}${dateText} دون التداخل مع مسيّر الرواتب.`;
  }
  if (d.payoutStatus === "payroll_paid") {
    return `تم صرف هذه العمولة ضمن مسيّر رواتب شهر ${d.period}${d.payrollRunId ? ` (#${d.payrollRunId})` : ""}.`;
  }
  if (d.payoutStatus === "payroll_captured" || d.payrollRunId != null) {
    return `أُدرجت هذه العمولة في مسيّر رواتب شهر ${d.period}${d.payrollRunId ? ` (#${d.payrollRunId})` : ""} — هذا الكشف بيان احتساب لا سند صرف.`;
  }
  return "بيان احتساب عمولات شهري — يُصرف عبر مسيّر الرواتب الشهري أو عبر مسار الصرف المستقل بعد الاعتماد.";
}

function num(v: string | number | null | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export function printCommissionStatementV2(d: CommissionStatementV2Data): boolean {
  const basisLabel = resolvePlanBasisLabel(d.planBasis);
  const payoutLabel = resolvePayoutStatusLabel(d);
  const footerNote = resolvePayoutFooterNote(d);

  const header = pageHeader(
    {
      title: "كشف عمولة مبيعات",
      subtitle: `احتساب شهري (${basisLabel}) — بعد المرتجعات والمرحَّل والحوافز والاستردادات`,
      fields: [
        { label: "رقم التشغيلة", value: `CR-${d.runId}` },
        { label: "الشهر", value: d.period },
        { label: "حالة الصرف", value: payoutLabel },
        ...(d.computedAt ? [{ label: "تاريخ الاحتساب", value: d.computedAt }] : []),
      ],
      badge: {
        label: d.statusLabel,
        color: d.statusLabel === "معتمدة" ? "#0D6B52" : "#B7791F",
      },
      barcode: resolveDocBarcode("CR", String(d.runId), d.barcode, d.barcodePlacement),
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
      title: "خطة العمولة",
      variant: "gray",
      fields: [
        { label: "الخطة", value: `${d.planName} (${basisLabel})` },
        {
          label: "النمط",
          value:
            d.tierMode === "TARGET_PCT"
              ? "شرائح بنسبة تحقيق الهدف"
              : "شرائح بمبلغ المبيعات",
        },
        {
          label: "الشريحة المطبَّقة",
          value: d.tierApplied
            ? `من ${fmt(d.tierThreshold ?? "0")}${d.tierMode === "TARGET_PCT" ? "٪" : " د.ع"} ← ${Number(d.ratePct)}٪`
            : "لم تُبلغ أي شريحة",
        },
      ],
    },
  ]);

  const table = docTableV2(
    [
      { key: "sales", label: "المبيعات", width: 100 },
      { key: "returns", label: "المرتجعات (−)", width: 100, color: "#B42318" },
      { key: "carryIn", label: "مرحَّل سابق", width: 90 },
      { key: "base", label: "القاعدة الفعلية", width: 110, emphasize: true },
      { key: "target", label: "الهدف", width: 100 },
      { key: "ach", label: "الإنجاز", width: 70 },
      { key: "rate", label: "النسبة", width: 60 },
      { key: "bonus", label: "مكافأة", width: 80 },
    ],
    [
      {
        sales: fmt(d.baseSales),
        returns: num(d.baseReturns) > 0 ? `−${fmt(d.baseReturns)}` : "—",
        carryIn: num(d.carryIn) !== 0 ? fmt(d.carryIn) : "—",
        base: fmt(d.effectiveBase),
        target: d.targetAmount != null ? fmt(d.targetAmount) : "—",
        ach: d.achievementPct != null ? `${Number(d.achievementPct)}٪` : "—",
        rate: d.tierApplied ? `${Number(d.ratePct)}٪` : "—",
        bonus: num(d.fixedBonus) > 0 ? fmt(d.fixedBonus) : "—",
      },
    ],
    { hideIndex: true },
  );

  // تفصيل المكوّنات الإضافية (عمولة الفواتير / حوافز الأنشطة / حافز الدرج / الاسترداد العكسي / الديون المعدومة)
  const breakdownItems: { label: string; detail: string; amount: string; color?: string }[] = [];
  if (num(d.perInvoiceCommission) > 0) {
    breakdownItems.push({
      label: "عمولة الفاتورة الواحدة المقطوعة",
      detail: d.eligibleInvoiceShareCount
        ? `مجموع الحصص المؤهّلة: ${Number(d.eligibleInvoiceShareCount).toFixed(2)}`
        : "فواتير مؤهّلة",
      amount: `+${fmt(d.perInvoiceCommission!)} د.ع`,
      color: "#0D6B52",
    });
  }
  if (num(d.activityBounties?.workOrderBounty) > 0) {
    breakdownItems.push({
      label: "حوافز أوامر الشغل",
      detail: "مكافأة مقطوعة عن أوامر الشغل المنجزة",
      amount: `+${fmt(d.activityBounties!.workOrderBounty!)} د.ع`,
      color: "#0D6B52",
    });
  }
  if (num(d.activityBounties?.fulfillerBounty) > 0) {
    breakdownItems.push({
      label: "حوافز طلبات المتجر",
      detail: "مكافأة مقطوعة عن الطلبات المجهّزة",
      amount: `+${fmt(d.activityBounties!.fulfillerBounty!)} د.ع`,
      color: "#0D6B52",
    });
  } else if (
    num(d.activityBounties?.totalBounties) > 0 &&
    num(d.activityBounties?.workOrderBounty) === 0
  ) {
    breakdownItems.push({
      label: "حوافز الأنشطة",
      detail: "مكافآت الأنشطة المنجزة",
      amount: `+${fmt(d.activityBounties!.totalBounties!)} د.ع`,
      color: "#0D6B52",
    });
  }
  if (num(d.cashierBonus?.bonusAmount) > 0) {
    breakdownItems.push({
      label: "حافز مطابقة درج الكاشير",
      detail: "مطابقة الصندوق ضمن سقف التسامح المعتمد",
      amount: `+${fmt(d.cashierBonus!.bonusAmount!)} د.ع`,
      color: "#0D6B52",
    });
  }
  if (num(d.badDebtWriteOffs) > 0) {
    breakdownItems.push({
      label: "خصم الديون المعدومة المشطوبة",
      detail: "ذمم مشطوبة مخصومة من وعاء الاحتساب",
      amount: `−${fmt(d.badDebtWriteOffs!)} د.ع`,
      color: "#B42318",
    });
  }
  if (num(d.historicalClawback) > 0) {
    breakdownItems.push({
      label: "استرداد عكسي من أشهر سابقة",
      detail: "مرتجعات أو ديون معدومة لفواتير أشهر معتمدة سابقة",
      amount: `−${fmt(d.historicalClawback!)} د.ع`,
      color: "#B42318",
    });
  }

  const breakdownHtml =
    breakdownItems.length > 0
      ? `<div style="margin-top:8px">
          ${docTableV2(
            [
              { key: "label", label: "البند الإضافي / الاستقطاع", width: 190, emphasize: true },
              { key: "detail", label: "البيان", width: 280 },
              { key: "amount", label: "الأثر المالي", width: 130, numeric: true, rawHtml: true },
            ],
            breakdownItems.map((b) => ({
              label: b.label,
              detail: b.detail,
              amount: `<span style="color:${b.color ?? "#000"};font-weight:800">${esc(b.amount)}</span>`,
            })),
            { hideIndex: true },
          )}
        </div>`
      : "";

  const consignNote =
    num(d.consignDeduction) > 0
      ? `<div style="margin-top:8px;padding:6px 14px;border:1px dashed #B7791F;border-radius:4px;background:#FFFBEB">
          <span style="font-size:10.75px;font-weight:800;color:#B7791F">يُستثنى من الوعاء — حصص مودِعي الأمانة: </span>
          <span style="font-size:12.25px;font-weight:800;color:#B7791F;direction:ltr;unicode-bidi:isolate">−${esc(fmt(d.consignDeduction ?? "0"))} د.ع</span>
          <span style="font-size:10.25px;color:#000"> — العمولة تُحتسب على الهامش لا على قيمة بضاعة الغير المباعة برسم الأمانة.</span>
        </div>`
      : "";

  const carryNote =
    num(d.carryOut) !== 0
      ? `<div style="margin-top:8px;padding:6px 14px;border:1px dashed #B42318;border-radius:4px;background:#FEF3F2">
          <span style="font-size:10.75px;font-weight:800;color:#B42318">مرحَّل للشهر التالي: </span>
          <span style="font-size:12.25px;font-weight:800;color:#B42318;direction:ltr;unicode-bidi:isolate">${esc(fmt(d.carryOut))} د.ع</span>
          <span style="font-size:10.25px;color:#000"> — عجز الشهر (مرتجعات تفوق المبيعات) يُخصم من وعاء الأشهر القادمة، لا من الراتب.</span>
        </div>`
      : "";

  const grand = grandTotalBar("العمولة المستحقّة عن الشهر", fmt(d.commissionAmount), { big: true });
  const absAmount = Math.abs(num(d.commissionAmount)).toFixed(2);
  const tafqit =
    num(d.commissionAmount) < 0
      ? tafqitLine(`استرداد عكسي بذمة الموظف: ${formatArabicMoneyWords(absAmount)}`)
      : tafqitLine(formatArabicMoneyWords(d.commissionAmount));

  const signatures = `<div style="margin-top:30px;display:flex;justify-content:space-between;gap:24px">
    ${["الموظف", "المحاسب", "المدير المفوَّض"]
      .map(
        (l) => `<div style="flex:1;text-align:center">
          <div style="height:34px"></div>
          <div style="border-top:1px solid #0F1613;padding-top:5px;font-size:10.25px;color:#000;font-weight:600">${esc(l)}</div>
        </div>`,
      )
      .join("")}
  </div>
  <div style="margin-top:10px;font-size:9.75px;color:#525252">${esc(footerNote)}</div>`;

  const body = `${pageBodyOpen()}${header}${cards}${table}${breakdownHtml}${consignNote}${carryNote}${grand}${tafqit}${signatures}${pageBodyClose()}${pageFooter(d.settings, { rightText: `REF CR-${d.runId}/${d.period}` })}`;
  return openPrintWindow(wrapA4Doc(`كشف عمولة ${d.employeeName} — ${d.period}`, body));
}

/**
 * بناء مستند كشف عمولة الموظف الحراري 80مم (متوافق مع طابعة WebUSB وجسر الخادم والمتصفح).
 */
export function buildCommissionStatementThermalDoc(
  d: CommissionStatementV2Data,
): PrintDoc {
  const basisLabel = resolvePlanBasisLabel(d.planBasis);
  const payoutLabel = resolvePayoutStatusLabel(d);
  const footerNote = resolvePayoutFooterNote(d);

  const meta: string[] = [
    `رقم التشغيلة: CR-${d.runId}`,
    `الفترة: ${d.period}`,
    `الموظف: ${d.employeeName}`,
    ...(d.position ? [`الوظيفة: ${d.position}`] : []),
    ...(d.branchName ? [`الفرع: ${d.branchName}`] : []),
    `الخطة: ${d.planName} (${basisLabel})`,
    `حالة الصرف: ${payoutLabel}`,
    ...(d.computedAt ? [`تاريخ الاحتساب: ${d.computedAt}`] : []),
  ];

  const totals: NonNullable<PrintDoc["totals"]> = [
    { label: "المبيعات", value: `${fmt(d.baseSales)} د.ع` },
  ];
  if (num(d.baseReturns) > 0) {
    totals.push({ label: "المرتجعات", value: `−${fmt(d.baseReturns)} د.ع` });
  }
  if (num(d.consignDeduction) > 0) {
    totals.push({ label: "خصم بضاعة الأمانة", value: `−${fmt(d.consignDeduction!)} د.ع` });
  }
  if (num(d.badDebtWriteOffs) > 0) {
    totals.push({ label: "ديون معدومة مشطوبة", value: `−${fmt(d.badDebtWriteOffs!)} د.ع` });
  }
  if (num(d.carryIn) !== 0) {
    totals.push({ label: "مرحَّل سابق", value: `${fmt(d.carryIn)} د.ع` });
  }
  totals.push({ label: "القاعدة الفعلية", value: `${fmt(d.effectiveBase)} د.ع` });
  if (d.targetAmount != null) {
    totals.push({
      label: "الهدف / الإنجاز",
      value: `${fmt(d.targetAmount)} د.ع${d.achievementPct != null ? ` (${Number(d.achievementPct).toFixed(1)}٪)` : ""}`,
    });
  }
  if (d.tierApplied) {
    totals.push({
      label: "الشريحة المطبَّقة",
      value: `${Number(d.ratePct)}٪${num(d.fixedBonus) > 0 ? ` + ${fmt(d.fixedBonus)}` : ""}`,
    });
  }
  if (num(d.perInvoiceCommission) > 0) {
    totals.push({
      label: "عمولة الفواتير المقطوعة",
      value: `+${fmt(d.perInvoiceCommission!)} د.ع`,
    });
  }
  if (num(d.activityBounties?.totalBounties) > 0) {
    totals.push({
      label: "حوافز الأنشطة",
      value: `+${fmt(d.activityBounties!.totalBounties!)} د.ع`,
    });
  }
  if (num(d.cashierBonus?.bonusAmount) > 0) {
    totals.push({
      label: "حافز مطابقة الدرج",
      value: `+${fmt(d.cashierBonus!.bonusAmount!)} د.ع`,
    });
  }
  if (num(d.historicalClawback) > 0) {
    totals.push({
      label: "استرداد عكسي (أشهر سابقة)",
      value: `−${fmt(d.historicalClawback!)} د.ع`,
    });
  }
  totals.push({
    label: "العمولة المستحقّة",
    value: `${fmt(d.commissionAmount)} د.ع`,
    emphasize: true,
  });
  if (num(d.carryOut) !== 0) {
    totals.push({ label: "مرحَّل للشهر التالي", value: `${fmt(d.carryOut)} د.ع` });
  }

  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: "كشف عمولة مبيعات",
    subtitle: d.statusLabel,
    meta,
    totals,
    footer: `${footerNote}\nتوقيع الموظف: ____________   توقيع المحاسب: ____________`,
  };
}

/** طباعة كشف عمولة الموظف على الطابعة الحرارية 80مم (أو نافذة 80مم). */
export function printCommissionStatementThermal(
  d: CommissionStatementV2Data,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildCommissionStatementThermalDoc(d), options);
}
