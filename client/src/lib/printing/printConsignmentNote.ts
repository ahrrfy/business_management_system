// بضاعة الأمانة (ش٢) — طباعة سند حركة أمانة (إيداع/سحب/استبدال) A4 عبر أغلفة docHtml الموحدة.
// بلا أيّ مجموع ماليّ (بضاعة لا فاتورة) — عدد القطع فقط + توقيعان. esc() على كل حقل حرّ.
import { BRAND, esc, openPrintWindow } from "./brand";
import { fmtBaghdadDate } from "../date";
import { fmtQty } from "@shared/quantityFormat";
import { docBarcode } from "@shared/documentNumber";
import { D } from "@/lib/money";
import { printedItemSummary } from "./printedItemSummary";
import {
  docTableV2,
  infoCards,
  pageBodyClose,
  pageBodyOpen,
  pageFooter,
  pageHeader,
  wrapA4Doc,
  type DocTableCol,
} from "./docHtml";

export interface ConsignmentNoteForPrint {
  noteNumber: string;
  noteType: "DEPOSIT" | "WITHDRAW" | "EXCHANGE";
  consignorName: string;
  consignorPhone?: string | null;
  notes?: string | null;
  createdAt: string | Date;
  lines: Array<{
    lineDirection: "IN" | "OUT";
    productName: string;
    sku: string | null;
    unitName?: string | null;
    quantity: string;
    baseQuantity: number;
  }>;
  barcode?: boolean;
}

const TYPE_AR: Record<string, string> = {
  DEPOSIT: "إيداع بضاعة",
  WITHDRAW: "سحب بضاعة",
  EXCHANGE: "استبدال بضاعة",
};

export function printConsignmentNote(note: ConsignmentNoteForPrint): boolean {
  const showDir = note.noteType === "EXCHANGE";
  const dateStr = fmtBaghdadDate(note.createdAt);
  const netBase = note.lines.reduce(
    (s, l) => (l.lineDirection === "IN" ? s.plus(D(l.baseQuantity)) : s.minus(D(l.baseQuantity))),
    D(0),
  );

  const header = pageHeader({
    title: `سند ${TYPE_AR[note.noteType] ?? "أمانة"}`,
    fields: [
      { label: "رقم السند", value: note.noteNumber },
      { label: "التاريخ", value: dateStr },
    ],
    barcode: note.barcode === false ? null : { value: docBarcode("CNS", note.noteNumber), placement: "beside" },
  });

  const cards = infoCards([
    {
      title: "بيانات المودِع",
      variant: "green",
      fields: [
        { label: "الاسم", value: note.consignorName },
        ...(note.consignorPhone ? [{ label: "الهاتف", value: note.consignorPhone }] : []),
      ],
    },
    {
      title: "ملخص الحركة",
      variant: "gray",
      fields: [
        { label: "نوع السند", value: TYPE_AR[note.noteType] ?? "أمانة" },
        {
          label: "إجمالي القطع (الوحدة الأساس)",
          value: showDir ? `صافي ${fmtQty(netBase)}` : fmtQty(netBase.abs()),
        },
      ],
    },
  ]);

  const cols: DocTableCol[] = [
    ...(showDir ? [{ key: "dir", label: "الاتجاه", width: 64, rawHtml: true }] : []),
    { key: "name", label: "المنتج" },
    { key: "sku", label: "الرمز", width: 110 },
    { key: "qty", label: "الكمية", width: 76, emphasize: true },
  ];
  const rows = note.lines.map((l) => ({
    dir: `<span style="display:inline-block;border-radius:4px;padding:1px 6px;font-size:10px;font-weight:700;${l.lineDirection === "IN" ? "background:#DCFCE7;color:#166534" : "background:#FEE2E2;color:#991B1B"}">${l.lineDirection === "IN" ? "إيداع" : "سحب"}</span>`,
    name: l.productName,
    sku: l.sku ?? "—",
    qty: fmtQty(l.quantity),
  }));

  const summaryStrip = note.lines.length > 0
    ? `<div style="margin-top:4px;padding:4px 10px;background:${BRAND.bgWarm};border:1px solid ${BRAND.border};border-radius:4px;font-size:10.5px;font-weight:800;color:${BRAND.ink}">${esc(printedItemSummary(note.lines.map((l) => ({ quantity: l.quantity, unitName: l.unitName ?? null }))))}</div>`
    : "";

  const notesHtml = note.notes
    ? `<div style="margin-top:10px;padding:8px 12px;border:1px solid ${BRAND.border};border-radius:4px;font-size:11.5px"><b>ملاحظات:</b> ${esc(note.notes)}</div>`
    : "";

  const signs = `<div style="display:grid;grid-template-columns:1fr 1fr;gap:40px;margin-top:34px;break-inside:avoid;page-break-inside:avoid">
    <div style="text-align:center"><div style="height:28px"></div><div style="border-top:1.5px solid ${BRAND.ink};padding-top:6px;font-size:12px;font-weight:700">أمين المخزن / المستلِم</div></div>
    <div style="text-align:center"><div style="height:28px"></div><div style="border-top:1.5px solid ${BRAND.ink};padding-top:6px;font-size:12px;font-weight:700">المودِع</div></div>
  </div>`;

  const noteClause = `<div style="margin-top:10px;font-size:10.5px;color:${BRAND.textFaint};text-align:center">هذه البضاعة أمانة برسم البيع — ملكيتها للمودِع حتى بيعها.</div>`;

  const body = `${pageBodyOpen()}${header}${cards}${docTableV2(cols, rows)}${summaryStrip}${notesHtml}<div style="break-inside:avoid;page-break-inside:avoid">${signs}${noteClause}</div>${pageBodyClose()}${pageFooter(undefined, { rightText: `المرجع: ${note.noteNumber}` })}`;
  return openPrintWindow(wrapA4Doc(`سند أمانة ${note.noteNumber}`, body));
}
