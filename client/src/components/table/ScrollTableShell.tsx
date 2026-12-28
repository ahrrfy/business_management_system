// ScrollTableShell — حاوية جدول بارتفاع مقيّد بحجم الشاشة + ترويسة لاصقة + تمرير داخلي.
//
// لماذا: كانت صفحات القوائم تعرض الجدول كاملاً فتطول الصفحة ويُمرَّر المستند كلّه (يغيب
// رأس الجدول عند النزول، ويصعب الوصول لشريط الأدوات/الترقيم). هذه الحاوية تحبس الجدول في
// صندوق ارتفاعه نسبةٌ من الشاشة (الافتراضي ≈ ما بعد الترويسة والشريط)، فيُمرَّر **داخلها**
// والترويسة (thead th) تلتصق أعلاها دائماً. RTL آمنة (تمرير منطقي).
//
// الاستعمال: لُفّ أي <table> بها بدل <div className="overflow-x-auto rounded-md border">:
//   <ScrollTableShell><table>…</table></ScrollTableShell>
// تُطبَّق الترويسة اللاصقة على أي thead th بالوراثة (لا حاجة لتعديل thead كل صفحة).
import * as React from "react";
import { cn } from "@/lib/utils";
import { TableColumnVisibility } from "@/components/table/TableColumnVisibility";

export function ScrollTableShell({
  children,
  className,
  /** صنف الارتفاع الأقصى — الافتراضي يترك مكاناً للترويسة وشريط الأدوات والترقيم المدمج. */
  maxHeightClass = "max-h-[calc(100dvh-11rem)]",
  /** حدّ + زوايا مُدوَّرة. اجعلها false حين تكون الحاوية داخل بطاقة (Card) لها حدّها أصلاً. */
  bordered = true,
  /** تعطّلها DataTable لأنه يملك قائمة أعمدة مرتبطة بحالة TanStack الخاصة به. */
  showColumnVisibility = true,
}: {
  children: React.ReactNode;
  className?: string;
  maxHeightClass?: string;
  bordered?: boolean;
  showColumnVisibility?: boolean;
}) {
  const tableRef = React.useRef<HTMLDivElement>(null);
  return (
    <div className={cn("space-y-1.5", className)}>
      {showColumnVisibility && <TableColumnVisibility containerRef={tableRef} />}
      <div
        ref={tableRef}
        data-column-visibility-host
        className={cn(
          "print-table-shell relative overflow-auto bg-card",
          bordered && "rounded-xl border border-border/80 shadow-[0_2px_8px_-2px_rgba(15,23,42,0.05),inset_0_1px_0_rgba(255,255,255,0.72)] dark:shadow-[0_6px_18px_-6px_rgba(0,0,0,0.42),inset_0_1px_0_rgba(255,255,255,0.06)]",
          maxHeightClass,
          // ترويسة لاصقة بنمط macOS Finder/Numbers: زجاج مضبب ناعم (z-20 فوق الأعمدة اللاصقة z-10) وخلفية مصمتة عند الطباعة.
          "[&_thead_th]:sticky [&_thead_th]:top-[var(--table-sticky-top,0px)] [&_thead_th]:z-20 [&_thead_th]:bg-muted/95 [&_thead_th]:backdrop-blur-md dark:[&_thead_th]:bg-[#172131]/95 print:[&_thead_th]:static print:[&_thead_th]:bg-muted print:[&_thead_th]:backdrop-blur-none [&_thead_th]:shadow-[0_1px_0_var(--border)]",
          "[&_tbody_tr:nth-child(even):not([data-selected=true])]:bg-muted/18 [&_tbody_tr]:transition-colors [&_tbody_tr:not([data-selected=true]):hover]:bg-[#007aff]/[0.05] dark:[&_tbody_tr:not([data-selected=true]):hover]:bg-[#0a84ff]/[0.09] [&_tbody_tr[data-selected=true]]:bg-[#007aff]/[0.11] dark:[&_tbody_tr[data-selected=true]]:bg-[#0a84ff]/[0.18]",
          "data-[table-density=compact]:[&_th]:!py-1.5 data-[table-density=compact]:[&_td]:!py-1.5 data-[table-density=compact]:[&_tbody_tr]:text-xs",
        )}
      >
        {children}
      </div>
    </div>
  );
}
