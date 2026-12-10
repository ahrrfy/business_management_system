import { D, round2 } from "../../money";
import { BRAND as B, fmt, openPrintWindow } from "../brand";
import {
  agingSummaryBars,
  docFooter,
  docHeader,
  docTable,
  wrapA4Doc,
} from "../docHtml";

export interface ARAgingPrintData {
  date: string;
  filters?: string;
  rows: {
    name: string;
    d0_30: number;
    d31_60: number;
    d61_90: number;
    d91p: number;
    unpaidTotal: number;
    unbucketed?: number;
    currentBalance: number;
  }[];
  totals: {
    d0_30: number;
    d31_60: number;
    d61_90: number;
    d91p: number;
    unpaidTotal: number;
    unbucketed?: number;
    currentBalance: number;
  };
}

export function printARAging(d: ARAgingPrintData): void {
  const cols = [
    { key: "name", label: "العميل" },
    { key: "d0_30", label: "0–30 يوم", width: "17mm", align: "left" as const },
    { key: "d31_60", label: "31–60 يوم", width: "17mm", align: "left" as const },
    { key: "d61_90", label: "61–90 يوم", width: "17mm", align: "left" as const },
    { key: "d91p", label: "أكثر من 90", width: "17mm", align: "left" as const },
    { key: "unpaid", label: "غير المسدّد", width: "20mm", align: "left" as const, bold: true },
    { key: "unbucketed", label: "غير مفوتر/افتتاحي", width: "22mm", align: "left" as const },
    { key: "balance", label: "الرصيد الحالي", width: "20mm", align: "left" as const, bold: true },
  ];
  const rows = d.rows.map((r) => {
    const unbucketedDec =
      r.unbucketed != null
        ? round2(D(r.unbucketed))
        : round2(D(r.currentBalance).minus(D(r.unpaidTotal)));
    return {
      name: r.name,
      d0_30: r.d0_30 ? fmt(r.d0_30) : "—",
      d31_60: r.d31_60 ? fmt(r.d31_60) : "—",
      d61_90: r.d61_90 ? fmt(r.d61_90) : "—",
      d91p: r.d91p ? fmt(r.d91p) : "—",
      unpaid: fmt(r.unpaidTotal),
      unbucketed: !unbucketedDec.isZero() ? fmt(unbucketedDec.toFixed(2)) : "—",
      balance: fmt(r.currentBalance),
    };
  });

  const t = d.totals;
  const pcts = [
    { label: "0–30", val: t.d0_30, color: "#1A9B78" },
    { label: "31–60", val: t.d31_60, color: "#3B82F6" },
    { label: "61–90", val: t.d61_90, color: "#CC7E3F" },
    { label: ">90", val: t.d91p, color: "#DC2626" },
  ];

  const unbucketedTotal =
    t.unbucketed != null
      ? round2(D(t.unbucketed)).toFixed(2)
      : round2(D(t.currentBalance).minus(D(t.unpaidTotal))).toFixed(2);
  const totalsRow = `<div style="display:flex;background:${B.green};color:#fff;border-radius:0 0 4px 4px;
    padding:2.5mm 3mm;font-size:10px;font-weight:700;margin-top:0;margin-bottom:4mm;">
    <span style="flex:1;">الإجمالي</span>
    <span style="width:17mm;text-align:left;">${fmt(t.d0_30)}</span>
    <span style="width:17mm;text-align:left;">${fmt(t.d31_60)}</span>
    <span style="width:17mm;text-align:left;">${fmt(t.d61_90)}</span>
    <span style="width:17mm;text-align:left;">${fmt(t.d91p)}</span>
    <span style="width:20mm;text-align:left;font-size:11px;">${fmt(t.unpaidTotal)}</span>
    <span style="width:22mm;text-align:left;">${fmt(unbucketedTotal)}</span>
    <span style="width:20mm;text-align:left;">${fmt(t.currentBalance)}</span>
  </div>`;

  const body = [
    docHeader(
      "تقرير أعمار الذمم المدينة",
      undefined,
      d.date,
      d.filters ? [{ label: "الفلاتر", value: d.filters }] : undefined,
    ),
    agingSummaryBars(pcts, t.unpaidTotal),
    docTable(cols, rows, false),
    totalsRow,
    docFooter(),
  ].join("");

  openPrintWindow(wrapA4Doc("أعمار الذمم المدينة", body));
}

export interface APAgingPrintData {
  date: string;
  filters?: string;
  rows: {
    name: string;
    d0_30: number;
    d31_60: number;
    d61_90: number;
    d91p: number;
    unpaidTotal: number;
    unbucketed?: number;
    currentBalance: number;
  }[];
  totals: {
    d0_30: number;
    d31_60: number;
    d61_90: number;
    d91p: number;
    unpaidTotal: number;
    unbucketed?: number;
    currentBalance: number;
  };
}

export function printAPAging(d: APAgingPrintData): void {
  const cols = [
    { key: "name", label: "المورد" },
    { key: "d0_30", label: "0–30 يوم", width: "17mm", align: "left" as const },
    { key: "d31_60", label: "31–60 يوم", width: "17mm", align: "left" as const },
    { key: "d61_90", label: "61–90 يوم", width: "17mm", align: "left" as const },
    { key: "d91p", label: "أكثر من 90", width: "17mm", align: "left" as const },
    { key: "unpaid", label: "إجمالي مستحق", width: "20mm", align: "left" as const, bold: true },
    { key: "unbucketed", label: "غير مفوتر/افتتاحي", width: "22mm", align: "left" as const },
    { key: "balance", label: "الرصيد", width: "20mm", align: "left" as const, bold: true },
  ];
  const rows = d.rows.map((r) => {
    const unbucketedDec =
      r.unbucketed != null
        ? round2(D(r.unbucketed))
        : round2(D(r.currentBalance).minus(D(r.unpaidTotal)));
    return {
      name: r.name,
      d0_30: r.d0_30 ? fmt(r.d0_30) : "—",
      d31_60: r.d31_60 ? fmt(r.d31_60) : "—",
      d61_90: r.d61_90 ? fmt(r.d61_90) : "—",
      d91p: r.d91p ? fmt(r.d91p) : "—",
      unpaid: fmt(r.unpaidTotal),
      unbucketed: !unbucketedDec.isZero() ? fmt(unbucketedDec.toFixed(2)) : "—",
      balance: fmt(r.currentBalance),
    };
  });

  const t = d.totals;
  const pcts = [
    { label: "0–30", val: t.d0_30, color: "#1A9B78" },
    { label: "31–60", val: t.d31_60, color: "#3B82F6" },
    { label: "61–90", val: t.d61_90, color: "#CC7E3F" },
    { label: ">90", val: t.d91p, color: "#DC2626" },
  ];

  const unbucketedTotal =
    t.unbucketed != null
      ? round2(D(t.unbucketed)).toFixed(2)
      : round2(D(t.currentBalance).minus(D(t.unpaidTotal))).toFixed(2);
  const totalsRow = `<div style="display:flex;background:#DC2626;color:#fff;border-radius:0 0 4px 4px;
    padding:2.5mm 3mm;font-size:10px;font-weight:700;margin-top:0;margin-bottom:4mm;">
    <span style="flex:1;">الإجمالي</span>
    <span style="width:17mm;text-align:left;">${fmt(t.d0_30)}</span>
    <span style="width:17mm;text-align:left;">${fmt(t.d31_60)}</span>
    <span style="width:17mm;text-align:left;">${fmt(t.d61_90)}</span>
    <span style="width:17mm;text-align:left;">${fmt(t.d91p)}</span>
    <span style="width:20mm;text-align:left;font-size:11px;">${fmt(t.unpaidTotal)}</span>
    <span style="width:22mm;text-align:left;">${fmt(unbucketedTotal)}</span>
    <span style="width:20mm;text-align:left;">${fmt(t.currentBalance)}</span>
  </div>`;

  const body = [
    docHeader(
      "تقرير أعمار الذمم الدائنة",
      undefined,
      d.date,
      d.filters ? [{ label: "الفلاتر", value: d.filters }] : undefined,
    ),
    agingSummaryBars(pcts, t.unpaidTotal),
    docTable(cols, rows, false),
    totalsRow,
    docFooter(),
  ].join("");

  openPrintWindow(wrapA4Doc("أعمار الذمم الدائنة", body));
}
