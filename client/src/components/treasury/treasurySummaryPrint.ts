import { fmtAr } from "@/lib/money";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printDayCloseThermal } from "@/lib/printing/thermalAdminReceipts";

export interface TreasuryComparisonPrintRow {
  branchName: string;
  drawer: number;
  drawerBlindProtected: boolean;
  treasury: number;
}

export function printTreasurySummaryThermal(params: {
  branchLabel: string;
  periodLabel: string;
  totalIn: string;
  totalOut: string;
  net: string;
  hideTreasury: boolean;
  totalTreasuryAll: string;
  totalDrawerAll: string;
  printedBy: string | null;
}): void {
  void printDayCloseThermal({
    title: "ملخص أرصدة الخزينة والأدراج",
    periodLabel: params.periodLabel,
    branchLabel: params.branchLabel,
    totalIn: params.totalIn,
    totalOut: params.totalOut,
    net: params.net,
    closingBalance: params.hideTreasury ? null : params.totalTreasuryAll,
    extraTotals: [
      {
        label: "إجمالي نقد الأدراج",
        value: `${fmtAr(params.totalDrawerAll)} د.ع`,
      },
    ],
    printedBy: params.printedBy,
  });
}

export function printTreasurySummaryA4(params: {
  branchLabel: string;
  periodLabel: string;
  hideTreasury: boolean;
  totalDrawerAll: string;
  totalTreasuryAll: string;
  comparisonRows: TreasuryComparisonPrintRow[];
}): void {
  printReportDoc({
    title: "ملخص أرصدة الخزينة والأدراج",
    headerExtra: [
      { label: "الفرع", value: params.branchLabel },
      { label: "الفترة", value: params.periodLabel },
    ],
    columns: [
      { key: "branch", label: "الفرع" },
      { key: "drawer", label: "نقد الأدراج", align: "left" },
      { key: "treasury", label: "رصيد الخزينة", align: "left" },
    ],
    rows: params.comparisonRows.map((c) => ({
      branch: c.branchName,
      drawer: c.drawerBlindProtected
        ? "محجوب للجرد الأعمى"
        : `${fmtAr(c.drawer)} د.ع`,
      treasury: params.hideTreasury ? "—" : `${fmtAr(c.treasury)} د.ع`,
    })),
    summary: [
      {
        label: "إجمالي نقد الأدراج",
        value: `${fmtAr(params.totalDrawerAll)} د.ع`,
      },
      ...(!params.hideTreasury
        ? [
            {
              label: "إجمالي رصيد الخزينة",
              value: `${fmtAr(params.totalTreasuryAll)} د.ع`,
              bold: true,
              large: true,
            },
          ]
        : []),
    ],
  });
}
