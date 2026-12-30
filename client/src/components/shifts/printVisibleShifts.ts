import { printReportDoc } from "@/lib/printing/reportDoc";
import { fmt } from "@/lib/money";
import { fmtBaghdadDateTime } from "@/lib/date";
import { SHIFT_STATION_TYPE_LABELS, SHIFT_STATUS_LABELS } from "@shared/terms";

const STATUS_LABEL: Record<string, string> = SHIFT_STATUS_LABELS;
const SHIFT_TYPE_LABEL: Record<string, string> = SHIFT_STATION_TYPE_LABELS;

export interface PrintableShiftRow {
  id: number;
  userId: number;
  userName?: string | null;
  shiftType: string;
  branchId: number;
  openedAt: string | number | Date | null | undefined;
  closedAt: string | number | Date | null | undefined;
  expectedCash?: string | number | null;
  variance?: string | number | null;
  status: string;
}

export function printVisibleShiftsReport<T extends PrintableShiftRow>(args: {
  rows: T[];
  total: number;
  from: number;
  to: number;
  branchLabel: string;
  dateFrom: string;
  dateTo: string;
  query: string;
  status: string;
  shiftType: string;
  varianceState: string;
  branchName: (branchId: number) => string;
  isBlindProtected: (row: T) => boolean;
  blindLabel: string;
}): boolean {
  const filterLabels = [
    args.query.trim() ? `بحث: ${args.query.trim()}` : null,
    args.status ? `الحالة: ${STATUS_LABEL[args.status] ?? args.status}` : null,
    args.shiftType ? `النوع: ${SHIFT_TYPE_LABEL[args.shiftType] ?? args.shiftType}` : null,
    args.varianceState === "WITH_VARIANCE"
      ? "المطابقة: بفرق نقدي"
      : args.varianceState === "MATCHED"
        ? "المطابقة: مطابقة"
        : args.varianceState === "UNRECONCILED"
          ? "المطابقة: غير محسوبة"
          : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return printReportDoc({
    title: "سجلّ الورديات",
    headerExtra: [
      { label: "الفرع", value: args.branchLabel },
      {
        label: "الفترة",
        value:
          args.dateFrom || args.dateTo
            ? `${args.dateFrom || "البداية"} — ${args.dateTo || "اليوم"}`
            : "كل الفترات",
      },
      {
        label: "نطاق الطباعة",
        value: args.total === 0 ? "لا نتائج" : `${args.from}–${args.to} من ${args.total}`,
      },
      ...(filterLabels ? [{ label: "الفلاتر", value: filterLabels }] : []),
    ],
    note: "تطبع هذه النسخة الصفحة المعروضة المطابقة للفلاتر. استخدم تصدير Excel للحصول على جميع الصفوف المطابقة.",
    columns: [
      { key: "id", label: "#" },
      { key: "employee", label: "الموظف" },
      { key: "type", label: "النوع" },
      { key: "branch", label: "الفرع" },
      { key: "opened", label: "فُتحت" },
      { key: "closed", label: "أُغلقت" },
      { key: "expected", label: "المتوقع", align: "left" },
      { key: "variance", label: "الفرق", align: "left" },
      { key: "status", label: "الحالة" },
    ],
    rows: args.rows.map((row) => ({
      id: String(row.id),
      employee: row.userName ?? `#${row.userId}`,
      type: SHIFT_TYPE_LABEL[row.shiftType] ?? row.shiftType,
      branch: args.branchName(row.branchId),
      opened: fmtBaghdadDateTime(row.openedAt),
      closed: fmtBaghdadDateTime(row.closedAt),
      expected: args.isBlindProtected(row)
        ? args.blindLabel
        : row.expectedCash != null
          ? fmt(row.expectedCash)
          : "—",
      variance: args.isBlindProtected(row)
        ? args.blindLabel
        : row.variance != null
          ? fmt(row.variance)
          : "—",
      status: STATUS_LABEL[row.status] ?? row.status,
    })),
  });
}
