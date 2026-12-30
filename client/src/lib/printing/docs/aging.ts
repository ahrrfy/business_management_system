import { D, round2 } from "../../money";
import { BRAND as B, fmt, openPrintWindow } from "../brand";
import {
  agingSummaryBars,
  docFooter,
  docHeader,
  docTableV2,
  pageBodyClose,
  pageBodyOpen,
  wrapA4Doc,
  type DocTableCol,
} from "../docHtml";

type AgingNum = number | string;

export interface ARAgingPrintData {
  date: string;
  filters?: string;
  rows: {
    name: string;
    d0_30: AgingNum;
    d31_60: AgingNum;
    d61_90: AgingNum;
    d91p: AgingNum;
    unpaidTotal: AgingNum;
    unbucketed?: AgingNum;
    currentBalance: AgingNum;
  }[];
  totals: {
    d0_30: AgingNum;
    d31_60: AgingNum;
    d61_90: AgingNum;
    d91p: AgingNum;
    unpaidTotal: AgingNum;
    unbucketed?: AgingNum;
    currentBalance: AgingNum;
  };
}

function agingAmt(v: AgingNum | undefined): string {
  const d = round2(D(v ?? 0));
  return d.isZero() ? "—" : fmt(d.toFixed(2));
}

function renderAgingDoc(
  kind: "AR" | "AP",
  d: ARAgingPrintData,
): void {
  const isAR = kind === "AR";
  const partyLabel = isAR ? "العميل" : "المورد";
  const unpaidLabel = isAR ? "غير المسدّد" : "إجمالي مستحق";
  const balanceLabel = isAR ? "الرصيد الحالي" : "الرصيد";
  const totalColor = isAR ? B.greenDark : B.alert;

  const cols: DocTableCol[] = [
    { key: "name", label: partyLabel },
    { key: "d0_30", label: "0–30 يوم", width: 105 },
    { key: "d31_60", label: "31–60 يوم", width: 105 },
    { key: "d61_90", label: "61–90 يوم", width: 105 },
    { key: "d91p", label: "أكثر من 90", width: 105 },
    { key: "unpaid", label: unpaidLabel, width: 118, emphasize: true },
    { key: "unbucketed", label: "غير مفوتر/افتتاحي", width: 120 },
    { key: "balance", label: balanceLabel, width: 118, emphasize: true },
  ];
  const rows = d.rows.map((r) => {
    const unbucketedDec =
      r.unbucketed != null
        ? round2(D(r.unbucketed))
        : round2(D(r.currentBalance).minus(D(r.unpaidTotal)));
    return {
      name: r.name,
      d0_30: agingAmt(r.d0_30),
      d31_60: agingAmt(r.d31_60),
      d61_90: agingAmt(r.d61_90),
      d91p: agingAmt(r.d91p),
      unpaid: fmt(round2(D(r.unpaidTotal)).toFixed(2)),
      unbucketed: !unbucketedDec.isZero() ? fmt(unbucketedDec.toFixed(2)) : "—",
      balance: fmt(round2(D(r.currentBalance)).toFixed(2)),
    };
  });

  const t = d.totals;
  const pcts = [
    { label: "0–30", val: D(t.d0_30).toNumber(), color: "#1A9B78" },
    { label: "31–60", val: D(t.d31_60).toNumber(), color: "#3B82F6" },
    { label: "61–90", val: D(t.d61_90).toNumber(), color: "#CC7E3F" },
    { label: ">90", val: D(t.d91p).toNumber(), color: "#DC2626" },
  ];
  const unbucketedTotal =
    t.unbucketed != null
      ? round2(D(t.unbucketed)).toFixed(2)
      : round2(D(t.currentBalance).minus(D(t.unpaidTotal))).toFixed(2);

  const table = docTableV2(cols, rows, {
    hideIndex: true,
    totalsRow: {
      label: "الإجمالي",
      cells: [
        { key: "d0_30", value: fmt(round2(D(t.d0_30)).toFixed(2)), color: totalColor },
        { key: "d31_60", value: fmt(round2(D(t.d31_60)).toFixed(2)), color: totalColor },
        { key: "d61_90", value: fmt(round2(D(t.d61_90)).toFixed(2)), color: totalColor },
        { key: "d91p", value: fmt(round2(D(t.d91p)).toFixed(2)), color: totalColor },
        { key: "unpaid", value: fmt(round2(D(t.unpaidTotal)).toFixed(2)), color: totalColor, emphasize: true },
        { key: "unbucketed", value: fmt(unbucketedTotal), color: totalColor },
        { key: "balance", value: fmt(round2(D(t.currentBalance)).toFixed(2)), color: totalColor, emphasize: true },
      ],
    },
  });

  const title = isAR ? "تقرير أعمار الذمم المدينة" : "تقرير أعمار الذمم الدائنة";
  const shortTitle = isAR ? "أعمار الذمم المدينة" : "أعمار الذمم الدائنة";
  const body = `${pageBodyOpen()}${docHeader(
    title,
    undefined,
    d.date,
    d.filters ? [{ label: "الفلاتر", value: d.filters }] : undefined,
  )}${agingSummaryBars(pcts, D(t.unpaidTotal).toNumber())}${table}${pageBodyClose()}${docFooter()}`;

  openPrintWindow(wrapA4Doc(shortTitle, body, { orientation: "landscape" }));
}

export function printARAging(d: ARAgingPrintData): void {
  renderAgingDoc("AR", d);
}

export type APAgingPrintData = ARAgingPrintData;

export function printAPAging(d: APAgingPrintData): void {
  renderAgingDoc("AP", d);
}
