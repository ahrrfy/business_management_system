/* ============================================================================
 * تقرير الحضور الشهريّ لكل الموظفين — A4 عرضيّ (landscape)
 * (client/src/lib/printing/printMonthlyAttendance.ts)
 *
 * أعمدةٌ كثيرة ⇒ صفحةٌ عرضية، وأرقامٌ بمنزلتين ثابتتين ومحاذاةٍ يسارية موحّدة
 * (tabular) فتُقرأ الأعمدة رأسياً بلا تعثّر.
 * ========================================================================== */
import {
  docTableV2,
  grandTotalBar,
  pageBodyClose,
  pageBodyOpen,
  pageFooter,
  pageHeader,
  tafqitLine,
  wrapA4Doc,
  type CompanySettings,
} from "./docHtml";
import { fmt, openPrintWindow, type PrintWindowOptions } from "./brand";
import { printDoc, type PrintDoc, type PrintResult } from "./print";
import { formatArabicMoneyWords } from "./tafqit";
import { D } from "@/lib/money";

export interface MonthlyRow {
  employeeId: number;
  employeeName: string;
  position?: string | null;
  department?: string | null;
  scheduledHours: string;
  payableHours: string;
  absentDays: number;
  unpaidLeaveDays: number;
  overtimeHours: string;
  restWorkedHours: string;
  hourlyRate: string;
  totalDue: string;
  advancesDue?: string;
  advancesDeducted?: string;
  netPayable?: string;
  frozen?: boolean;
  reviewDays: number;
}

export interface MonthlyAttendanceData {
  period: string;
  branchLabel?: string | null;
  rows: MonthlyRow[];
  totals: {
    employees: number;
    payableHours: string;
    overtimeHours: string;
    restWorkedHours: string;
    absentDays: number;
    reviewDays: number;
    totalDue: string;
    advancesDue?: string;
    netPayable?: string;
  };
  settings?: CompanySettings;
}

const h2 = (v: string | number) => D(v ?? 0).toFixed(2);
const rowAdvDecimal = (r: MonthlyRow) =>
  r.frozen
    ? D(r.advancesDeducted ?? r.advancesDue ?? 0)
    : D(r.advancesDue ?? r.advancesDeducted ?? 0);

export function printMonthlyAttendance(d: MonthlyAttendanceData): boolean {
  const header = pageHeader(
    {
      title: "تقرير الحضور والدوام الشهريّ",
      subtitle: "ملخّص شامل لجميع الموظفين — الساعات المطلوبة، الساعات المدفوعة، أيام الغياب والإجازات، الإضافي، وصافي المستحقّ",
      fields: [
        { label: "الشهر", value: d.period },
        ...(d.branchLabel ? [{ label: "الفرع", value: d.branchLabel }] : []),
        { label: "عدد الموظفين", value: String(d.totals.employees) },
      ],
      badge:
        d.totals.reviewDays > 0
          ? { label: `${d.totals.reviewDays} يوم يحتاج مراجعة`, color: "#B7791F" }
          : { label: "مكتمل", color: "#0D6B52" },
    },
    d.settings,
  );

  const hasAnyAdvances =
    D(d.totals.advancesDue ?? 0).gt(0) ||
    d.rows.some((r) => rowAdvDecimal(r).gt(0));

  const table = docTableV2(
    [
      { key: "name", label: "الموظف", width: 140 },
      { key: "dept", label: "القسم", width: 80 },
      { key: "sched", label: "ساعات مطلوبة", width: 58 },
      { key: "payable", label: "ساعات مدفوعة", width: 60, emphasize: true },
      { key: "absent", label: "غياب", width: 42 },
      { key: "leave", label: "إجازة بلا راتب", width: 54 },
      { key: "ot", label: "عمل إضافي", width: 52 },
      { key: "rest", label: "عمل يوم عطلة", width: 54 },
      { key: "rate", label: "سعر الساعة", width: 70 },
      { key: "due", label: "الأجر المستحقّ", width: 84, emphasize: !hasAnyAdvances },
      ...(hasAnyAdvances
        ? [
            { key: "adv", label: "السلف والاستقطاعات", width: 76, color: "#B42318" },
            { key: "net", label: "الصافي بعد السلف", width: 84, emphasize: true },
          ]
        : []),
      { key: "rev", label: "للمراجعة", width: 46 },
    ],
    d.rows.map((r) => {
      const advAmt = rowAdvDecimal(r);
      const netAmt = r.netPayable ?? D(r.totalDue).minus(advAmt).toFixed(2);
      return {
        name: r.employeeName,
        dept: r.department || "—",
        sched: h2(r.scheduledHours),
        payable: h2(r.payableHours),
        absent: String(r.absentDays || "—"),
        leave: String(r.unpaidLeaveDays || "—"),
        ot: D(r.overtimeHours).gt(0) ? h2(r.overtimeHours) : "—",
        rest: D(r.restWorkedHours).gt(0) ? h2(r.restWorkedHours) : "—",
        rate: fmt(r.hourlyRate),
        due: fmt(r.totalDue),
        ...(hasAnyAdvances
          ? {
              adv: advAmt.gt(0) ? `−${fmt(advAmt.toFixed(2))}` : "—",
              net: fmt(netAmt),
            }
          : {}),
        rev: String(r.reviewDays || "—"),
      };
    }),
    { hideIndex: false },
  );

  const summary = `<div style="margin-top:8px;display:flex;gap:10px;flex-wrap:wrap">
    ${[
      ["إجمالي الساعات المدفوعة", h2(d.totals.payableHours)],
      ["إجمالي الساعات الإضافية (أوفر تايم)", h2(d.totals.overtimeHours)],
      ["ساعات عمل أيام العطلة", h2(d.totals.restWorkedHours)],
      ["إجمالي أيام الغياب", String(d.totals.absentDays)],
      ...(hasAnyAdvances
        ? [["إجمالي السلف والاستقطاعات", `−${fmt(d.totals.advancesDue ?? 0)} د.ع`]]
        : []),
    ]
      .map(
        ([l, v]) => `<div style="flex:1;min-width:110px;border:1px solid #D9DDD8;border-radius:4px;padding:5px 8px">
          <div style="font-size:9.5px;color:#333333">${l}</div>
          <div style="font-size:12.5px;font-weight:800;direction:ltr;unicode-bidi:isolate">${v}</div>
        </div>`,
      )
      .join("")}
  </div>`;

  const grandAmount = hasAnyAdvances ? (d.totals.netPayable ?? d.totals.totalDue) : d.totals.totalDue;
  const grand = grandTotalBar(
    hasAnyAdvances ? "صافي الأجور المستحقّة بعد السلف" : "إجمالي الأجور المستحقّة عن الشهر",
    fmt(grandAmount),
    { big: true },
  );
  const tafqit = tafqitLine(formatArabicMoneyWords(D(grandAmount).abs().toFixed(2)));

  const note = `<div style="margin-top:10px;font-size:9.75px;color:#333333">
    يُحتسب هذا التقرير بنفس معادلة مسيّر الرواتب المعتمدة — فأرقامه مطابقة لكشف كل موظف ولما يُدفع فعلياً عند الصرف.
  </div>`;

  const closing = `<div style="break-inside:avoid;page-break-inside:avoid">${summary}${grand}${tafqit}${note}</div>`;
  const body = `${pageBodyOpen()}${header}${table}${closing}${pageBodyClose()}${pageFooter(
    d.settings,
    { rightText: `المرجع: الحضور-${d.period}` },
  )}`;
  return openPrintWindow(wrapA4Doc(`تقرير الحضور الشهريّ — ${d.period}`, body, { orientation: "landscape" }));
}

export function buildMonthlyAttendanceThermalDoc(d: MonthlyAttendanceData): PrintDoc {
  const hasAnyAdvances =
    D(d.totals.advancesDue ?? 0).gt(0) ||
    d.rows.some((r) => rowAdvDecimal(r).gt(0));
  const grandAmount = hasAnyAdvances ? (d.totals.netPayable ?? d.totals.totalDue) : d.totals.totalDue;
  return {
    kind: "zreport",
    title: "ملخص الحضور الشهري",
    subtitle: `شهر ${d.period}`,
    meta: [
      ...(d.branchLabel ? [`الفرع: ${d.branchLabel}`] : []),
      `عدد الموظفين: ${d.totals.employees}`,
      `الساعات المدفوعة: ${h2(d.totals.payableHours)} س`,
      `الساعات الإضافية: ${h2(d.totals.overtimeHours)} س`,
      `أيام الغياب: ${d.totals.absentDays} يوم`,
      ...(d.totals.reviewDays > 0 ? [`أيام للمراجعة: ${d.totals.reviewDays}`] : []),
    ],
    columns: ["الموظف", "المستحق"],
    rows: d.rows.map((r) => [
      r.employeeName,
      fmt(hasAnyAdvances ? (r.netPayable ?? r.totalDue) : r.totalDue),
    ]),
    totals: [
      { label: "إجمالي الأجور", value: `${fmt(d.totals.totalDue)} د.ع` },
      ...(hasAnyAdvances
        ? [{ label: "إجمالي السلف", value: `−${fmt(d.totals.advancesDue ?? 0)} د.ع` }]
        : []),
      {
        label: hasAnyAdvances ? "الصافي بعد السلف" : "إجمالي المستحقّ",
        value: `${fmt(grandAmount)} د.ع`,
        emphasize: true,
      },
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(D(grandAmount).abs().toFixed(2)) },
    ],
    footer: "ملخص إداري للمراجعة — تقرير الحضور الشهري",
  };
}

export async function printMonthlyAttendanceThermal(
  d: MonthlyAttendanceData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildMonthlyAttendanceThermalDoc(d), options);
}
