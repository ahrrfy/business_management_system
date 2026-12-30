import { ATTENDANCE_STATE_LABELS as STATE_LABEL } from "@shared/hr";
/* ============================================================================
 * كشف حضور الموظف — A4 بالتصميم المرجعي V2
 * (client/src/lib/printing/printAttendanceStatement.ts)
 *
 * قرار المالك (٣١/٧): «أريد لكل يوم ساعاته من ساعة إلى ساعة وأجر الساعة لهذا اليوم»،
 * و«المجموع التراكميّ لأيام الشهر هو الراتب الذي يستحقّه».
 *
 * الكشف يعرض صفّاً لكل يوم دوام بحالته، فيرى الموظف **سببَ** أجره لا رقمه فقط —
 * ويرى المديرُ الأيامَ الموسومة «يحتاج تصحيح» قبل إغلاق الشهر.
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
} from "./docHtml";
import { esc, fmt, openPrintWindow, type PrintWindowOptions } from "./brand";
import { printDoc, type PrintDoc, type PrintResult } from "./print";
import { formatArabicMoneyWords } from "./tafqit";
import { D, round2 } from "@/lib/money";
import { formatDurationArabic, type AttendanceSession } from "@shared/attendanceHours";

export interface StatementAdvanceLine {
  id?: number;
  voucherNumber?: string | null;
  amount?: string;
  remaining?: string;
  deductedInRun?: string;
  deducted?: string;
  dueAmount?: string;
  sourceType?: string | null;
  payrollPeriod?: string | null;
  grantedAt?: string | null;
  status?: string | null;
  note?: string | null;
}

export interface StatementAdvancesSummary {
  totalDue: string;
  totalDeducted: string;
  lines: StatementAdvanceLine[];
}

export interface StatementDay {
  date: string;
  dayName: string;
  scheduledHours: string;
  attendedHours: string;
  countedHours: string;
  overtimeHours: string;
  rate: string;
  amount: string;
  overtimeAmount?: string;
  totalAmount?: string;
  state:
    | "present"
    | "absent"
    | "open"
    | "inProgress"
    | "paidLeave"
    | "unpaidLeave"
    | "beforeStart"
    | "restDay"
    | "restWorked";
  checkIn?: string | null;
  checkOut?: string | null;
  checkOutNextDay?: boolean;
  sessions?: AttendanceSession[];
  breakMinutes?: number;
  cleanNotes?: string;
  needsReview?: boolean;
}

export interface AttendanceStatementData {
  employeeName: string;
  employeeId: number;
  position?: string | null;
  department?: string | null;
  branchName?: string | null;
  period: string;
  from: string;
  to: string;
  totals: {
    scheduledHours: string;
    scheduledHoursToDate?: string;
    isPartialMonth?: boolean;
    payableHours: string;
    unpaidHours: string;
    basePay: string;
    overtimeHours: string;
    overtimePay: string;
    absentDays: number;
    openDays?: number;
    unpaidLeaveDays: number;
    shortHours: string;
    reviewDays: number;
  };
  /** المستحقّ الفعليّ عن الشهر وأساسُه (من الخادم) — غيابهما ⇒ حساب الحضور كما كان. */
  amountDue?: string;
  dueBasis?: "hourly" | "exempt" | "attendance" | "fixedSalary" | "payrollSnapshot";
  /**
   * لقطةُ الشهر المصروف (ق٣) — وجودُها يعني أن `amountDue` مجمَّدٌ من المسيّر. الورقة
   * المطبوعة تُسلَّم للموظف بيده، فيلزمها أن تقول **صراحةً** إنها تعرض ما صُرف لا ما
   * يُشتقّ اليوم، وأن تُظهر الصافي المدفوع وما استُقطع منه.
   */
  payrollSnapshot?: {
    status: "approved" | "paid";
    gross: string;
    allowances: string;
    overtime: string;
    commission: string;
    deductions: string;
    net: string;
  } | null;
  advances?: StatementAdvancesSummary | null;
  settings?: CompanySettings;
}


export function printAttendanceStatement(d: AttendanceStatementData, days: StatementDay[]): boolean {
  const header = pageHeader(
    {
      title: "كشف حضور ودوام الموظف",
      subtitle: "تفصيل يوميّ واضح — أوقات الدخول والانصراف، فترات الدوام والاستراحات، صافي الساعات، وأجر كل يوم",
      fields: [
        { label: "الشهر", value: d.period },
        { label: "الفترة", value: `${d.from} ← ${d.to}` },
      ],
      badge: d.totals.reviewDays > 0
        ? { label: `${d.totals.reviewDays} يوم يحتاج مراجعة`, color: "#B7791F" }
        : { label: "مكتمل", color: "#0D6B52" },
    },
    d.settings,
  );

  const cards = infoCards([
    {
      title: "بيانات الموظف",
      variant: "green",
      fields: [
        { label: "الاسم", value: d.employeeName },
        { label: "الرقم الوظيفي", value: `EMP-${d.employeeId}` },
        { label: "الوظيفة", value: d.position || "—" },
        { label: "القسم", value: d.department || "—" },
        { label: "الفرع", value: d.branchName || "—" },
      ],
    },
    {
      title: "ملخّص دوام الشهر",
      variant: "gray",
      fields: [
        d.totals.isPartialMonth && d.totals.scheduledHoursToDate
          ? {
              label: "ساعات الدوام المطلوبة حتى اليوم",
              value: `${fmt(d.totals.scheduledHoursToDate)} ساعة (من ${fmt(d.totals.scheduledHours)} للشهر)`,
            }
          : { label: "ساعات الدوام المطلوبة", value: `${fmt(d.totals.scheduledHours)} ساعة` },
        { label: "الساعات المدفوعة المستحقّة", value: `${fmt(d.totals.payableHours)} ساعة` },
        { label: "أيام الغياب", value: `${d.totals.absentDays} يوم` },
        { label: "إجازة بلا راتب", value: `${d.totals.unpaidLeaveDays} يوم` },
        { label: "نقص الساعات اليومي", value: `${fmt(d.totals.shortHours)} ساعة` },
        { label: "الساعات الإضافية (أوفر تايم)", value: `${fmt(d.totals.overtimeHours)} ساعة` },
      ],
    },
  ]);

  const table = docTableV2(
    [
      { key: "date", label: "التاريخ", width: 74 },
      { key: "day", label: "اليوم", width: 58 },
      { key: "checkIn", label: "الدخول", width: 50 },
      { key: "checkOut", label: "الانصراف", width: 52 },
      { key: "sched", label: "المطلوب", width: 46 },
      { key: "counted", label: "صافي العمل", width: 54 },
      { key: "ot", label: "إضافي", width: 46 },
      { key: "rate", label: "سعر الساعة", width: 68 },
      { key: "amount", label: "أجر الدوام", width: 72 },
      { key: "otAmount", label: "أجر الإضافي", width: 70 },
      { key: "total", label: "إجمالي اليوم", width: 80, emphasize: true },
      { key: "state", label: "الحالة والفترات", width: 100 },
    ],
    days.map((x) => {
      const multiSessions =
        x.sessions && x.sessions.length > 1
          ? ` (${x.sessions.map((s) => `${s.checkIn}←${s.checkOut ?? "؟"}`).join("، ")}${x.breakMinutes && x.breakMinutes > 0 ? ` · استراحة/زمنية ${formatDurationArabic(x.breakMinutes)}` : ""})`
          : x.breakMinutes && x.breakMinutes > 0
            ? ` (استراحة/زمنية ${formatDurationArabic(x.breakMinutes)})`
            : "";
      return {
        date: x.date,
        day: x.dayName,
        checkIn: x.checkIn ?? "—",
        checkOut: x.checkOut ? `${x.checkOut}${x.checkOutNextDay ? " (+1)" : ""}` : "—",
        sched: fmt(x.scheduledHours),
        counted: fmt(x.countedHours),
        ot: Number(x.overtimeHours) > 0 ? fmt(x.overtimeHours) : "—",
        rate: fmt(x.rate),
        amount: fmt(x.amount),
        otAmount: Number(x.overtimeAmount ?? 0) > 0 ? fmt(x.overtimeAmount!) : "—",
        total: fmt(x.totalAmount ?? x.amount),
        state: `${STATE_LABEL[x.state]}${multiSessions}${x.needsReview ? " (يحتاج مراجعة)" : ""}`,
      };
    }),
    { hideIndex: true },
  );

  const otNote =
    Number(d.totals.overtimePay) > 0
      ? `<div style="margin-top:8px;padding:6px 14px;border:1px dashed #0D6B52;border-radius:4px;background:#F0FDF4">
          <span style="font-size:10.75px;font-weight:800;color:#0D6B52">أوفر تايم (بندٌ مستقلّ): </span>
          <span style="font-size:12.25px;font-weight:800;color:#0D6B52;direction:ltr;unicode-bidi:isolate">${esc(fmt(d.totals.overtimePay))} د.ع</span>
          <span style="font-size:10.25px;color:#000"> — ${esc(fmt(d.totals.overtimeHours))} ساعة فوق المقرَّر اليوميّ، لا تدخل الأجر الأساس.</span>
        </div>`
      : "";

  const exemptNote =
    d.dueBasis === "exempt"
      ? `<div style="margin-top:8px;padding:6px 14px;border:1px dashed #B7791F;border-radius:4px;background:#FFFBEB">
          <span style="font-size:10.75px;font-weight:800;color:#B7791F">راتب ثابت — لا يخضع للحضور: </span>
          <span style="font-size:10.25px;color:#000">يُصرف راتبه ومخصّصاته كاملةً بلا احتساب ساعات. الجدول أعلاه للاطّلاع لا للاحتساب.</span>
        </div>`
      : "";

  /*
   * الشهر المصروف (ق٣): الورقة تُسلَّم بيد الموظف، فتقول صراحةً إن الرقم **من المسيّر** لا
   * مشتقٌّ من راتبٍ وجدولٍ قد تغيّرا بعده — وتُظهر معه الصافي المدفوع وما استُقطع، وإلّا
   * قُرئ الفرقُ بين الإجماليّ وما قبضه بيده خطأً في النظام أو نقصاً في حقّه.
   */
  const snap = d.payrollSnapshot;
  const adv = d.advances;
  const hasAdvances =
    !!adv &&
    (adv.lines.length > 0 ||
      D(adv.totalDue || 0).gt(0) ||
      D(adv.totalDeducted || 0).gt(0));
  const advDeductionAmt = hasAdvances
    ? round2(D(snap ? (adv!.totalDeducted || adv!.totalDue || 0) : (adv!.totalDue || adv!.totalDeducted || 0)))
    : D(0);

  const advancesHtml = hasAdvances
    ? `<div style="margin-top:8px">
        <div style="font-size:11px;font-weight:800;margin-bottom:4px;color:#8A1F11">السلف والاستقطاعات لشهر ${esc(d.period)}:</div>
        ${
          adv!.lines.length > 0
            ? docTableV2(
                [
                  { key: "voucher", label: "رقم السند / السلفة", width: 130 },
                  { key: "desc", label: "البيان / التصنيف", width: 220 },
                  { key: "deducted", label: snap ? "المستقطع فعلياً" : "المستحق للاستقطاع", width: 120, color: "#B42318" },
                  { key: "rem", label: "المتبقي", width: 110 },
                ],
                adv!.lines.map((l) => ({
                  voucher: l.voucherNumber || (l.id != null ? `ADV-${l.id}` : "—"),
                  desc: [
                    l.sourceType === "INSTALLMENT_LOAN"
                      ? "قسط قرض"
                      : l.sourceType === "OTHER_DEDUCTION"
                        ? "ذمة أخرى"
                        : "سلفة راتبية",
                    l.note || "",
                  ]
                    .filter(Boolean)
                    .join(" — "),
                  deducted: `−${fmt(
                    snap
                      ? (l.deductedInRun ?? l.deducted ?? l.dueAmount ?? l.amount ?? "0")
                      : (l.dueAmount ?? l.deducted ?? l.deductedInRun ?? l.amount ?? "0"),
                  )}`,
                  rem: l.remaining != null ? fmt(l.remaining) : "—",
                })),
                { hideIndex: true },
              )
            : `<div style="padding:6px 12px;border:1px solid #FECACA;border-radius:4px;background:#FEF2F2;font-size:10.5px;font-weight:700;color:#991B1B">إجمالي السلف المستقطعة / المستحقة: −${esc(fmt(advDeductionAmt.toFixed(2)))} د.ع</div>`
        }
      </div>`
    : "";

  const frozenNote = snap
    ? `<div style="margin-top:8px;padding:6px 14px;border:1px dashed #1D4ED8;border-radius:4px;background:#EFF6FF">
          <span style="font-size:10.75px;font-weight:800;color:#1D4ED8">الشهر ${snap.status === "paid" ? "مدفوع" : "معتمد"} — الأرقام من المسيّر: </span>
          <span style="font-size:10.25px;color:#000">هذه أرقام مسيّر الشهر كما اعتُمدت، لا تتغيّر بتعديلٍ لاحق على الراتب أو الجدول. الأجر الإجماليّ ${esc(fmt(snap.gross))} د.ع${Number(snap.overtime) > 0 ? ` + أوفر تايم ${esc(fmt(snap.overtime))} د.ع` : ""}${Number(snap.commission) > 0 ? ` + عمولة ${esc(fmt(snap.commission))} د.ع` : ""}${Number(snap.deductions) > 0 ? `، استقطاع ${esc(fmt(snap.deductions))} د.ع` : ""} ⇐ <b>الصافي ${esc(fmt(snap.net))} د.ع</b>. الجدول أعلاه تفصيلٌ للاطّلاع.</span>
        </div>`
    : "";

  const reviewNote =
    d.totals.reviewDays > 0
      ? `<div style="margin-top:8px;padding:6px 14px;border:1px dashed #B7791F;border-radius:4px;background:#FFFBEB">
          <span style="font-size:10.75px;font-weight:800;color:#B7791F">${d.totals.reviewDays} يوم يحتاج تصحيح: </span>
          <span style="font-size:10.25px;color:#000">بصمةُ خروجٍ ناقصة أو ساعاتٌ تجاوزت السقف المعقول — تُصحَّح أوقاتها يدوياً قبل اعتماد المسيّر.</span>
        </div>`
      : "";

  /*
   * المستحقّ من الخادم بأساسه — لا مجموعَ حساب الحضور دائماً: المُعفى (راتبٌ ثابت) يُطبَع
   * له راتبُه لا صفرُ بصماته، ومن كان الأجر بالحضور معطَّلاً عنه يُطبَع له ما سيُصرف فعلاً.
   * وفي الشهر المجمّد نعرض الصافي الحقيقي `snap.net` بعد السلف والاستقطاعات.
   */
  const grossDueAmount = d.amountDue ?? String(Number(d.totals.basePay) + Number(d.totals.overtimePay));
  const netFinalAmount = snap
    ? snap.net
    : advDeductionAmt.gt(0)
      ? round2(D(grossDueAmount).minus(advDeductionAmt)).toFixed(2)
      : grossDueAmount;
  const dueLabel = snap
    ? `الصافي المستحقّ / المصروف (من مسيّر ${snap.status === "paid" ? "مدفوع" : "معتمد"})`
    : advDeductionAmt.gt(0)
      ? "صافي المستحقّ المتوقع بعد السلف والاستقطاعات"
      : d.dueBasis === "exempt"
        ? "الراتب الثابت المستحقّ عن الشهر (لا يخضع للحضور)"
        : d.dueBasis === "fixedSalary"
          ? "الراتب الثابت المستحقّ عن الشهر (الأجر بالحضور غير مفعَّل)"
          : d.dueBasis === "hourly"
            ? "الأجر المستحقّ عن الشهر (بالساعة من سجلّ الحضور)"
            : "الأجر المستحقّ عن الشهر (أساس + أوفر تايم)";
  const grand = grandTotalBar(dueLabel, fmt(netFinalAmount), { big: true });
  const tafqit = tafqitLine(formatArabicMoneyWords(D(netFinalAmount).abs().toFixed(2)));

  const signatures = `<div style="margin-top:26px;display:flex;justify-content:space-between;gap:24px">
    ${["الموظف", "مسؤول الموارد البشرية", "المدير المفوَّض"]
      .map(
        (l) => `<div style="flex:1;text-align:center">
          <div style="height:32px"></div>
          <div style="border-top:1px solid #0F1613;padding-top:5px;font-size:10.25px;color:#000;font-weight:600">${esc(l)}</div>
        </div>`,
      )
      .join("")}
  </div>
  <div style="margin-top:10px;font-size:10px;color:#333">كشفُ احتسابٍ من سجلّ البصمات — الصرف عبر مسيّر الرواتب الشهري باعتماده المزدوج.</div>`;

  const body = `${pageBodyOpen()}${header}${cards}${table}${otNote}${exemptNote}${frozenNote}${advancesHtml}${reviewNote}${grand}${tafqit}${signatures}${pageBodyClose()}${pageFooter(
    d.settings,
    { rightText: `المرجع: حضور ${d.period} · موظف ${d.employeeId}` },
  )}`;
  return openPrintWindow(wrapA4Doc(`كشف حضور ${d.employeeName} — ${d.period}`, body, { orientation: "landscape" }));
}

export function buildAttendanceStatementThermalDoc(
  d: AttendanceStatementData,
  _days?: StatementDay[],
): PrintDoc {
  const snap = d.payrollSnapshot;
  const adv = d.advances;
  const grossDue = d.amountDue ?? String(Number(d.totals.basePay) + Number(d.totals.overtimePay));
  const advAmt = adv
    ? round2(D(snap ? (adv.totalDeducted || adv.totalDue || 0) : (adv.totalDue || adv.totalDeducted || 0)))
    : D(0);
  const netFinal = snap
    ? snap.net
    : advAmt.gt(0)
      ? round2(D(grossDue).minus(advAmt)).toFixed(2)
      : grossDue;

  const meta: string[] = [
    `الموظف: ${d.employeeName} (EMP-${d.employeeId})`,
    `الشهر: ${d.period} (${d.from} ← ${d.to})`,
    ...(d.branchName ? [`الفرع: ${d.branchName}`] : []),
    ...(d.position ? [`الوظيفة: ${d.position}`] : []),
    `ساعات الدوام المطلوبة: ${fmt(d.totals.scheduledHours)} س`,
    `الساعات المدفوعة: ${fmt(d.totals.payableHours)} س`,
    ...(Number(d.totals.overtimeHours) > 0 ? [`العمل الإضافي: ${fmt(d.totals.overtimeHours)} س`] : []),
    ...(d.totals.absentDays > 0 ? [`أيام الغياب: ${d.totals.absentDays} يوم`] : []),
    ...(snap ? [`الحالة: مسيّر ${snap.status === "paid" ? "مدفوع" : "معتمد"} (مجمّد)`] : []),
  ];

  const rows: string[][] = [
    ["إجمالي الأجر المستحق", `${fmt(snap ? snap.gross : grossDue)} د.ع`],
    ...(snap && D(snap.overtime).gt(0) ? [["العمل الإضافي", `+${fmt(snap.overtime)} د.ع`]] : []),
    ...(snap && D(snap.commission).gt(0) ? [["العمولة", `+${fmt(snap.commission)} د.ع`]] : []),
    ...(snap && D(snap.deductions).gt(0) ? [["استقطاعات المسيّر", `−${fmt(snap.deductions)} د.ع`]] : []),
    ...(adv?.lines ?? []).map((l) => [
      `سلفة ${l.voucherNumber || (l.id != null ? `#${l.id}` : "")}`,
      `−${fmt(
        snap
          ? (l.deductedInRun ?? l.deducted ?? l.dueAmount ?? l.amount ?? "0")
          : (l.dueAmount ?? l.deducted ?? l.deductedInRun ?? l.amount ?? "0"),
      )} د.ع`,
    ]),
  ];

  return {
    kind: "opening",
    title: "ملخص كشف الحضور والراتب",
    subtitle: `شهر ${d.period}`,
    meta,
    columns: ["البند", "القيمة"],
    rows,
    totals: [
      ...(advAmt.gt(0) ? [{ label: "إجمالي السلف والاستقطاعات", value: `−${fmt(advAmt.toFixed(2))} د.ع` }] : []),
      {
        label: snap ? "الصافي المصروف / المعتمد" : advAmt.gt(0) ? "الصافي المتوقع بعد السلف" : "الأجر المستحق",
        value: `${fmt(netFinal)} د.ع`,
        emphasize: true,
      },
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(D(netFinal).abs().toFixed(2)) },
    ],
    barcodeSet: {
      qrPayload: `ATT:${d.period}:EMP-${d.employeeId}`,
      barcode128: `ATT-${d.period.replace("-", "")}-E${d.employeeId}`,
      displayLabel: `كشف حضور ${d.period} — ${d.employeeName}`,
    },
    footer: "توقيع الموظف بالاطّلاع: ____________________",
  };
}

export async function printAttendanceStatementThermal(
  d: AttendanceStatementData,
  days?: StatementDay[],
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildAttendanceStatementThermalDoc(d, days), options);
}
