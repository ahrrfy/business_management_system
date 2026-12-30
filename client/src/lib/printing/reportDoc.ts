// طابعة A4 عامّة موحّدة لكل تقارير «مركز التقارير» — قيمة مضافة خبيرة (نمط عالمي متّسق).
// تبني مستند A4 بقالب الشركة (شعار + رأس + بطاقات وصفية + جدول + صندوق ملخّص + تذييل) عبر
// بُناة docHtml المشتركة نفسها التي تستعملها الفاتورة/الكشف ⇒ كل تقرير يُطبع بالهوية ذاتها بدالة
// واحدة بدل دالةٍ لكل تقرير. لا تلمس القوالب الخاصّة (الفاتورة/الكشف/الأعمار) — هي مستقلّة.
//
// الاستعمال النموذجي من أي صفحة تقرير:
//   printReportDoc({
//     title: "تقرير المبيعات",
//     headerExtra: [{ label: "الفترة", value: "2026-06-01 — 2026-06-30" }, { label: "الفرع", value: "الكل" }],
//     columns: [{ key: "num", label: "رقم" }, { key: "total", label: "الإجمالي", align: "left" }],
//     rows: [{ num: "INV-1", total: "1,000 د.ع" }],
//     summary: [{ label: "الإجمالي", value: "1,000 د.ع", large: true, bold: true }],
//   });
import { openPrintWindow } from "./brand";
import { fmtBaghdadDateTime } from "../date";
import { notify } from "@/lib/notify";
import {
  wrapA4Doc,
  docHeader,
  docMeta,
  docTable,
  docSummary,
  tafqitLine,
  docFooter,
  type TableCol,
  type MetaSection,
  type SummaryItem,
  type DocHeaderBarcode,
  type CompanySettings,
} from "./docHtml";
import { BRAND, esc } from "./brand";

export interface ReportDocInput {
  /** عنوان التقرير (يظهر في شارة الرأس). */
  title: string;
  /** رقم مستند اختياري. */
  docNum?: string | null;
  /** باركود رقم المستند (اختياري، إن لم يُمرّر وكان docNum موجوداً يُولّد تلقائياً Model 1). */
  barcode?: DocHeaderBarcode | string | boolean | null;
  /** موضع الباركود: بجانب رقم المستند ('beside') أو تحته ('below'). */
  barcodePlacement?: 'beside' | 'below';
  /** تاريخ الإصدار (نصّ معروض)؛ الافتراضي = اليوم بالـar-IQ. */
  docDate?: string | null;
  /** أسطر إضافية في رأس المستند (الفترة/الفرع/الفلاتر النشطة). */
  headerExtra?: { label: string; value: string }[];
  /** اسم المستخدم الذي أصدر الطباعة (اختياري). */
  printedBy?: string | null;
  /** تنويه/افتراضات يظهر أسفل الرأس (للقوائم المالية المبسّطة مثلاً). */
  note?: string;
  /** بطاقات وصفية اختيارية (خضراء/برتقالية) — معلومات الطرف أو ملخّص الفلاتر. */
  meta?: MetaSection[];
  /** إعدادات هوية المنشأة المخصصة للمستند. */
  companySettings?: CompanySettings;
  /** أعمدة الجدول. */
  columns: TableCol[];
  /** صفوف الجدول (قيم نصّية جاهزة العرض — نسّق الأموال قبل التمرير). */
  rows: Record<string, string>[];
  /** صندوق الملخّص المالي (يمين)؛ آخر عنصر بـlarge=true يأخذ الخلفية الخضراء. */
  summary?: SummaryItem[];
  /** سطر التفقيط (المبلغ كتابةً) يُعرض أسفل صندوق الملخّص في إطاره المخصّص. */
  tafqit?: string | null;
  /** تسمية سطر التفقيط (الافتراضي: «المبلغ كتابةً (تفقيطاً):»). */
  tafqitLabel?: string;
  /** خانات توقيع رسمية أسفل المستند (توقيع العميل / المخول بالمكتبة / الاعتماد). */
  signatures?: SignatureItem[];
  /** إظهار عمود التسلسل «م». الافتراضي true. */
  showIndex?: boolean;
  /** نصّ يظهر حين لا صفوف (بدل جدول فارغ). */
  emptyText?: string;
  /** أفقي للجداول العريضة كي تبقى التفاصيل مقروءة على A4. */
  orientation?: "portrait" | "landscape";
  /**
   * عند حجب النافذة المنبثقة (المتصفّح يمنع popup)، هل نعرض `notify.err` مركزياً؟
   * الافتراضي true — قبل هذا كان كل مستدعٍ يكتب المعالجة يدوياً (`if (!res.ok) notify.err(...)`)
   * أو ينسى فتُطبع الرسالة صامتة على console وحده. مرّر false إذا أردت التعامل يدوياً.
   */
  notifyOnBlock?: boolean;
}

export interface SignatureItem {
  label: string;
  name?: string;
  subtext?: string;
}

/** تنويه احترافي (شريط خفيف) — يُستعمل للافتراضات/حدود التقرير. */
function noteBlock(note: string): string {
  return `<div style="margin-bottom:4mm;padding:2.5mm 3.5mm;background:${BRAND.orangePale};
    border:1px solid ${BRAND.orangeLight};border-radius:4px;border-inline-start:3px solid ${BRAND.orange};
    font-size:10px;color:${BRAND.orangeDark};line-height:1.6;">${esc(note)}</div>`;
}

/** خانات التوقيع والاعتماد الرسمية */
function docSignatures(sigs: SignatureItem[]): string {
  if (!sigs || sigs.length === 0) return "";
  const cols = sigs
    .map(
      (s) => `
      <div style="flex: 1; max-width: 45%; text-align: center;">
        <div style="font-size: 10.5px; font-weight: 700; color: ${BRAND.text}; margin-bottom: 12mm;">
          ${esc(s.label)}
        </div>
        <div style="border-top: 1px solid ${BRAND.text}; padding-top: 2mm; font-size: 10px; color: ${BRAND.textMuted};">
          ${s.name ? esc(s.name) : s.subtext ? esc(s.subtext) : "الاسم والتوقيع: ____________________"}
        </div>
      </div>`,
    )
    .join("");

  return `<div style="display: flex; justify-content: space-between; gap: 16mm; margin-top: 12mm; margin-bottom: 6mm; padding: 0 4mm; break-inside: avoid; page-break-inside: avoid;">${cols}</div>`;
}

/**
 * يبني مستند A4 ويفتح نافذة الطباعة. يعيد false إن حُجبت النافذة المنبثقة (ليُبلَّغ المستخدم).
 * المحتوى: رأس الشركة → تنويه (اختياري) → بطاقات وصفية (اختياري) → جدول → عدد السجلات → صندوق ملخّص (اختياري) → خانات توقيع (اختياري) → تذييل.
 */
export function printReportDoc(input: ReportDocInput): boolean {
  const date = input.docDate ?? fmtBaghdadDateTime(new Date());
  const headerExtra = [
    ...(input.headerExtra ?? []),
    ...(input.printedBy?.trim() ? [{ label: "طُبع بواسطة", value: input.printedBy.trim() }] : []),
  ];
  const head = docHeader(
    input.title,
    input.docNum ?? null,
    date,
    headerExtra.length ? headerExtra : undefined,
    input.barcode,
    input.barcodePlacement,
    input.companySettings,
  );
  const note = input.note ? noteBlock(input.note) : "";
  const meta = input.meta && input.meta.length ? docMeta(input.meta) : "";
  const showIndex = input.showIndex !== false;
  const effectiveCols = input.columns.length + (showIndex ? 1 : 0);
  const orientation = input.orientation ?? (effectiveCols >= 7 ? "landscape" : "portrait");

  let table: string;
  if (input.rows.length === 0) {
    table = `<div style="padding:14mm 4mm;text-align:center;color:${BRAND.textFaint};
      border:1px dashed ${BRAND.border};border-radius:6px;margin-bottom:5mm;font-size:11px;">
      ${esc(input.emptyText ?? "لا بيانات في هذا النطاق.")}</div>`;
  } else {
    table = `${docTable(input.columns, input.rows, showIndex)}<div style="margin-top:6px;font-size:10px;color:#333;font-weight:700;text-align:right">عدد السجلات المعروضة: <span dir="ltr" style="unicode-bidi:isolate;font-variant-numeric:tabular-nums">${input.rows.length}</span></div>`;
  }

  const summary = input.summary && input.summary.length ? docSummary(input.summary) : "";
  const tafqit = input.tafqit ? tafqitLine(input.tafqit, input.tafqitLabel) : "";
  const signatures = input.signatures && input.signatures.length ? docSignatures(input.signatures) : "";
  const closingBlock =
    summary || tafqit || signatures
      ? `<div style="break-inside:avoid;page-break-inside:avoid">${summary}${tafqit}${signatures}</div>`
      : "";

  const body = `${head}${note}${meta}${table}${closingBlock}${docFooter(input.companySettings)}`;
  const ok = openPrintWindow(wrapA4Doc(input.title, body, { orientation }));
  if (!ok && input.notifyOnBlock !== false) {
    // رسالة عربية موحّدة عبر كل الشاشات — قبل هذا كان بعضها يعرض alert("popup blocked")،
    // وبعضها يخذل صامتاً، والمستخدم يحتار: هل تمّت الطباعة؟ الأمانة تقتضي إبلاغاً واضحاً.
    notify.err("لم تُفتح نافذة الطباعة — افسح مانع النوافذ المنبثقة في متصفّحك وأعد المحاولة.");
  }
  return ok;
}
