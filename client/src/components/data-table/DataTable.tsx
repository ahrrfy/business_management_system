// جدول بيانات موحّد فوق @tanstack/react-table — فرز بنقرة + بحث فوري + حالة فارغة.
// headless ⇒ يلتزم Tailwind/shadcn وRTL. الأعمدة typed عبر ColumnDef<T>.
//
// وضعان للترقيم والبحث:
//   • **محلّي (الافتراضي):** الصفوف كلّها في `data`؛ الترقيم والبحث في المتصفّح. صالح فقط
//     للقوائم المحدودة بطبيعتها (فروع/فئات/مستخدمون).
//   • **خادميّ (`serverPagination`):** `data` = صفحة واحدة جاءت من الخادم؛ الترقيم يُدار خارجاً.
//
// ⚠️ لماذا وُجد الوضع الخادميّ: كانت الشاشات الطويلة تمرّر `limit` **بلا `offset`** ثم تترك هذا
// المكوّن يُرقّم محلّياً فوق المقتطَع ⇒ الجدول *يبدو* مُرقَّماً بينما الصفوف بعد السقف **غير
// موجودة أصلاً** بلا أي مؤشّر (الفاتورة ٢٠١ من سقف ٢٠٠ لا تُرى ولا تُبحَث).
//
// ⚠️ **قاعدة مُلزِمة:** البحث المحلّي يُصفّي `data` وحدها = الصفحة المعروضة. فمع `serverPagination`
// **يجب** تمرير `serverSearch` (بحث خادميّ على كامل المجموعة) وإلا كان البحث أكذبَ من الاقتطاع
// (يقول «لا نتائج» وهي في صفحة أخرى). المكوّن يفرض ذلك: مع الترقيم الخادميّ يُعطَّل البحث
// المحلّي، ويُعرض حقل البحث **فقط** إن مُرِّر serverSearch.
import { Input } from "@/components/ui/input";
import {
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
  type VisibilityState,
} from "@tanstack/react-table";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronUp, ChevronDown, ChevronLeft, ChevronRight, ArrowUpDown, Columns3, Rows3, RotateCcw, AlertTriangle } from "lucide-react";
import { DataTableColumnHeader, DataTableHeaderContext } from "@/components/data-table/DataTableColumnHeader";
export { DataTableColumnHeader, DataTableHeaderContext } from "@/components/data-table/DataTableColumnHeader";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { CopyContextMenu } from "@/lib/copy/CopyContextMenu";
import { TableSkeleton, EmptyState } from "@/components/PageState";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { TablePager } from "@/components/table/TablePager";
import { cn } from "@/lib/utils";
import { WorkspaceBar, WorkspaceStatusBar } from "@/components/workspace/OperationalWorkspace";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { ActorCell } from "@/components/data-table/ActorCell";
import { LiveValue } from "@/components/financial/LiveValue";
import {
  OperationActionCell,
  OperationAttributionCell,
  OperationSubjectCell,
  OperationTimeCell,
  operationActionLabel,
  operationSubjectLabel,
  operationTimeLabel,
  type OperationAttribution,
} from "@/components/data-table/OperationAttribution";
import { columnPresentationClass, columnUsesLtrIsolate, resolveColumnPresentation, sortingFnForKind } from "@/components/data-table/columnContract";
import {
  TABLE_TFOOT_CLS,
  TABLE_GRID_HEAD_BORDER_CLS,
  TABLE_GRID_CELL_BORDER_CLS,
  TABLE_GRID_FRAME_CLS,
} from "@/components/data-table/tableStyles";

/**
 * صنفُ الصفّ: الزخرفة الشريطية **تُكتَم** حين يقدّم `getRowClassName` خلفيةً خاصّة.
 *
 * السبب: Tailwind هنا يُصدِّر `odd:bg-background` كصنفٍ عارٍ `.odd\:bg-background`
 * — أي **بنفس نوعيّة** (specificity) صنفِ الخلفية القادم من الشاشة. فالفائزُ بينهما
 * يتحدّد بترتيب المصدر في ملفّ الأنماط، وهو ترتيبٌ لا تضبطه الشاشة ولا هذا المكوّن.
 * إبقاءُ صنفَين متنازعَين على نفس الخاصّية رهانٌ على ترتيبٍ عرَضيّ؛ وكتمُ الزخرفة عند
 * وجود خلفيةٍ صريحة يجعل النتيجة **حتميّة**: ما تطلبه الشاشة هو ما يُرسَم.
 *
 * الصفوفُ بلا خلفيةٍ مخصّصة تبقى مخطّطةً كما كانت.
 */
function rowShellClass(custom: string | undefined): string {
  const hasCustomBg = !!custom && /(^|\s)(bg-|dark:bg-)/.test(custom);
  const zebra = hasCustomBg ? "" : "odd:bg-background even:bg-muted/20";
  return `border-t ${zebra} [&:not([data-selected=true]):hover]:bg-accent/35 data-[selected=true]:bg-primary/15`;
}

// نَصّ تَرويسة قابِل لِلنَسخ مِن تَعريف العَمود — لو الـheader نَصّ نَستَعمِله، وإلّا نَرجِع لِـid.
function columnHeaderText(col: { columnDef: { header?: unknown }; id: string }): string {
  const h = col.columnDef.header;
  if (typeof h === "string") return h;
  return col.id;
}

// تَحويل قيمة الخَلية إلى نَصّ آمِن لِلنَسخ — primitives فَقَط (نَتَجَنَّب JSON لِعَناصِر React).
function cellPrimitive(v: unknown): string | number | null | undefined {
  if (v === null || v === undefined) return undefined;
  const t = typeof v;
  if (t === "string" || t === "number") return v as string | number;
  if (t === "boolean") return v ? "نَعَم" : "لا";
  return undefined;
}

function extractNodePlainText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodePlainText).join(" ");
  if (React.isValidElement(node)) {
    const props = node.props as { children?: React.ReactNode; "aria-hidden"?: boolean };
    if (props?.["aria-hidden"] === true) return "";
    return extractNodePlainText(props?.children);
  }
  return "";
}

function resolveRowCellCopyValue<T>(
  row: import("@tanstack/react-table").Row<T>,
  col: import("@tanstack/react-table").Column<T, unknown>,
  renderedNode?: React.ReactNode,
): string | number | null | undefined {
  const direct = cellPrimitive(row.getValue(col.id));
  if (direct !== undefined) return direct;
  const meta = col.columnDef.meta;
  if (meta?.kind === "actions") return undefined;
  if (typeof meta?.exportValue === "function") {
    const exp = cellPrimitive(meta.exportValue(row.original));
    if (exp !== undefined) return exp;
  }
  if (renderedNode !== undefined) {
    const txt = extractNodePlainText(renderedNode).replace(/\s+/g, " ").trim();
    return txt || undefined;
  }
  const targetCell = row.getAllCells().find((c) => c.column.id === col.id);
  if (targetCell && typeof col.columnDef.cell === "function") {
    try {
      const node = col.columnDef.cell(targetCell.getContext());
      const txt = extractNodePlainText(node).replace(/\s+/g, " ").trim();
      return txt || undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// عَقد التَحديد المُتَعَدِّد الاختِياري — يَتَوافَق مَع useRowSelection في SelectionBar.
export type DataTableSelection<K> = {
  selected: Set<K>;
  toggle: (id: K) => void;
  isSelected: (id: K) => boolean;
  count: number;
  // اختِياري — لو وُجد نُمَرِّر «تَحديد كل المَرئي» مَع شِفت‑range.
  setMany?: (ids: K[], value: boolean) => void;
};

type DataTableProps<T, K = string> = {
  columns: ColumnDef<T, unknown>[];
  data: T[];
  defaultColumnVisibility?: VisibilityState;
  searchable?: boolean;
  searchPlaceholder?: string;
  /** ٢٤/٨ — تركيزٌ تلقائيّ لحقل البحث عند تركيب الجدول. مفيدٌ للشاشات التي يفتحها المستخدم
   *  ليكتب فوراً (فواتير/عملاء)، لا يُفعَّل افتراضياً كي لا يخطف التركيزَ من نماذجَ حاضرة. */
  autoFocusSearch?: boolean;
  /** البحث يقبل قارئ HID (باركود/رقم مستند): تصحيح تخطيط عربي + هوية بصرية. */
  barcodeSearch?: boolean;
  emptyText?: string;
  /**
   * مفتاح domain لِـ`@shared/emptyStateMessages` — يمكّن العرض من التمييز التلقائيّ بين
   * `NO_ROWS_YET` (قائمة فارغة أصلاً) و`NO_MATCH_FILTER` (بحث/فلتر بلا مطابقة). قبل هذا كانت
   * الشاشتان تُعرَضان بنفس النصّ «لا بيانات» فيتوهّم الموظّف أنّ الفلتر أفرغ القائمة.
   * إن مُرِّر، يُتَخطّى `emptyText` بالنصّ الاشتقاقيّ المناسب. أمثلة: `"invoices"`, `"customers"`,
   * `"products"`. القائمة الكاملة في `EMPTY_STATE_RESOURCE_KEYS`.
   */
  resourceKey?: string;
  /** تجاوز يدويّ للفراغ الأصليّ (لا صفوف بعد) — استُهلك عادةً كـ`<EmptyState action=… />` مع CTA. */
  emptyState?: React.ReactNode;
  /** تجاوز يدويّ للفراغ بعد فلتر — يعرض عادةً «امسح الفلاتر» كـCTA. */
  emptyFilteredState?: React.ReactNode;
  /**
   * فلاترُ الشاشة **خارج** الجدول نشطة (شريط أدواتٍ ببحثٍ أو فلاتر تُغذّي الاستعلام).
   * بلا هذا يقيس المكوّن نشاطَ الفلترة ببحثه الداخليّ وحدَه، فشاشةٌ بـ`searchable={false}`
   * وفلترٍ خارجيّ تُفرغ نتائجَها تُعلن **«لا صفوف بعد»** وتدعو لإضافة أوّل سجلّ — بينما
   * السجلّات موجودةٌ ومحجوبةٌ بالفلتر فقط. كذبةٌ صامتة (Codex P2 على PR #939).
   */
  externalFiltersActive?: boolean;
  /** أثناء التحميل: تُعرض صفوف هيكلية (skeleton) بدل النصّ الفارغ — إحساس سرعة أفضل بلا قفزة تخطيط. */
  loading?: boolean;
  /**
   * صدق الخطأ (بلاغ المالك ١٨/٨) — فشلُ الجلب **ليس** «لا نتائج»: بلا هذه الخاصية كان الردّ
   * ٤٠٣/انقطاعُ الشبكة يُعرَض «لا فواتير مطابقة» حرفياً، فيظنّ الموظف أنّ فواتيره غير موجودة
   * بينما الخادم رفض الطلب. الأولوية: تحميل ⇐ خطأ ⇐ فراغ.
   */
  errorState?: { isError: boolean; message?: string; onRetry?: () => void };
  toolbar?: React.ReactNode; // أزرار إضافية (تصدير/إضافة) تظهر بجانب البحث
  /** ملخّص تشغيلي يُدمج في شريط الحالة السفلي (مجاميع/تنبيهات) بدل إنشاء شريط ثانٍ. */
  statusSummary?: React.ReactNode;
  /**
   * تفعيل شبكة الحدود العمودية والأفقية الكاملة (Full-Bordered / Orthogonal Grid Table)
   * فواصل رأسية تفصل كافة الأعمدة لضمان هيبة ووضوح الجداول المالية والإدارية الأصولية.
   * الافتراضي: true.
   */
  grid?: boolean;
  // === التَحديد المُتَعَدِّد (اختِياري) ===
  selection?: DataTableSelection<K>;
  getRowId?: (row: T) => K; // مُلزِم لو selection مُعَطاة
  /**
   * تسميةٌ وصوليّة **خاصّة بالصفّ** لمربّع تحديده.
   *
   * بلا هذه يحمل كلُّ مربّعٍ الاسمَ العامّ «تَحديد الصَفّ»، فمستعمِلُ قارئ الشاشة يسمع
   * الجملةَ نفسها على كلّ صفٍّ ولا يعرف **ما الذي يُحدّده**. الجداولُ الخامّة كانت
   * تكتبها لكل صفّ (`تحديد ${r.productName}`) فضاعت بالتحويل — أمسكته مراجعة Codex
   * على PR #946، وسبق أن رصده مراجعٌ داخليّ وأحاله إلى القائد لأنّه يلزمه توسيعُ
   * هذا العقد المشترك.
   */
  getRowSelectionLabel?: (row: T) => string;
  /** عرض مخصص ككروت للهاتف (<md) بدلاً من الجدول العريض. */
  mobileCardRenderer?: (row: T, index: number) => React.ReactNode;
  // نَقرة الصَفّ تُغَيِّر التَحديد (افتِراضياً: false — فقط Shift+Click أَو الـcheckbox)
  rowClickSelects?: boolean;
  /**
   * نقرُ الصفّ يفتح سجلّه. أُضيف ١/٩/٢٦: القوائم التي تفتح تفاصيلَها بنقرة صفّ كانت
   * ستفقد ذلك بالتحويل (Employees) — والمكوّنُ الذي ينقصه ما تحتاجه الشاشة يُتجاوَز.
   * يُتجاهَل النقرُ على عنصرٍ تفاعليّ داخل الصفّ (زرّ/رابط/حقل) فلا يبتلع إجراءاته،
   * ولا يعمل مع التحديد المتعدّد (هناك النقرُ للتحديد).
   */
  onRowClick?: (row: T) => void;
  /**
   * جدولٌ **مُضمَّن** داخل بطاقةٍ تحمل عنوانَه وعدَّه أصلاً (لوحات ذات أقسامٍ متعدّدة:
   * رقيب الشذوذ ١٦ جدولاً · لوحة البطاقات ٦ · مركز الهدايا ٥). يكتم شريطَ الحالة
   * ومنتقيَ الأعمدة — لأنّ ستّة عشر شريطَ «س من ص صفّ» فوق بعضها ضجيجٌ لا معلومة،
   * والعدُّ معروضٌ في رأس البطاقة. أُضيف ٢/٩/٢٦ ضمن موجة الجداول ٧.
   *
   * ⛔ ليس بديلاً عن القائمة الكاملة: القائمةُ التي يبحث فيها المستعمِل ويُرقّمها
   * تحتاج شريطَها. استعمله للجدول المُضمَّن الصغير وحده.
   */
  embedded?: boolean;
  /** صنف بصري اختياري للصف مشتق من بياناته (تمييز حالات تشغيلية مهمة). */
  getRowClassName?: (row: T) => string | undefined;
  /**
   * عقد الحركة الكامل. compact يربط «من/ماذا/على ماذا/متى» في خلية واحدة للجداول التشغيلية،
   * وcolumns يفصلها إلى أربعة أعمدة في سجلات التدقيق والتحقيق.
   */
  operation?: {
    getOperation: (row: T) => OperationAttribution;
    mode?: "compact" | "columns";
    label?: string;
    labels?: Partial<Record<"actor" | "action" | "subject" | "time", string>>;
  };
  /** حجم الصفحة لِلتَرقيم المحلّي (افتِراضياً ٥٠). مَرِّر Infinity لِتَعطيل التَرقيم (عَرض الكُل).
   *  يُتجاهَل مَع serverPagination (حجم الصفحة عندئذٍ من الخادم). */
  pageSize?: number;
  /** حَبس الجَدول في حاوية بِحَجم الشاشة (ترويسة لاصقة + تَمرير داخِلي). افتِراضياً true. */
  bounded?: boolean;
  /** صنف الارتِفاع الأقصى لِلحاوية المَحبوسة (يُمَرَّر لِـScrollTableShell). */
  maxHeightClass?: string;
  /** الترقيم الخادميّ: `data` = صفحة واحدة. يُعطِّل الترقيم والبحث المحلّيين. */
  serverPagination?: {
    page: number; // بدءاً من ٠
    onPageChange: (page: number) => void;
    pageSize: number;
    /** الإجمالي حين يكون معلوماً (COUNT) — يُعطي «من N» وعدد الصفحات. */
    total?: number;
    /** بديل الإجمالي في وضع keyset (بلا COUNT). */
    hasMore?: boolean;
    /**
     * جلبُ صفحةٍ جارٍ. **مطلوبٌ مع `placeholderData: keepPreviousData`** حيث يبقى
     * `isLoading` كاذباً أثناء الانتقال بينما `hasMore` ما زال من الصفحة السابقة:
     * بلا هذا يبقى زرّ «التالي» مُفعَّلاً فتقفز نقرةٌ ثانية صفحةً أو تتجاوز آخر صفحةٍ
     * فعلية (Codex P2 على PR #939). يُعطّل أزرارَ الترقيم وحدَها — و`loading` يبقى
     * للهياكل العظمية كي لا تومض الصفوف في كل انتقال.
     */
    isFetching?: boolean;
  };
  /** البحث الخادميّ — **إلزاميّ عملياً مع serverPagination** (انظر رأس الملف). */
  serverSearch?: {
    value: string;
    onChange: (value: string) => void;
  };
  /** مفتاح ثابت لحفظ الأعمدة والكثافة. إن غاب يُشتق مفتاح من المسار ومعرّفات الأعمدة. */
  viewKey?: string;
  /** فرز خادمي مضبوط (اختياري). إن غاب، يعمل الفرز التفاعلي الذكي محلياً على بيانات الصفحة المعروضة تلقائياً. */
  serverSorting?: {
    value: SortingState;
    onChange: (value: SortingState) => void;
  };
};

type StoredTableView = {
  columnVisibility?: VisibilityState;
  compact?: boolean;
};

function columnIdentity(column: ColumnDef<unknown, unknown>, index: number): string {
  const candidate = column as {
    id?: string;
    accessorKey?: string;
    header?: unknown;
  };
  if (candidate.id) return candidate.id;
  if (candidate.accessorKey) return candidate.accessorKey;
  if (typeof candidate.header === "string") return candidate.header;
  return `column-${index}`;
}

function readTableView(key: string): StoredTableView {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? "{}") as StoredTableView;
    return {
      columnVisibility: parsed.columnVisibility && typeof parsed.columnVisibility === "object" ? parsed.columnVisibility : {},
      compact: parsed.compact === true,
    };
  } catch {
    return {};
  }
}

function writeTableView(key: string, value: StoredTableView): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // فشل localStorage لا يعطّل الجدول؛ يبقى التفضيل صالحاً للجلسة الحالية.
  }
}

/** يَختار حاوية الجَدول: محبوسة بِحَجم الشاشة (ترويسة لاصقة) أَو تَمرير أُفُقي بَسيط. */
function TableShell({ bounded, maxHeightClass, children }: { bounded: boolean; maxHeightClass?: string; children: React.ReactNode }) {
  if (bounded)
    return (
      <ScrollTableShell maxHeightClass={maxHeightClass ?? "max-h-[calc(100dvh-11rem)]"} showColumnVisibility={false}>
        {children}
      </ScrollTableShell>
    );
  return <div className="rounded-md border overflow-x-auto">{children}</div>;
}

/** رسم محتوى ترويسة العمود مع أيقونة الفرز بما يضمن تعامداً هندسياً 100% مع الأرقام والنصوص تحته */
function renderHeaderContent<T>(
  h: import("@tanstack/react-table").Header<T, unknown>,
) {
  if (h.isPlaceholder) return null;
  const headerContent = flexRender(h.column.columnDef.header, h.getContext());
  if (
    React.isValidElement(headerContent) &&
    (headerContent.type === DataTableColumnHeader ||
      Boolean((headerContent.props as Record<string, unknown> | null)?.["data-column-header"]))
  ) {
    return headerContent;
  }
  return <DataTableColumnHeader column={h.column} title={headerContent} interactive={false} />;
}

export function DataTable<T, K = string>({
  columns,
  data,
  defaultColumnVisibility,
  searchable = true,
  searchPlaceholder = "بحث…",
  autoFocusSearch = false,
  barcodeSearch = false,
  emptyText = "لا بيانات",
  resourceKey,
  emptyState,
  emptyFilteredState,
  externalFiltersActive = false,
  loading = false,
  errorState,
  toolbar,
  statusSummary,
  selection,
  getRowId,
  getRowSelectionLabel,
  mobileCardRenderer,
  rowClickSelects = false,
  onRowClick,
  embedded = false,
  getRowClassName,
  operation,
  pageSize = 50,
  bounded = true,
  maxHeightClass,
  serverPagination,
  serverSearch,
  viewKey,
  serverSorting,
  grid = true,
}: DataTableProps<T, K>) {
  const effectiveColumns = useMemo<ColumnDef<T, unknown>[]>(() => {
    if (operation) {
      if (operation.mode !== "columns") {
        return [
          ...columns,
          {
            id: "operationAttribution",
            header: operation.label ?? "سجلّ العملية",
            accessorFn: (row) => {
              const value = operation.getOperation(row);
              return [operationActionLabel(value), operationSubjectLabel(value.subject), operationTimeLabel(value.at)].join(" ");
            },
            cell: ({ row }) => <OperationAttributionCell operation={operation.getOperation(row.original)} />,
            enableSorting: false,
            meta: { kind: "text", width: "wide", wrap: true },
          },
        ];
      }
      return [
        ...columns,
        {
          id: "operationActor",
          header: operation.labels?.actor ?? "من قام",
          accessorFn: (row) => {
            const value = operation.getOperation(row).actor;
            return value?.name ?? value?.userId ?? value?.source ?? "";
          },
          cell: ({ row }) => <ActorCell actor={operation.getOperation(row.original).actor} />,
          enableSorting: false,
          meta: { kind: "actor" },
        },
        {
          id: "operationAction",
          header: operation.labels?.action ?? "ماذا فعل",
          accessorFn: (row) => operationActionLabel(operation.getOperation(row)),
          cell: ({ row }) => <OperationActionCell operation={operation.getOperation(row.original)} />,
          enableSorting: false,
          meta: { kind: "text", width: "wide", wrap: true },
        },
        {
          id: "operationSubject",
          header: operation.labels?.subject ?? "على ماذا",
          accessorFn: (row) => operationSubjectLabel(operation.getOperation(row).subject),
          cell: ({ row }) => <OperationSubjectCell subject={operation.getOperation(row.original).subject} />,
          enableSorting: false,
          meta: { kind: "text", width: "wide" },
        },
        {
          id: "operationTime",
          header: operation.labels?.time ?? "متى",
          accessorFn: (row) => operationTimeLabel(operation.getOperation(row).at),
          cell: ({ row }) => <OperationTimeCell at={operation.getOperation(row.original).at} />,
          enableSorting: false,
          meta: { kind: "text", align: "center", width: "date" },
        },
      ];
    }
    return columns;
  }, [columns, operation]);

  /*
   * فرزٌ مشتقٌّ من `meta.kind` (٢/٩/٢٦): `accessorFn` يحمل **القيمة المعروضة** كي يصحّ
   * نسخُها، فالفرزُ الافتراضيّ عليها نصّيٌّ ⇒ «1,234» قبل «999» و«2/9» قبل «10/9».
   * هنا نُلحق مقارنةً تناسب نوعَ العمود، و`sortingFn` الصريح على العمود يتقدّم دائماً.
   */
  const serverMode = !!serverPagination;
  const paginated = !serverMode && Number.isFinite(pageSize);
  const [sorting, setSorting] = useState<SortingState>([]);
  const effectiveSorting = serverSorting ? serverSorting.value : sorting;
  const sortingRef = useRef<SortingState>(effectiveSorting);
  sortingRef.current = effectiveSorting;

  /*
   * فرزٌ مشتقٌّ من `meta.kind` (٢/٩/٢٦): `accessorFn` يحمل **القيمة المعروضة** كي يصحّ
   * نسخُها، فالفرزُ الافتراضيّ عليها نصّيٌّ ⇒ «1,234» قبل «999» و«2/9» قبل «10/9».
   * هنا نُلحق مقارنةً تناسب نوعَ العمود، و`sortingFn` الصريح على العمود يتقدّم دائماً.
   * ونضبط `sortDescFirst` ليبدأ تنازلياً دائماً لأعمدة المبالغ المالية والأرقام، وتصاعدياً للنصوص.
   */
  const sortAwareColumns = useMemo<ColumnDef<T, unknown>[]>(
    () =>
      effectiveColumns.map((column) => {
        const kind = column.meta?.kind ?? "text";
        const existingSortDescFirst = (column as { sortDescFirst?: boolean }).sortDescFirst;
        const shouldSortDescFirst =
          existingSortDescFirst !== undefined
            ? existingSortDescFirst
            : kind === "money" || kind === "number";

        let sortingFn = (column as { sortingFn?: unknown }).sortingFn;
        if (!sortingFn) {
          const fn = sortingFnForKind(kind, () => sortingRef.current);
          if (fn !== "auto") {
            sortingFn = fn;
          }
        }

        const isActionOrExplicitlyDisabled =
          column.enableSorting === false ||
          (column.enableSorting !== true &&
            (kind === "actions" || column.id === "actions" || column.id === "action"));

        return {
          ...column,
          ...(sortingFn ? { sortingFn } : {}),
          sortDescFirst: shouldSortDescFirst,
          ...(isActionOrExplicitlyDisabled ? { enableSorting: false } : {}),
        } as ColumnDef<T, unknown>;
      }),
    [effectiveColumns],
  );
  const storageKey = useMemo(() => {
    const scope = viewKey || (typeof window !== "undefined" ? window.location.pathname : "table");
    const ids = effectiveColumns.map((column, index) => columnIdentity(column as ColumnDef<unknown, unknown>, index)).join("|");
    let hash = 0;
    for (let i = 0; i < ids.length; i += 1) hash = ((hash << 5) - hash + ids.charCodeAt(i)) | 0;
    return `data-table-view:v2:${scope}:${hash >>> 0}`;
  }, [effectiveColumns, viewKey]);
  const initialView = useMemo(() => readTableView(storageKey), [storageKey]);
  const [globalFilter, setGlobalFilter] = useState("");
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({ ...defaultColumnVisibility, ...initialView.columnVisibility });
  const [compact, setCompact] = useState(initialView.compact === true);
  const [lastIndex, setLastIndex] = useState<number | null>(null);

  useEffect(() => {
    writeTableView(storageKey, { columnVisibility, compact });
  }, [storageKey, columnVisibility, compact]);

  const table = useReactTable({
    data,
    columns: sortAwareColumns,
    state: {
      sorting: effectiveSorting,
      columnVisibility,
      ...(serverMode ? {} : { globalFilter }),
    },
    onSortingChange: serverSorting
      ? (updater) =>
          serverSorting.onChange(
            typeof updater === "function" ? updater(serverSorting.value) : updater,
          )
      : setSorting,
    onColumnVisibilityChange: setColumnVisibility,
    enableSorting: true,
    manualSorting: !!serverSorting,
    enableSortingRemoval: true,
    ...(serverMode ? {} : { onGlobalFilterChange: setGlobalFilter }),
    getCoreRowModel: getCoreRowModel(),
    ...(!serverSorting ? { getSortedRowModel: getSortedRowModel() } : {}),
    ...(serverMode ? {} : { getFilteredRowModel: getFilteredRowModel() }),
    ...(paginated ? { getPaginationRowModel: getPaginationRowModel() } : {}),
    initialState: paginated ? { pagination: { pageSize } } : undefined,
  });

  // حِراسة تَطوير: ترقيم خادميّ + بحث محلّيّ = بحثٌ يرى الصفحة وحدها (أسوأ من لا بحث).
  if (serverMode && searchable && !serverSearch) {
    // eslint-disable-next-line no-console
    console.warn("DataTable: serverPagination بلا serverSearch — حقل البحث مُخفى (البحث المحلّي كان سيرى الصفحة وحدها). مرِّر serverSearch أو searchable={false}.");
  }

  // البحث يظهر إن طُلب — ومع الترقيم الخادميّ **فقط** إن كان خادمياً (لا بحثَ يرى الصفحة وحدها).
  const showSearch = searchable && (!serverMode || !!serverSearch);

  const selectionEnabled = !!selection && !!getRowId;
  if (selection && !getRowId) {
    // حِراسة تَطوير — نُذَكِّر المُستَهلِك بِأَنّ getRowId مُلزِم مَع selection.
    // eslint-disable-next-line no-console
    console.warn("DataTable: selection مُعَطاة بِلا getRowId — التَحديد مُعَطَّل.");
  }

  const visibleRows = table.getRowModel().rows;

  /**
   * صدق الخطأ: ما يُعرَض حين لا صفوف — رسالةُ الفشل الحقيقية (بزرّ إعادة) إن فشل الجلب،
   * وإلّا نصّ الفراغ. بلا هذا التمييز يُقرأ الرفض ٤٠٣ «لا بيانات» فيُضلّل الموظف والإدارة.
   */
  // تمييز صريح: بحث/فلتر نشط ⇒ NO_MATCH_FILTER، وإلا NO_ROWS_YET. البحث المحلّيّ يقاس بـglobalFilter،
  // والخادميّ بـserverSearch.value. حالة الفلاتر الأخرى (شارة/تاريخ/…) تُمرَّر يدوياً عبر
  // emptyFilteredState (المستدعي يعلم متى تكون فلاتره نشطة).
  const anySearchActive =
    externalFiltersActive ||
    (serverSearch?.value?.trim() ?? "") !== "" ||
    (globalFilter?.trim() ?? "") !== "";
  const emptyOrError = errorState?.isError ? (
    <div className="flex flex-col items-center gap-2 text-sm">
      <span className="inline-flex items-center gap-1.5 font-bold text-[var(--sem-danger)]">
        <AlertTriangle aria-hidden className="size-4" />
        {errorState.message?.trim() || "تعذّر جلب البيانات — تحقّق من الصلاحية أو الاتصال."}
      </span>
      {errorState.onRetry && (
        <Button size="sm" variant="outline" onClick={errorState.onRetry}>
          <RotateCcw aria-hidden className="size-3.5" /> إعادة المحاولة
        </Button>
      )}
    </div>
  ) : anySearchActive ? (
    // فلتر/بحث نشط — رسالة NO_MATCH_FILTER
    (emptyFilteredState ?? (resourceKey ? <EmptyState resourceKey={resourceKey} reason="NO_MATCH_FILTER" /> : emptyText))
  ) : (
    // لا صفوف أصلاً — رسالة NO_ROWS_YET
    (emptyState ?? (resourceKey ? <EmptyState resourceKey={resourceKey} reason="NO_ROWS_YET" /> : emptyText))
  );

  // مُعَرِّفات الصُفوف المَرئية (للأَزرار الكُلِّية + شِفت‑range).
  const visibleIds = useMemo<K[]>(() => {
    if (!selectionEnabled) return [];
    return visibleRows.map((r) => getRowId!(r.original));
  }, [visibleRows, selectionEnabled, getRowId]);

  // تَرويسات الأَعمِدة كَنُصوص (لِلنَسخ كَ TSV) — مُشتَقَّة مَرّة واحِدة مِن تَعريف الأَعمِدة.
  const leafCols = table.getAllLeafColumns();
  const visibleColumnCount = leafCols.filter((column) => column.getIsVisible()).length;
  const copyHeaders = useMemo<string[]>(() => leafCols.map(columnHeaderText), [leafCols]);

  // قِيَم العَمود الظاهِرة لِكُل عَمود — لِخَيار «نَسخ العَمود كَ TSV».
  const columnValuesByColId = useMemo<Record<string, (string | number | null | undefined)[]>>(() => {
    const out: Record<string, (string | number | null | undefined)[]> = {};
    for (const col of leafCols) {
      out[col.id] = visibleRows.map((r) => resolveRowCellCopyValue(r, col));
    }
    return out;
  }, [leafCols, visibleRows]);

  const allVisibleSelected = selectionEnabled && visibleIds.length > 0 && visibleIds.every((id) => selection!.isSelected(id));
  const someVisibleSelected = selectionEnabled && visibleIds.some((id) => selection!.isSelected(id)) && !allVisibleSelected;

  const toggleAllVisible = () => {
    if (!selectionEnabled) return;
    const next = !allVisibleSelected;
    if (selection!.setMany) {
      selection!.setMany(visibleIds, next);
    } else {
      // fallback: toggle فَردي لِكل عُنصُر يَختَلِف حالُه عَن المَطلوب.
      for (const id of visibleIds) {
        if (selection!.isSelected(id) !== next) selection!.toggle(id);
      }
    }
  };

  const handleRowToggle = (rowIndex: number, e: React.MouseEvent | React.ChangeEvent) => {
    if (!selectionEnabled) return;
    const id = visibleIds[rowIndex];
    const isShift = (e as React.MouseEvent).shiftKey === true;
    if (isShift && lastIndex !== null && lastIndex !== rowIndex) {
      const [from, to] = lastIndex < rowIndex ? [lastIndex, rowIndex] : [rowIndex, lastIndex];
      const rangeIds = visibleIds.slice(from, to + 1);
      const anchorSelected = selection!.isSelected(visibleIds[lastIndex]);
      if (selection!.setMany) {
        selection!.setMany(rangeIds, anchorSelected);
      } else {
        for (const rid of rangeIds) {
          if (selection!.isSelected(rid) !== anchorSelected) selection!.toggle(rid);
        }
      }
    } else {
      selection!.toggle(id);
    }
    setLastIndex(rowIndex);
  };

  const handleSelectionMouseDown = (e: React.MouseEvent<HTMLTableRowElement>) => {
    if (!selectionEnabled || !e.shiftKey) return;
    const target = e.target as HTMLElement;
    if (!e.currentTarget.contains(target) || target.closest("button, a, input, select, textarea, [role=button]")) return;
    // Shift selects a row range without also extending the browser's text selection.
    e.preventDefault();
  };

  const columnControls =
    !embedded && table.getAllLeafColumns().length > 5 ? (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" size="sm" className="h-8 gap-2">
            <Columns3 aria-hidden className="size-4" />
            الأعمدة {visibleColumnCount}/{leafCols.length}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-h-80 min-w-52 overflow-y-auto text-right">
          <DropdownMenuLabel>إظهار تفاصيل الجدول</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {table.getAllLeafColumns().map((column) => (
            <DropdownMenuCheckboxItem
              key={column.id}
              checked={column.getIsVisible()}
              disabled={!column.getCanHide() || (column.getIsVisible() && visibleColumnCount === 1)}
              onCheckedChange={(value) => column.toggleVisibility(Boolean(value))}
              onSelect={(event) => event.preventDefault()}
            >
              {columnHeaderText(column)}
            </DropdownMenuCheckboxItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem checked={compact} onCheckedChange={(value) => setCompact(Boolean(value))} onSelect={(event) => event.preventDefault()}>
            <Rows3 aria-hidden className="size-4" />
            عرض مدمج
          </DropdownMenuCheckboxItem>
          <DropdownMenuItem
            onSelect={() => {
              setColumnVisibility({});
              setCompact(false);
            }}
          >
            <RotateCcw aria-hidden className="size-4" />
            إعادة ضبط العرض
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    ) : null;

  /**
   * ذيلُ الإجماليات — يُصيَّر تلقائياً متى عرّف **أيّ** عمودٍ `footer` في `ColumnDef`
   * (واجهة TanStack القياسية) ⇒ صفر واجهةٍ جديدة على المستهلك.
   *
   * السبب (تصنيف موجة الجداول ١/٩/٢٦): ١٢ ملفاً · ١٧ جدولاً تحمل `<tfoot>` إجماليات،
   * وكان `DataTable` بلا ذيل — فتحويلها **يفقد صفّ الإجماليات**. و`statusSummary` ليس
   * بديلاً: سطرٌ في شريط الحالة لا صفٌّ محاذٍ للأعمدة، والإجماليّ يجب أن يقع تحت عموده.
   *
   * النمط من `TABLE_TFOOT_CLS` نفسه الذي يستعمله `TableTotalsRow` — مصدرٌ بصريّ واحد.
   */
  /*
   * ⚠️ ولا ذيلَ على جدولٍ فارغ: إجماليٌّ فوق صفر صفوفٍ لا معنى له، وكان يُصيَّر صفَّ
   * ذيلٍ **فارغاً** يشغل مساحةً تحت رسالة «لا بيانات» (أمسكته جولةٌ بصرية على تسويات
   * الأمانة: الشاشةُ الأصل كانت تشترط صفوفاً قبل رسم صفّ الإجماليات، والتحويلُ أسقط
   * الشرط لأنّ `footer` مُعرَّفٌ على العمود لا مشروطاً بالبيانات).
   */
  const hasFooter =
    data.length > 0 &&
    effectiveColumns.some((c) => (c as { footer?: unknown }).footer != null);

  const footerRows = hasFooter
    ? table.getFooterGroups().map((fg) => (
        <tr key={fg.id} className={TABLE_TFOOT_CLS}>
          {/* خليّة فارغة بإزاء عمود التحديد كي تبقى المحاذاة صحيحة. */}
          {selectionEnabled && (
            <td
              className={cn("p-2 w-10 align-middle", grid && "border-e border-border/60")}
              aria-hidden
            />
          )}
          {fg.headers.map((h) => (
            <td
              key={h.id}
              className={cn(
                "px-[var(--ui-table-cell-inline)] py-1.5 align-middle",
                grid && "[&:not(:last-child)]:border-e [&:not(:last-child)]:border-border/60",
                columnPresentationClass(h.column)
              )}
            >
              {h.isPlaceholder ? null : flexRender(h.column.columnDef.footer, h.getContext())}
            </td>
          ))}
        </tr>
      ))
    : null;

  return (
    <div className={compact ? "space-y-2 [&_th]:!p-1.5 [&_td]:!p-1.5 [&_tbody_tr]:text-xs" : "space-y-2"} data-table-density={compact ? "compact" : "comfortable"}>
      {(showSearch || toolbar) && (
        <WorkspaceBar variant="filters" label="بحث وأدوات الجدول" className="justify-between overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {showSearch && (
            <UnifiedSearchInput
              autoFocus={autoFocusSearch}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              value={serverSearch ? serverSearch.value : globalFilter}
              onChange={(value) => {
                serverSearch ? serverSearch.onChange(value) : setGlobalFilter(value);
              }}
              barcode={Boolean(barcodeSearch)}
              f2Shortcut={true}
              size="compact"
              className={cn("min-w-40 flex-1", barcodeSearch ? "max-w-sm" : "max-w-xs")}
            />
          )}
          {toolbar && <div className="flex min-w-max shrink-0 items-center gap-1.5 whitespace-nowrap [&>*]:shrink-0">{toolbar}</div>}
        </WorkspaceBar>
      )}
      {/*
       * شريطُ خطأٍ فوق **بياناتٍ قائمة** (Codex P2 على PR #936).
       * كتلةُ الخطأ في جسم الجدول لا تُصيَّر إلّا حين `visibleRows.length === 0`؛ فإذا فشل
       * إعادةُ الجلب بعد تحميلٍ ناجح بقيت الصفوف المخبَّأة معروضة **بلا أيّ إشارة** —
       * والقارئ يظنّ الأرقامَ حيّة. على تقرير مالٍ هذا كذبٌ صامت لا مجرّد إزعاج.
       * الصفوفُ تبقى (قد يحتاجها) لكن مع وسمٍ صريح أنّها قديمة وزرِّ إعادة محاولة.
       */}
      {errorState?.isError && data.length > 0 && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--sem-danger)]/40 bg-[var(--sem-danger-bg)] px-3 py-2 text-sm"
        >
          <AlertTriangle aria-hidden className="size-4 shrink-0 text-[var(--sem-danger)]" />
          <span className="font-medium text-[var(--sem-danger)]">
            {errorState.message?.trim() || "تعذّر تحديث البيانات"}
          </span>
          <span className="text-muted-foreground">— المعروض أدناه من آخر تحميلٍ ناجح وقد يكون قديماً.</span>
          {errorState.onRetry && (
            <Button size="sm" variant="outline" className="ms-auto" onClick={errorState.onRetry}>
              <RotateCcw aria-hidden className="size-3.5" /> إعادة المحاولة
            </Button>
          )}
        </div>
      )}
      {mobileCardRenderer ? (
        <>
          {/* عرض الكروت الذكية على شاشات الهاتف (<md) */}
          <div className="md:hidden space-y-2.5">
            {loading && Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="space-y-3 rounded-lg border bg-card p-4" aria-hidden>
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-3 w-1/2" />
                <Skeleton className="h-9 w-full" />
              </div>
            ))}
            {!loading && visibleRows.map((row, idx) => (
              <div key={row.id}>
                {mobileCardRenderer(row.original, idx)}
                {operation && (
                  <div className="mt-1.5 rounded-lg border border-border/70 bg-card px-3 py-2.5">
                    <OperationAttributionCell
                      operation={operation.getOperation(row.original)}
                      className="min-w-0"
                    />
                  </div>
                )}
              </div>
            ))}
            {!loading && visibleRows.length === 0 && (
              <div className="p-8 text-center text-muted-foreground text-sm bg-card border border-border/60 rounded-xl">
                {emptyOrError}
              </div>
            )}
          </div>

          {/* الجدول الكامل للشاشات المتوسطة والأكبر (>=md) */}
          <div className="hidden md:block">
            <TableShell bounded={bounded} maxHeightClass={maxHeightClass}>
              <table className={cn("w-max min-w-full border-separate border-spacing-0 text-sm", grid && TABLE_GRID_FRAME_CLS)}>
                <DataTableHeaderContext.Provider value={{ inTableTh: true }}>
                  <thead className="bg-muted">
                    {table.getHeaderGroups().map((hg) => (
                      <tr key={hg.id} className="text-start">
                        {selectionEnabled && (
                          <th className={cn("p-2 w-10 text-center align-middle border-b border-border/80", grid && "border-e border-border/70")}>
                            <input
                              type="checkbox"
                              aria-label="تَحديد كل المَرئي"
                              className="size-4 cursor-pointer accent-primary"
                              checked={allVisibleSelected}
                              ref={(el) => {
                                if (el) el.indeterminate = someVisibleSelected;
                              }}
                              onChange={toggleAllVisible}
                            />
                          </th>
                        )}
                        {hg.headers.map((h) => {
                          const sortable = h.column.getCanSort();
                          const dir = h.column.getIsSorted();
                          return (
                            <th
                              key={h.id}
                              className={cn(
                                "border-b border-border/80 px-[var(--ui-table-cell-inline)] py-1.5 text-xs font-bold text-foreground align-middle",
                                grid && TABLE_GRID_HEAD_BORDER_CLS,
                                columnPresentationClass(h.column),
                                sortable && "cursor-pointer select-none hover:bg-muted/80 group"
                              )}
                              aria-sort={sortable ? (dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none") : undefined}
                              {...(sortable ? { role: "button" as const, tabIndex: 0 } : {})}
                              onClick={sortable ? h.column.getToggleSortingHandler() : undefined}
                              onKeyDown={
                                sortable
                                  ? (e) => {
                                      if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault();
                                        h.column.getToggleSortingHandler()?.(e);
                                      }
                                    }
                                  : undefined
                              }
                            >
                              {renderHeaderContent(h)}
                            </th>
                          );
                        })}
                      </tr>
                    ))}
                  </thead>
                </DataTableHeaderContext.Provider>
                <tbody>
                  {loading && (
                    <TableSkeleton rows={8} cols={effectiveColumns.length + (selectionEnabled ? 1 : 0)} />
                  )}
                  {!loading && visibleRows.map((row, rowIndex) => {
                    const id = selectionEnabled ? visibleIds[rowIndex] : undefined;
                    const isSelected = selectionEnabled && selection!.isSelected(id as K);
                    return (
                      <tr
                        key={row.id}
                        data-selected={isSelected || undefined}
                        onMouseDown={handleSelectionMouseDown}
                        className={`${rowShellClass(getRowClassName?.(row.original))} ${getRowClassName?.(row.original) ?? ""} ${selectionEnabled ? "cursor-default" : onRowClick ? "cursor-pointer" : ""}`}
                        onClick={(e) => {
                          const target = e.target as HTMLElement;
                          /*
                           * ⚠️ **حاجزُ البوّابة (portal) أوّلاً** (Codex P2 على PR #939):
                           * React يُصعّد الحدثَ عبر شجرته لا شجرة DOM، فمحتوى Radix المُبوَّب
                           * (Popover/DropdownMenu/قائمة النسخ) يُصعّد نقرتَه إلى هذا الصفّ رغم
                           * أنّ عقدتَه **خارج** `<tr>` في DOM — و`closest` يمشي في DOM فلا يراه.
                           * فنقرُ شرح التسوية في سجلّ الأصول كان يفتح تفاصيلَ الأصل ويُبعد
                           * المستعمِلَ عمّا يقرأ. الاحتواءُ في DOM هو الفحص الصحيح.
                           */
                          if (!e.currentTarget.contains(target)) return;
                          // ولا يبتلع النقرَ على عنصرٍ تفاعليّ داخل الصفّ (إجراءات/روابط/حقول).
                          if (target.closest("button, a, input, select, textarea, [role=button]")) return;
                          if (!selectionEnabled) {
                            onRowClick?.(row.original);
                            return;
                          }
                          if (e.shiftKey || rowClickSelects) {
                            handleRowToggle(rowIndex, e);
                          }
                        }}
                      >
                        {selectionEnabled && (
                          <td
                            className={cn(
                              "p-2 w-10 text-center align-middle cursor-pointer border-b border-border/55",
                              grid && "border-e border-border/45"
                            )}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRowToggle(rowIndex, e);
                            }}
                          >
                            <input
                              type="checkbox"
                              aria-label={getRowSelectionLabel?.(row.original) ?? "تَحديد الصَفّ"}
                              className="size-4 cursor-pointer accent-primary"
                              checked={isSelected}
                              onChange={() => { /* Selection cell handles clicks and keyboard activation. */ }}
                            />
                          </td>
                        )}
                        {row.getVisibleCells().map((cell) => {
                          const colId = cell.column.id;
                          const renderedCell = flexRender(cell.column.columnDef.cell, cell.getContext());
                          const cellVal = resolveRowCellCopyValue(row, cell.column, renderedCell);
                          const rowValues = leafCols.map((c) => resolveRowCellCopyValue(row, c, c.id === colId ? renderedCell : undefined));
                          return (
                            <td
                              key={cell.id}
                              className={cn(
                                "border-b border-border/55 px-[var(--ui-table-cell-inline)] py-1.5 align-middle",
                                grid && TABLE_GRID_CELL_BORDER_CLS,
                                columnPresentationClass(cell.column)
                              )}
                            >
                              <CopyContextMenu
                                value={cellVal}
                                rowHeaders={copyHeaders}
                                rowValues={rowValues}
                                columnHeader={columnHeaderText(cell.column)}
                                columnValues={columnValuesByColId[colId]}
                              >
                                {resolveColumnPresentation(cell.column).kind === "money" ? (
                                  <LiveValue value={cellVal} identity={getRowId?.(row.original) ?? (row.original as { id?: unknown })?.id ?? row.original}>
                                    <bdi dir="ltr">{renderedCell}</bdi>
                                  </LiveValue>
                                ) : columnUsesLtrIsolate(cell.column) ? (
                                  <bdi dir="ltr">{renderedCell}</bdi>
                                ) : renderedCell}
                              </CopyContextMenu>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                  {!loading && visibleRows.length === 0 && (
                    <tr>
                      <td colSpan={effectiveColumns.length + (selectionEnabled ? 1 : 0)} className="p-6 text-center text-muted-foreground">
                        {emptyOrError}
                      </td>
                    </tr>
                  )}
                </tbody>
                {footerRows && <tfoot>{footerRows}</tfoot>}
              </table>
            </TableShell>
          </div>
        </>
      ) : (
        <TableShell bounded={bounded} maxHeightClass={maxHeightClass}>
          <table className={cn("w-max min-w-full border-separate border-spacing-0 text-sm", grid && TABLE_GRID_FRAME_CLS)}>
            <DataTableHeaderContext.Provider value={{ inTableTh: true }}>
              <thead className="bg-muted">
                {table.getHeaderGroups().map((hg) => (
                  <tr key={hg.id} className="text-start">
                    {selectionEnabled && (
                      <th className={cn("p-2 w-10 text-center align-middle border-b border-border/80", grid && "border-e border-border/70")}>
                        <input
                          type="checkbox"
                          aria-label="تَحديد كل المَرئي"
                          className="size-4 cursor-pointer accent-primary"
                          checked={allVisibleSelected}
                          ref={(el) => {
                            if (el) el.indeterminate = someVisibleSelected;
                          }}
                          onChange={toggleAllVisible}
                        />
                      </th>
                    )}
                    {hg.headers.map((h) => {
                      const sortable = h.column.getCanSort();
                      const dir = h.column.getIsSorted();
                      return (
                        <th
                          key={h.id}
                          className={cn(
                            "border-b border-border/80 px-[var(--ui-table-cell-inline)] py-1.5 text-xs font-bold text-foreground align-middle",
                            grid && TABLE_GRID_HEAD_BORDER_CLS,
                            columnPresentationClass(h.column),
                            sortable && "cursor-pointer select-none hover:bg-muted/80 group"
                          )}
                          aria-sort={sortable ? (dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none") : undefined}
                          {...(sortable ? { role: "button" as const, tabIndex: 0 } : {})}
                          onClick={sortable ? h.column.getToggleSortingHandler() : undefined}
                          onKeyDown={
                            sortable
                              ? (e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    h.column.getToggleSortingHandler()?.(e);
                                  }
                                }
                              : undefined
                          }
                        >
                          {renderHeaderContent(h)}
                        </th>
                      );
                    })}
                  </tr>
                ))}
              </thead>
            </DataTableHeaderContext.Provider>
            <tbody>
              {loading && (
                <TableSkeleton rows={8} cols={effectiveColumns.length + (selectionEnabled ? 1 : 0)} />
              )}
              {!loading && visibleRows.map((row, rowIndex) => {
                const id = selectionEnabled ? visibleIds[rowIndex] : undefined;
                const isSelected = selectionEnabled && selection!.isSelected(id as K);
                return (
                  <tr
                    key={row.id}
                    data-selected={isSelected || undefined}
                    onMouseDown={handleSelectionMouseDown}
                    className={`${rowShellClass(getRowClassName?.(row.original))} ${getRowClassName?.(row.original) ?? ""} ${selectionEnabled ? "cursor-default" : onRowClick ? "cursor-pointer" : ""}`}
                    onClick={(e) => {
                      const target = e.target as HTMLElement;
                      // حاجزُ البوّابة أوّلاً — انظر شرحَ المسار الآخر أعلاه (Codex P2، PR #939).
                      if (!e.currentTarget.contains(target)) return;
                      // ولا يبتلع النقرَ على عنصرٍ تفاعليّ داخل الصفّ (إجراءات/روابط/حقول).
                      if (target.closest("button, a, input, select, textarea, [role=button]")) return;
                      if (!selectionEnabled) {
                        onRowClick?.(row.original);
                        return;
                      }
                      if (e.shiftKey || rowClickSelects) {
                        handleRowToggle(rowIndex, e);
                      }
                    }}
                  >
                    {selectionEnabled && (
                      <td
                        className={cn(
                          "p-2 w-10 text-center align-middle cursor-pointer border-b border-border/55",
                          grid && "border-e border-border/45"
                        )}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRowToggle(rowIndex, e);
                        }}
                      >
                        <input
                          type="checkbox"
                          aria-label={getRowSelectionLabel?.(row.original) ?? "تَحديد الصَفّ"}
                          className="size-4 cursor-pointer accent-primary"
                          checked={isSelected}
                          onChange={() => { /* Selection cell handles clicks and keyboard activation. */ }}
                        />
                      </td>
                    )}
                    {row.getVisibleCells().map((cell) => {
                      const colId = cell.column.id;
                      const renderedCell = flexRender(cell.column.columnDef.cell, cell.getContext());
                      const cellVal = resolveRowCellCopyValue(row, cell.column, renderedCell);
                      const rowValues = leafCols.map((c) => resolveRowCellCopyValue(row, c, c.id === colId ? renderedCell : undefined));
                      return (
                        <td
                          key={cell.id}
                          className={cn(
                            "border-b border-border/55 px-[var(--ui-table-cell-inline)] py-1.5 align-middle",
                            grid && TABLE_GRID_CELL_BORDER_CLS,
                            columnPresentationClass(cell.column)
                          )}
                        >
                          <CopyContextMenu
                            value={cellVal}
                            rowHeaders={copyHeaders}
                            rowValues={rowValues}
                            columnHeader={columnHeaderText(cell.column)}
                            columnValues={columnValuesByColId[colId]}
                          >
                            {resolveColumnPresentation(cell.column).kind === "money" ? (
                              <LiveValue value={cellVal} identity={getRowId?.(row.original) ?? (row.original as { id?: unknown })?.id ?? row.original}>
                                <bdi dir="ltr">{renderedCell}</bdi>
                              </LiveValue>
                            ) : columnUsesLtrIsolate(cell.column) ? (
                              <bdi dir="ltr">{renderedCell}</bdi>
                            ) : renderedCell}
                          </CopyContextMenu>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {!loading && visibleRows.length === 0 && (
                <tr>
                  <td colSpan={effectiveColumns.length + (selectionEnabled ? 1 : 0)} className="p-6 text-center text-muted-foreground">
                    {emptyOrError}
                  </td>
                </tr>
              )}
            </tbody>
            {footerRows && <tfoot>{footerRows}</tfoot>}
          </table>
        </TableShell>
      )}
      {serverMode ? (
        /* شريط الترقيم الموحّد — نفس الصيغة والاتجاه في كل جداول النظام. */
        <TablePager
          page={serverPagination!.page}
          onPageChange={serverPagination!.onPageChange}
          pageSize={serverPagination!.pageSize}
          rowsOnPage={data.length}
          total={serverPagination!.total}
          hasMore={serverPagination!.hasMore}
          isLoading={loading || (serverPagination!.isFetching ?? false)}
          status={
            statusSummary || (selectionEnabled && selection!.count > 0) ? (
              <span className="inline-flex min-w-max items-center gap-3">
                {statusSummary}
                {selectionEnabled && selection!.count > 0 && <>محدّد: {selection!.count.toLocaleString("ar-IQ-u-nu-latn")}</>}
              </span>
            ) : undefined
          }
          actions={columnControls}
        />
      ) : (
        !embedded && (data.length > 0 || columnControls || statusSummary) && (
          <WorkspaceStatusBar
            role={paginated && table.getPageCount() > 1 ? "navigation" : "group"}
            aria-label={paginated && table.getPageCount() > 1 ? "ترقيم صفحات الجدول" : "أدوات الجدول"}
            className="h-auto flex-wrap gap-1 py-1 sm:flex-nowrap"
          >
            <span role="status" aria-live="polite" className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {data.length > 0 ? (
                <>
                  {table.getFilteredRowModel().rows.length.toLocaleString("ar-IQ-u-nu-latn")} من {data.length.toLocaleString("ar-IQ-u-nu-latn")} صفّ
                  {selectionEnabled && selection!.count > 0 && <> · مُحَدَّد: {selection!.count.toLocaleString("ar-IQ-u-nu-latn")}</>}
                </>
              ) : (
                "لا بيانات"
              )}
              {statusSummary && <> · {statusSummary}</>}
            </span>
            <div className="ms-auto min-w-0 max-w-full overflow-x-auto">
              <div className="flex min-w-max items-center gap-1.5 whitespace-nowrap [&>*]:shrink-0">
                {columnControls}
                {paginated && table.getPageCount() > 1 && (
                  <>
                  <span>
                    صفحة {(table.getState().pagination.pageIndex + 1).toLocaleString("ar-IQ-u-nu-latn")} من {table.getPageCount().toLocaleString("ar-IQ-u-nu-latn")}
                  </span>
                  <Button size="sm" variant="outline" className="h-7" onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()} aria-label="الصفحة السابقة">
                    <ChevronRight aria-hidden className="size-4" />
                  </Button>
                  <Button size="sm" variant="outline" className="h-7" onClick={() => table.nextPage()} disabled={!table.getCanNextPage()} aria-label="الصفحة التالية">
                    <ChevronLeft aria-hidden className="size-4" />
                  </Button>
                  </>
                )}
              </div>
            </div>
          </WorkspaceStatusBar>
        )
      )}
    </div>
  );
}
