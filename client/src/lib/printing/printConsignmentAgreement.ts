// بضاعة الأمانة (٢٠/٧) — طباعة «اتفاقية إيداع بضاعة برسم البيع» A4.
// مستند رسمي عبر أغلفة docHtml الموحدة (wrapA4Doc + pageHeader + pageFooter).
// كل حقل حرّ يمرّ عبر esc() — سطح الطباعة يفتح نافذة بسياق التطبيق (منع XSS).
import { BRAND, CO, esc, openPrintWindow } from "./brand";
import { fmtBaghdadDate } from "../date";
import {
  infoCards,
  pageBodyClose,
  pageBodyOpen,
  pageFooter,
  pageHeader,
  wrapA4Doc,
} from "./docHtml";

export interface ConsignmentAgreementInput {
  supplierName: string;
  phone?: string | null;
  address?: string | null;
  settlementCycle: string; // MONTHLY | WEEKLY | ON_DEMAND
  abandonedAfterMonths: number;
  agreementNotes?: string | null;
}

const CYCLE_AR: Record<string, string> = {
  MONTHLY: "شهرية (أول كل شهر)",
  WEEKLY: "أسبوعية",
  ON_DEMAND: "عند الطلب",
};

/** يبني بنود الاتفاقية المرقَّمة من حقول البطاقة + البنود الثابتة. */
function clauses(input: ConsignmentAgreementInput): string[] {
  const cycle = CYCLE_AR[input.settlementCycle] ?? "شهرية";
  return [
    "البضاعة المودَعة تبقى <b>ملكاً للمودِع</b> حتى لحظة بيعها للعميل؛ لا ينشأ أيّ دين على المكتبة عند الاستلام.",
    "تُحدَّد <b>حصة المودِع</b> من ثمن كل منتج على حدة في سندات الإيداع الموقَّعة من الطرفين، وتستحقّ عند بيع القطعة.",
    "تعديل حصة أيّ منتج يسري على <b>المبيعات المقبلة فقط</b>؛ المبيعات السابقة محفوظة بقيمتها وقت البيع.",
    "<b>التلف أو الضياع</b> لبضاعة الأمانة أثناء وجودها لدى المكتبة على <b>المكتبة</b>، ويبقى حقّ المودِع في حصّته قائماً.",
    `تُجرى <b>تسوية دورية ${esc(cycle)}</b> بكشف تسوية موقَّع من الطرفين يُصرَف بموجبه المستحقّ للمودِع.`,
    "للمودِع <b>حقّ سحب أو استبدال</b> بضاعته في أيّ وقت بموجب سند سحب/استبدال موقَّع من الطرفين.",
    `البضاعة التي لم تُبَع ولم تُسحَب خلال <b>${input.abandonedAfterMonths} شهراً</b> من آخر حركة تُعدّ متروكةً؛ للمكتبة مطالبة المودِع بسحبها، وبعد إنذارين موثَّقين يُتصرَّف بها وفق هذه الاتفاقية.`,
  ];
}

export function printConsignmentAgreement(input: ConsignmentAgreementInput): boolean {
  const today = fmtBaghdadDate(new Date());
  const rows = clauses(input)
    .map(
      (c, i) =>
        `<li style="display:flex;gap:8px;padding:6px 0;border-bottom:1px dashed ${BRAND.borderLight};font-size:12px;line-height:1.85">
          <span style="flex:0 0 22px;height:22px;border-radius:50%;background:${BRAND.greenPale};color:${BRAND.green};font-weight:800;font-size:11px;display:flex;align-items:center;justify-content:center">${i + 1}</span>
          <span>${c}</span>
        </li>`,
    )
    .join("");
  const notes = (input.agreementNotes ?? "").trim();
  const notesBlock = notes
    ? `<div style="margin-top:12px;border:1px solid ${BRAND.orange};border-radius:8px;padding:9px 12px;font-size:12px">
        <div style="font-size:11px;color:${BRAND.orange};font-weight:700;margin-bottom:3px">بنود/ملاحظات خاصّة</div>
        <div>${esc(notes)}</div>
      </div>`
    : "";

  const header = pageHeader({
    title: "اتفاقية إيداع بضاعة برسم البيع",
    fields: [
      { label: "التاريخ", value: today },
      { label: "دورة التسوية", value: CYCLE_AR[input.settlementCycle] ?? "شهرية" },
    ],
  });

  const cards = infoCards([
    {
      title: "الطرف الأول (المكتبة)",
      variant: "green",
      fields: [
        { label: "الاسم التجاري", value: CO.sub },
        { label: "الاسم القانوني", value: CO.name },
        { label: "العنوان", value: CO.address },
      ],
    },
    {
      title: "الطرف الثاني (المودِع)",
      variant: "gray",
      fields: [
        { label: "الاسم", value: input.supplierName },
        ...(input.phone ? [{ label: "الهاتف", value: input.phone }] : []),
        ...(input.address ? [{ label: "العنوان", value: input.address }] : []),
      ],
    },
  ]);

  const signs = `<div style="display:grid;grid-template-columns:1fr 1fr;gap:40px;margin-top:34px;break-inside:avoid;page-break-inside:avoid">
    <div style="text-align:center"><div style="height:28px"></div><div style="border-top:1.5px solid ${BRAND.ink};padding-top:6px;font-size:12px;font-weight:700">توقيع المكتبة</div></div>
    <div style="text-align:center"><div style="height:28px"></div><div style="border-top:1.5px solid ${BRAND.ink};padding-top:6px;font-size:12px;font-weight:700">توقيع المودِع</div></div>
  </div>`;

  const body = `${pageBodyOpen()}${header}${cards}<ol style="list-style:none;margin-top:12px">${rows}</ol>${notesBlock}${signs}${pageBodyClose()}${pageFooter(undefined, { rightText: `اتفاقية أمانة · ${today}` })}`;

  return openPrintWindow(
    wrapA4Doc(`اتفاقية إيداع بضاعة برسم البيع — ${input.supplierName}`, body),
  );
}
