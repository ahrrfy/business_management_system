import { INVENTORY_MOVEMENT_LABEL as MTYPE_LABEL } from "@shared/inventoryTerms";
import { CopyInline } from "@/components/CopyButton";
import { FilterField, FilterShell, SearchField } from "@/components/list";
import { AppSelect } from "@/components/ui/AppSelect";
import {
  ScopedBranchSelect,
  canUserCrossBranches,
  resolveScopedBranchFilter,
} from "@/components/form/ScopedBranchSelect";
import { ATTRIBUTION_LABELS } from "@shared/uiContracts";
import { ACTION_LABELS } from "@shared/actionLabels";
import { variantDisplayName } from "@shared/variantDisplay";
import { RowActions } from "@/components/list";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/PageHeader";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { fmtDate, fmtDateTime } from "@/lib/date";
import { exportRows } from "@/lib/export";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { fmtInt, formatQuantity } from "@/lib/money";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { ArrowUpRight, Layers, Package, X } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "wouter";
import { MovementSource, movementSourceText } from "@/components/inventory/MovementSource";

/* ============================ Constants & helpers ============================ */

type MovementType = "IN" | "OUT" | "ADJUST" | "RETURN" | "TRANSFER_IN" | "TRANSFER_OUT";

// تعريب referenceType (نصّ خام في DB يُكتَب من عشرات نقاط الخدمة) — القيم غير المدرَجة تُعرَض
// كما هي (fallback في MovementRefBadge أدناه)، فلا تُخفي حركةً بمرجعٍ نادر عن الفلتر أو العرض.
const REFERENCE_TYPE_LABELS: Record<string, string> = {
  STOCKTAKE: "جرد مخزني",
  OPENING: "رصيد افتتاحي",
  INVOICE: "فاتورة بيع",
  PRINT_SALE: "بيع طباعة",
  SALES_RETURN: "مرتجع مبيعات",
  GOODS_RECEIPT: "استلام شراء",
  PURCHASE: "استلام شراء",
  PURCHASE_ORDER: "أمر شراء",
  PURCHASE_RETURN: "مرتجع مشتريات",
  RETURN: "مرتجع",
  ADJUST: "تسوية مخزنية",
  TRANSFER: "تحويل بين الفروع",
  WORK_ORDER: "أمر شغل",
  WORK_ORDER_CANCEL: "إلغاء أمر شغل",
  PRODUCTION: "إنتاج",
  PRODUCTION_CANCEL: "إلغاء إنتاج",
  CONSIGN_IN: "إيداع أمانة",
  CONSIGN_OUT: "سحب أمانة",
  DELIVERY_RETURN: "إرجاع أمانة توصيل",
  GIFT_IN: "وارد هدايا",
  GIFT_OUT: "صادر هدايا",
  EXPENSE: "مصروف",
  EXPENSE_CANCEL: "إلغاء مصروف",
};
const REFERENCE_TYPE_OPTIONS = Object.entries(REFERENCE_TYPE_LABELS)
  .filter(([value]) => value !== "PURCHASE")
  .map(([value, label]) => ({ value, label }));

const POSITIVE_TYPES = new Set<MovementType>(["IN", "RETURN", "TRANSFER_IN"]);
const NEGATIVE_TYPES = new Set<MovementType>(["OUT", "TRANSFER_OUT"]);
const ADJUST_TYPES = new Set<MovementType>(["ADJUST"]);


function variantLine(r: {
  productName: string;
  variantName: string | null;
  color: string | null;
  size: string | null;
  variantKind?: string | null;
  sku: string;
}): { primary: string; secondary: string } {
  return { primary: variantDisplayName(r), secondary: r.sku };
}

function TypeBadge({ type }: { type: MovementType }) {
  const label = MTYPE_LABEL[type] ?? type;
  const cls = POSITIVE_TYPES.has(type)
    ? "badge-status-active"
    : NEGATIVE_TYPES.has(type)
    ? "badge-stock-out"
    : ADJUST_TYPES.has(type)
    ? "badge-stock-low"
    : "bg-muted text-foreground";
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${cls}`}>{label}</span>
  );
}

// الكمية الموقَّعة تأتي من الخادم (signedQty عبر signedMoveQty — نفس مصدر الكاردكس/الجرد)، تشمل اتجاه
// ADJUST المستنبَط من علامة «(فرق ±D)». هنا نُنسّق العرض فقط — لا تخمين اتجاه في العميل (تدقيق ١١/٨).
function fmtSignedQty(signed: number): string {
  if (signed > 0) return `+${formatQuantity(signed)}`;
  if (signed < 0) return `−${formatQuantity(Math.abs(signed))}`;
  return formatQuantity(0);
}

/* ============================ Page ============================ */

type RichRow = RouterOutputs["inventory"]["movementsRich"]["rows"][number];

function movementReferenceText(r: RichRow): string {
  if (r.stocktakeSource) return movementSourceText(r.stocktakeSource);
  return r.referenceType
    ? `${REFERENCE_TYPE_LABELS[r.referenceType] ?? r.referenceType} ${r.documentNumber ?? (r.referenceId ? `#${r.referenceId}` : "")}`.trim()
    : "—";
}

function movementActorText(r: RichRow): string {
  return r.stocktakeSource
    ? `اعتماد نهائي: ${r.stocktakeSource.approvedByName ?? "غير مسجّل"}`
    : r.createdByName ?? "—";
}

const PAGE_SIZE = 50;

/*
 * أعمدة السجلّ — كلّها مشتقّةٌ من الصفّ وحده فتبقى خارج المكوّن (بلا إعادة بناءٍ كلّ عرض).
 * `accessorFn` على كل عمودٍ ذي قيمة يُمرّر **التسمية المعروضة** لا الرمز الخامّ، فـ«نسخ
 * القيمة» يُخرج ما يقرأه المستعمِل. عمودُ الإجراءات معفى (لا قيمة له).
 */
function buildMovementColumns(onFocusVariant: (variantId: number) => void): ColumnDef<RichRow, unknown>[] {
  return [
  {
    id: "createdAt",
    header: "التاريخ والوقت",
    accessorFn: (r) => fmtDateTime(r.createdAt),
    meta: { kind: "datetime" },
    cell: ({ row }) => <span className="text-xs">{fmtDateTime(row.original.createdAt)}</span>,
  },
  {
    id: "variant",
    header: "المنتج / المتغيّر",
    accessorFn: (r) => variantLine(r).primary,
    meta: { width: "wide" },
    cell: ({ row }) => {
      const { primary, secondary } = variantLine(row.original);
      return (
        <div>
          <button
            type="button"
            onClick={() => onFocusVariant(row.original.variantId)}
            title="عرض سجل ورصيد هذا الصنف وحده"
            className="text-start font-medium hover:text-primary hover:underline"
          >
            {primary}
          </button>
          <div>
            <CopyInline value={secondary} className="text-muted-foreground" />
          </div>
        </div>
      );
    },
  },
  {
    id: "type",
    header: "النوع",
    accessorFn: (r) => MTYPE_LABEL[r.movementType as MovementType] ?? r.movementType,
    meta: { kind: "status" },
    cell: ({ row }) => <TypeBadge type={row.original.movementType as MovementType} />,
  },
  {
    id: "qty",
    header: "الكمية",
    accessorFn: (r) => fmtSignedQty(r.signedQty),
    meta: { kind: "number" },
    cell: ({ row }) => (
      <span
        className={`font-semibold tabular-nums ${
          row.original.signedQty > 0
            ? "text-money-positive"
            : row.original.signedQty < 0
              ? "text-money-negative"
              : "text-muted-foreground"
        }`}
      >
        {fmtSignedQty(row.original.signedQty)}
      </span>
    ),
  },
  {
    id: "balanceAfter",
    header: "الرصيد بعد الحركة",
    accessorFn: (r) => (r.balanceAfter != null ? formatQuantity(r.balanceAfter) : "—"),
    meta: { kind: "number" },
    cell: ({ row }) =>
      row.original.balanceAfter != null ? (
        <div>
          <span className="font-bold tabular-nums text-foreground" dir="ltr">
            {formatQuantity(row.original.balanceAfter)}
          </span>
          {row.original.branchBalanceAfter != null &&
            row.original.branchBalanceAfter !== row.original.balanceAfter && (
              <div className="text-2xs text-muted-foreground">
                فرع الحركة:{" "}
                <span className="tabular-nums" dir="ltr">
                  {formatQuantity(row.original.branchBalanceAfter)}
                </span>
              </div>
            )}
        </div>
      ) : (
        <span className="text-xs text-muted-foreground">—</span>
      ),
  },
  {
    id: "branch",
    header: "الفرع",
    accessorFn: (r) => (r.relatedBranchName ? `${r.branchName} ← ${r.relatedBranchName}` : r.branchName),
    cell: ({ row }) => (
      <span className="text-xs">
        {row.original.branchName}
        {row.original.relatedBranchName && (
          <span className="text-muted-foreground"> ← {row.original.relatedBranchName}</span>
        )}
      </span>
    ),
  },
  {
    id: "reference",
    header: "المرجع",
    accessorFn: movementReferenceText,
    meta: { wrap: true },
    cell: ({ row }) => {
      const r = row.original;
      if (r.stocktakeSource) return <MovementSource source={r.stocktakeSource} />;
      if (!r.referenceType) return <span className="text-muted-foreground">—</span>;
      return (
        <span className="text-xs">
          <CopyInline
            value={r.documentNumber ?? (r.referenceId ? `${r.referenceType} #${r.referenceId}` : r.referenceType)}
            display={
              <>
                {REFERENCE_TYPE_LABELS[r.referenceType] ?? r.referenceType}{" "}
                {r.documentNumber ? (
                  <span className="font-mono">{r.documentNumber}</span>
                ) : r.referenceId ? (
                  <span className="text-muted-foreground">#{r.referenceId}</span>
                ) : null}
              </>
            }
            mono={false}
          />
        </span>
      );
    },
  },
  {
    id: "createdByName",
    header: ATTRIBUTION_LABELS.performedBy,
    accessorFn: movementActorText,
    meta: { kind: "actor" },
    cell: ({ row }) => <span className="text-xs">{movementActorText(row.original)}</span>,
  },
  {
    id: "notes",
    header: "الملاحظة",
    accessorFn: (r) => r.notes ?? "—",
    cell: ({ row }) => (
      // القصّ مع title كما كان — الملاحظة قد تطول فتُمدّد الجدول بلا فائدة.
      <span className="block max-w-xs truncate text-xs text-muted-foreground" title={row.original.notes ?? undefined}>
        {row.original.notes ?? "—"}
      </span>
    ),
  },
  {
    id: "actions",
    header: "إجراء",
    meta: { kind: "actions" },
    cell: ({ row }) => {
      const r = row.original;
      return (
        /* «فتح المرجع» الشرطي: قيم referenceType الفعلية من الخدمات —
           البيع INVOICE (saleService)، الشراء PURCHASE_ORDER (purchaseService)،
           أوامر الشغل WORK_ORDER، والتحويلات TRANSFER.
           غير ذلك ⇒ hidden فيُخفي RowActions نفسه (يعيد null). */
        <RowActions
          actions={[
            {
              key: "focusItem",
              kind: "view",
              label: "حركات هذا الصنف فقط",
              onSelect: () => onFocusVariant(r.variantId),
            },
            {
              key: "ref",
              kind: "view",
              label: "فتح المرجع",
              hidden:
                !r.referenceId ||
                (r.referenceType === "GOODS_RECEIPT" && !r.purchaseOrderId) ||
                !["INVOICE", "PRINT_SALE", "SALES_RETURN", "PURCHASE_ORDER", "GOODS_RECEIPT", "PURCHASE", "WORK_ORDER", "WORK_ORDER_CANCEL", "TRANSFER"].includes(
                  r.referenceType ?? "",
                ),
              href:
                r.referenceType === "INVOICE" || r.referenceType === "PRINT_SALE" || r.referenceType === "SALES_RETURN"
                  ? `/invoices/${r.referenceId}`
                  : r.referenceType === "GOODS_RECEIPT"
                  ? `/purchases/${r.purchaseOrderId}`
                  : r.referenceType === "PURCHASE_ORDER" || r.referenceType === "PURCHASE"
                  ? `/purchases/${r.referenceId}`
                  : r.referenceType === "WORK_ORDER" || r.referenceType === "WORK_ORDER_CANCEL"
                  ? `/work-orders/${r.referenceId}`
                  : `/inventory?tab=transfers&focus=${r.referenceId}`,
              gate:
                r.referenceType === "INVOICE" || r.referenceType === "PRINT_SALE" || r.referenceType === "SALES_RETURN"
                  ? { module: "sales", level: "READ" }
                  : r.referenceType === "PURCHASE_ORDER" || r.referenceType === "GOODS_RECEIPT" || r.referenceType === "PURCHASE"
                  ? { module: "purchases", level: "READ" }
                  : r.referenceType === "WORK_ORDER" || r.referenceType === "WORK_ORDER_CANCEL"
                  ? { module: "workorders", level: "READ" }
                  : {
                      roles: ["warehouse", "manager"],
                      module: "inventory",
                      level: "FULL",
                    },
            },
          ]}
        />
      );
    },
  },
];
}

export default function InventoryMovements() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const canPickBranch = canUserCrossBranches(me.data);

  /* ----- filters ----- */
  const branches = trpc.branches.list.useQuery();
  const [pickedBranch, setPickedBranch] = useState<number | "">("");
  const branchId = resolveScopedBranchFilter(me.data, pickedBranch);

  const [movementType, setMovementType] = useState<"" | MovementType>("");
  // ‎?q= أو ?variantId= من URL (نمط CustomerStatement): wouter يقصّ الاستعلام، فنقرأ
  // window.location مباشرة — يتيح روابط «حركات المنتج» العميقة من شاشتي المنتجات/المخزون.
  // variantId أدقّ من q (لا يلتبس بمنتج آخر بنفس الاسم الجزئي) — يُفضَّل حين يتوفّر.
  const initialParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const [q, setQ] = useState(() => initialParams.get("q") ?? "");
  const debouncedQ = useDebouncedValue(q, 250);
  const [variantId, setVariantId] = useState<number | undefined>(() => {
    const v = Number(initialParams.get("variantId"));
    return Number.isInteger(v) && v > 0 ? v : undefined;
  });
  const [productId, setProductId] = useState<number | undefined>(() => {
    const p = Number(initialParams.get("productId"));
    return Number.isInteger(p) && p > 0 ? p : undefined;
  });
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [referenceType, setReferenceType] = useState<"" | (typeof REFERENCE_TYPE_OPTIONS)[number]["value"]>("");
  const [createdByName, setCreatedByName] = useState("");
  const debouncedCreatedByName = useDebouncedValue(createdByName, 250);
  const [page, setPage] = useState(0);

  const syncItemUrl = (nextVariantId?: number, nextProductId?: number) => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete("q");
      if (nextVariantId) url.searchParams.set("variantId", String(nextVariantId));
      else url.searchParams.delete("variantId");
      if (nextProductId) url.searchParams.set("productId", String(nextProductId));
      else url.searchParams.delete("productId");
      window.history.replaceState({}, "", `${url.pathname}${url.search}`);
    } catch { /* noop */ }
  };

  const focusVariant = (nextVariantId: number) => {
    setVariantId(nextVariantId);
    setProductId(undefined);
    setQ("");
    setPage(0);
    syncItemUrl(nextVariantId, undefined);
  };

  const clearFocusedItem = () => {
    setVariantId(undefined);
    setProductId(undefined);
    setPage(0);
    syncItemUrl(undefined, undefined);
  };

  const movementColumns = useMemo(() => buildMovementColumns(focusVariant), []);

  const activeFilterCount =
    (canPickBranch && pickedBranch !== "" ? 1 : 0) +
    (variantId != null || productId != null ? 1 : 0) +
    (movementType ? 1 : 0) +
    (q ? 1 : 0) +
    (fromDate ? 1 : 0) +
    (toDate ? 1 : 0) +
    (referenceType ? 1 : 0) +
    (createdByName ? 1 : 0);

  const resetFilters = () => {
    setPickedBranch("");
    setVariantId(undefined);
    setProductId(undefined);
    setMovementType("");
    setQ("");
    setFromDate("");
    setToDate("");
    setReferenceType("");
    setCreatedByName("");
    setPage(0);
    syncItemUrl(undefined, undefined);
  };

  const offset = page * PAGE_SIZE;

  const queryInput = useMemo(
    () => ({
      branchId: branchId ?? undefined,
      movementType: movementType || undefined,
      variantId,
      productId,
      q: debouncedQ.trim() || undefined,
      fromDate: fromDate ? new Date(fromDate + "T00:00:00").toISOString() : undefined,
      toDate: toDate ? new Date(toDate + "T00:00:00").toISOString() : undefined,
      referenceType: referenceType || undefined,
      createdByName: debouncedCreatedByName.trim() || undefined,
      limit: PAGE_SIZE,
      offset,
    }),
    [branchId, movementType, variantId, productId, debouncedQ, fromDate, toDate, referenceType, debouncedCreatedByName, offset]
  );

  const movements = trpc.inventory.movementsRich.useQuery(queryInput, {
    enabled: me.data != null,
  });

  const searchBranchId =
    branchId ??
    (me.data?.branchId != null
      ? Number(me.data.branchId)
      : branches.data?.[0]?.id != null
        ? Number(branches.data[0].id)
        : 0);
  const candidateSearch = trpc.catalog.warehouseList.useQuery(
    {
      branchId: searchBranchId,
      tier: "RETAIL",
      query: debouncedQ.trim(),
      limit: 12,
      includeBundles: true,
      includeServices: true,
    },
    {
      enabled:
        me.data != null &&
        variantId == null &&
        productId == null &&
        searchBranchId > 0 &&
        debouncedQ.trim().length >= 2,
    },
  );
  const quickPickVariants = useMemo(() => {
    const seen = new Set<number>();
    const out: Array<{
      variantId: number;
      label: string;
      sku: string;
      isBundle: boolean;
      isService: boolean;
    }> = [];
    for (const row of candidateSearch.data ?? []) {
      if (seen.has(row.variantId)) continue;
      seen.add(row.variantId);
      out.push({
        variantId: row.variantId,
        label: variantDisplayName(row),
        sku: row.sku,
        isBundle: Boolean(row.isBundle),
        isService: Boolean(row.isService),
      });
      if (out.length >= 6) break;
    }
    return out;
  }, [candidateSearch.data]);

  const rows: RichRow[] = movements.data?.rows ?? [];
  const total = movements.data?.total ?? 0;
  const focusedItem = movements.data?.focusedItem ?? null;
  const canOpenKardex =
    me.data?.isOwner === true ||
    ["admin", "manager", "accountant", "auditor"].includes(me.data?.role ?? "");
  /*
   * لا `currentPage`/`totalPages` هنا بعد اليوم: شريط `TablePager` داخل `DataTable` يشتقّهما
   * من `serverPagination` نفسه ويطبعهما («عرض 1–50 من N · صفحة X من Y»)، فحسابُهما ثانيةً
   * في هذه الشاشة تعريفٌ مكرَّر لمقدارٍ واحد — وهو بابُ الانحراف: يكفي أن يتغيّر PAGE_SIZE
   * في أحد الموضعين ليعرض الشريطان صفحتين مختلفتين لنفس البيانات.
   */

  const [exporting, setExporting] = useState(false);

  /* ----- export ----- */
  // تصدير كل النتائج المطابقة للفلاتر (لا الصفحة المعروضة): يكرّر offset عبر movementsRich
  // (شكلها {rows,total}) حتى تنضب. النوع محسوم صراحةً بـRichRow لتفادي فشل استدلال T.
  async function exportAll() {
    if (total === 0 || exporting) return;
    setExporting(true);
    try {
      const { limit: _limit, offset: _offset, ...filterInput } = queryInput;
      const all = await fetchAllPaged<RichRow>(
        (off, lim) =>
          utils.inventory.movementsRich
            .fetch({ ...filterInput, limit: lim, offset: off })
            .then((r) => ({ rows: r.rows, total: r.total })),
        { pageSize: 500 }
      );
      if (all.length === 0) return;
      exportRows(all, {
      filename: "حركات المخزون",
      columns: [
        { key: "createdAt", header: "التاريخ والوقت", map: (r) => fmtDateTime(r.createdAt) },
        // ملاحظة: التاريخ يُصدَّر كنص معروض (لا قيمة رقمية) — تنسيق موحّد عبر @/lib/date.
        { key: "productName", header: "المنتج", map: (r) => variantLine(r).primary },
        { key: "sku", header: "رمز الصنف" },
        { key: "movementType", header: "النوع", map: (r) => MTYPE_LABEL[r.movementType as MovementType] ?? r.movementType },
        // Excel: كمية مطلقة كرقم خام (للفرز/الجمع)؛ الاتجاه عبر عمود النوع.
        // Excel: الكمية **الموقَّعة** (تدقيق ١١/٨) — تُجمَع إلى صافي تغيّر الرصيد وتطابق الشاشة/الطباعة
        // (كانت قيمةً مطلقةً تتجاهل الاتجاه فلا يصحّ جمعها).
        { key: "signedQty", header: "الكمية (موقَّعة)", map: (r) => r.signedQty },
        { key: "balanceAfter", header: "الرصيد بعد الحركة", map: (r) => (r.balanceAfter != null ? r.balanceAfter : "") },
        { key: "branchName", header: "الفرع" },
        { key: "relatedBranchName", header: "فرع مرتبط", map: (r) => r.relatedBranchName ?? "" },
        {
          key: "referenceType",
          header: "المرجع",
          map: movementReferenceText,
        },
        { key: "createdByName", header: ATTRIBUTION_LABELS.performedBy, map: movementActorText },
        { key: "notes", header: "الملاحظة", map: (r) => r.notes ?? "" },
      ],
      });
    } finally {
      setExporting(false);
    }
  }

  /* ----- render ----- */
  return (
    <div className="space-y-4" dir="rtl">
      <PageHeader
        title="حركات المخزون"
        description="السجلّ الكامل للوارد والصادر، التحويلات، التسويات، والمرتجعات — للقراءة والتدقيق. لإضافة مخزون استعمل الشراء أو المرتجعات، ولأيّ تصحيح استعمل «تسوية الرصيد» من شاشة المخزون (يعتمده مسؤول آخر)."
      />


      {/*
        الموجة ١ (docs/ui-unification-campaign.md): كان الغلاف بطاقةً يدوية بشبكة
        `lg:grid-cols-7` — سبعةُ حقولٍ في صفٍّ واحد لا يُقرأ على أيّ شاشة، وبلا زرّ
        تصفيرٍ أصلاً (الموظّف يُفلتر ثم لا يجد سبيلاً للعودة إلى الكلّ).
      */}
      <FilterShell
        columns={4}
        activeCount={activeFilterCount}
        onReset={resetFilters}
      >
          <FilterField label="الفرع">
            <ScopedBranchSelect
              user={me.data}
              branches={branches.data}
              value={pickedBranch === "" ? "" : String(pickedBranch)}
              onValueChange={(v) => {
                setPickedBranch(v ? Number(v) : "");
                setPage(0);
              }}
              allOptionLabel="— كل الفروع —"
            />
          </FilterField>
          <FilterField label="نوع الحركة">
            <AppSelect
              aria-label="نوع الحركة"
              value={movementType}
              onValueChange={(v) => {
                setMovementType(v as MovementType | "");
                setPage(0);
              }}
            >
              <option value="">— كل الأنواع —</option>
              <option value="IN">وارد</option>
              <option value="OUT">صادر</option>
              <option value="RETURN">مرتجع</option>
              <option value="ADJUST">تسوية</option>
              <option value="TRANSFER_IN">تحويل وارد</option>
              <option value="TRANSFER_OUT">تحويل صادر</option>
            </AppSelect>
          </FilterField>
          <FilterField label="بحث (اسم / باركود / رمز الصنف / رقم مستند)">
            <SearchField
              value={q}
              onChange={(value) => {
                setQ(value);
                setPage(0);
              }}
              placeholder="مثال: ورق A4 أو باركود أو رقم فاتورة…"
            />
          </FilterField>
          <FilterField label="من تاريخ">
            <Input
              type="date"
              dir="ltr"
              aria-label="من تاريخ"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setPage(0);
              }}
            />
          </FilterField>
          <FilterField label="إلى تاريخ">
            <Input
              type="date"
              dir="ltr"
              aria-label="إلى تاريخ"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setPage(0);
              }}
            />
          </FilterField>
          <FilterField label="نوع المرجع">
            <AppSelect
              aria-label="نوع المرجع"
              value={referenceType}
              onValueChange={(v) => {
                setReferenceType(v as typeof referenceType);
                setPage(0);
              }}
            >
              <option value="">— كل المراجع —</option>
              {REFERENCE_TYPE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </AppSelect>
          </FilterField>
          {/* «منشئ الحركة» = دور `performedBy` في عقد الإسناد الموحّد (shared/uiContracts). */}
          <FilterField label={ATTRIBUTION_LABELS.performedBy}>
            <SearchField
              value={createdByName}
              onChange={(value) => {
                setCreatedByName(value);
                setPage(0);
              }}
              placeholder="اسم المستخدم…"
            />
          </FilterField>
      </FilterShell>

      {variantId == null && productId == null && quickPickVariants.length > 0 && (
        <Card>
          <CardContent className="flex flex-wrap items-center gap-1.5 px-3 py-2 text-xs">
            <span className="font-semibold text-muted-foreground">تحديد صنف بعينه لعرض رصيده التراكمي بدقة:</span>
            {quickPickVariants.map((item) => (
              <button
                key={item.variantId}
                type="button"
                onClick={() => focusVariant(item.variantId)}
                className="inline-flex items-center gap-1.5 rounded-md border border-primary/30 bg-primary/5 px-2.5 py-1 font-bold text-primary transition-colors hover:bg-primary/15"
              >
                <Package aria-hidden className="size-3.5" />
                <span>{item.label}</span>
                {item.sku ? <span className="font-mono text-2xs opacity-75">({item.sku})</span> : null}
              </button>
            ))}
          </CardContent>
        </Card>
      )}

      {focusedItem && (
        <Card className="border-primary/35 bg-primary/5">
          <CardContent className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="grid size-9 place-items-center rounded-lg bg-primary/15 text-primary">
                  {focusedItem.isBundle ? <Layers aria-hidden className="size-5" /> : <Package aria-hidden className="size-5" />}
                </span>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-black">
                      {variantDisplayName({
                        productName: focusedItem.productName,
                        variantName: focusedItem.variantName,
                        color: focusedItem.color,
                        size: focusedItem.size,
                        variantKind: focusedItem.variantKind,
                      })}
                    </span>
                    {focusedItem.sku && (
                      <span className="rounded bg-background px-2 py-0.5 font-mono text-xs text-muted-foreground border">
                        {focusedItem.sku}
                      </span>
                    )}
                    {!focusedItem.isBundle && !focusedItem.isService && focusedItem.productType !== "DIGITAL_CARD" && (
                      <span className="badge-status-active rounded-full px-2.5 py-0.5 text-xs font-bold">
                        الرصيد الحالي: <span dir="ltr">{formatQuantity(focusedItem.currentStock)}</span>
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    معروض الآن سجلّ هذا الصنف وحده دون اختلاط بأي صنف آخر يشترك معه في الاسم أو الكود.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canOpenKardex && focusedItem.variantId != null && !focusedItem.isBundle && !focusedItem.isService && (
                  <Link href={`/reports/item-ledger?variantId=${focusedItem.variantId}`}>
                    <Button variant="outline" size="sm" className="gap-1.5">
                      <span>بطاقة الصنف (Kardex)</span>
                      <ArrowUpRight aria-hidden className="size-3.5" />
                    </Button>
                  </Link>
                )}
                <Button variant="outline" size="sm" onClick={clearFocusedItem} className="gap-1.5">
                  <X aria-hidden className="size-3.5" />
                  <span>عرض كل الأصناف</span>
                </Button>
              </div>
            </div>

            {focusedItem.isBundle && (
              <div className="rounded-lg border bg-background p-3 text-xs space-y-2">
                <p className="font-bold text-foreground">
                  هذا الصنف «حزمة / بكج مجمّع» — لا يُمسك له رصيد مستقل، بل تُخصم الكميات تلقائياً من مكوّناته المخزنية عند البيع
                  {focusedItem.soldInvoicesCount > 0 ? ` (مُباع في ${fmtInt(focusedItem.soldInvoicesCount)} فاتورة)` : ""}.
                </p>
                {focusedItem.bundleComponents.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-muted-foreground font-semibold">افتح حركات المكوّنات:</span>
                    {focusedItem.bundleComponents.map((comp) => (
                      <button
                        key={comp.variantId}
                        type="button"
                        onClick={() => focusVariant(comp.variantId)}
                        className="inline-flex items-center gap-1 rounded-md border border-primary/35 bg-primary/5 px-2.5 py-1 font-bold text-primary hover:bg-primary/15"
                      >
                        <span>
                          {variantDisplayName({
                            productName: comp.productName,
                            variantName: comp.variantName,
                            color: comp.color,
                            size: comp.size,
                          })}
                        </span>
                        <span className="text-2xs opacity-80">(×{comp.quantity})</span>
                      </button>
                    ))}
                  </div>
                )}
                {focusedItem.soldInvoicesCount > 0 && (
                  <div>
                    <Link
                      href={`/invoices?${focusedItem.variantId != null ? `variantId=${focusedItem.variantId}` : `productId=${focusedItem.productId}`}`}
                      className="inline-flex items-center gap-1 font-bold text-primary hover:underline"
                    >
                      <span>استعراض فواتير بيع هذا البكج ({fmtInt(focusedItem.soldInvoicesCount)})</span>
                      <ArrowUpRight aria-hidden className="size-3.5" />
                    </Link>
                  </div>
                )}
              </div>
            )}

            {(focusedItem.isService || focusedItem.productType === "DIGITAL_CARD") && (
              <div className="rounded-lg border bg-background p-3 text-xs space-y-1.5">
                <p className="font-bold text-foreground">
                  {focusedItem.productType === "DIGITAL_CARD"
                    ? "هذا الصنف «بطاقة رقمية» تُسحب فوريّاً من بوابة المزوّد ولا يُمسك لها مخزون مادي."
                    : "هذا الصنف «خدمة غير مخزنية» — مبيعاته مسجّلة مالياً في الفواتير دون حركات مخزون مادي."}
                  {focusedItem.soldInvoicesCount > 0 ? ` (مُسجّل في ${fmtInt(focusedItem.soldInvoicesCount)} فاتورة)` : ""}
                </p>
                {focusedItem.soldInvoicesCount > 0 && (
                  <Link
                    href={`/invoices?${focusedItem.variantId != null ? `variantId=${focusedItem.variantId}` : `productId=${focusedItem.productId}`}`}
                    className="inline-flex items-center gap-1 font-bold text-primary hover:underline"
                  >
                    <span>استعراض فواتير هذا الصنف ({fmtInt(focusedItem.soldInvoicesCount)})</span>
                    <ArrowUpRight aria-hidden className="size-3.5" />
                  </Link>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Table */}
      <Card>
        <CardHeader className="flex-row items-center justify-between">
          <CardTitle className="text-base">
            السجلّ{" "}
            <span className="text-xs text-muted-foreground font-normal">
              ({fmtInt(total)} حركة)
            </span>
          </CardTitle>
          {/* مؤشّر «صفحة X من Y» كان هنا وحُذف: صار `TablePager` أسفل الجدول يطبعه ضمن
              «عرض 1–50 من N · صفحة X من Y»، فبقاؤه هنا مؤشّرٌ ثانٍ لنفس المقدار يشغل النظر
              ويوهم أنّهما شيئان. وتغذيتُه الأخرى (نصّ التحميل) لم تعد لازمة: `DataTable`
              يستقبل `loading` فيعرض صفوفاً هيكلية، وهي إشارةُ تحميلٍ أوضح من كلمةٍ في الترويسة. */}
          <div className="flex items-center gap-3">
            <Button
              variant="outline"
              size="sm"
              disabled={!rows.length}
              onClick={() =>
                printReportDoc({
                  title: "حركات المخزون",
                  headerExtra: [
                    { label: "الفترة", value: `${fromDate || "—"} — ${toDate || "—"}` },
                    {
                      label: "النوع",
                      value: movementType ? MTYPE_LABEL[movementType] : "الكل",
                    },
                  ],
                  columns: [
                    { key: "date", label: "التاريخ" },
                    { key: "product", label: "المنتج" },
                    { key: "type", label: "نوع الحركة" },
                    { key: "qty", label: "الكمية", align: "left" },
                    { key: "branch", label: "الفرع" },
                    { key: "ref", label: "المرجع" },
                    { key: "user", label: "المستخدم" },
                  ],
                  rows: rows.map((r) => {
                    const t = r.movementType as MovementType;
                    return {
                      date: fmtDate(r.createdAt),
                      product: variantLine(r).primary,
                      type: MTYPE_LABEL[t] ?? r.movementType,
                      qty: fmtSignedQty(r.signedQty),
                      branch: r.relatedBranchName
                        ? `${r.branchName} ← ${r.relatedBranchName}`
                        : r.branchName,
                      ref: movementReferenceText(r),
                      user: movementActorText(r),
                    };
                  }),
                })
              }
            >
              طباعة / PDF
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={total === 0 || exporting}
              onClick={() => void exportAll()}
            >
              {exporting ? ACTION_LABELS.exporting : "تصدير Excel"}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <DataTable<RichRow>
            columns={movementColumns}
            data={rows}
            /* الفلاتر السبعة في FilterShell أعلاه (تُغذّي الاستعلام) — بلا هذا يظهر حقلا بحثٍ
               متجاوران، وتُعلن الشاشةُ «لا حركات بعد» بينما الفلترُ وحده هو الحاجب. */
            searchable={false}
            externalFiltersActive={activeFilterCount > 0}
            loading={movements.isLoading}
            errorState={{ isError: movements.isError, message: movements.error?.message, onRetry: () => void movements.refetch() }}
            /* ترقيمٌ خادميّ (limit/offset + total) — شريطُ الترقيم اليدويّ أسفل البطاقة حُذف معه
               كي لا يقفز شريطان بمقدارَين مختلفَين فتُتخطّى صفوفٌ بصمت. */
            serverPagination={{ page, onPageChange: (next) => setPage(next), pageSize: PAGE_SIZE, total, isFetching: movements.isFetching }}
            emptyText="لا توجد حركات مطابقة للفلاتر."
          />
        </CardContent>
      </Card>

    </div>
  );
}
