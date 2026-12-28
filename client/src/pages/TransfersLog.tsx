// سجلّ سندات التحويل بخطوتين + استلام بمطابقة فعلية (١٤/٧/٢٠٢٦).
// الوارد «بالطريق» يستلمه الفرع الوجهة سطراً بسطر: كمية مستلَمة (0..المرسَل) وملاحظة
// إلزامية عند أي فرق — العجز يبقى موثَّقاً على السند ويظهر هنا دائماً.
import { Badge } from "@/components/ui/badge";
import { FilterField, FilterShell, SearchField } from "@/components/list";
import { AppSelect } from "@/components/ui/AppSelect";
import { ACTION_LABELS } from "@shared/actionLabels";
import { addQuantities, isQuantity, subtractQuantities } from "@shared/quantity";
import { normalizeCountDraft } from "@/components/stocktake/quantityDraft";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { DataTable } from "@/components/data-table/DataTable";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import type { ColumnDef } from "@tanstack/react-table";
import { LoadingState } from "@/components/PageState";
import { confirm } from "@/lib/confirm";
import { endOfDayISO, fmtDate, fmtDateTime, startOfDayISO } from "@/lib/date";
import { exportRows } from "@/lib/export";
import { fmtInt } from "@/lib/money";
import { formatQuantity } from "@shared/quantityFormat";
import { variantDisplayName } from "@shared/variantDisplay";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { printTransferDoc } from "@/lib/printing/printTransferDoc";
import { printStockTransferThermal } from "@/lib/printing/thermalAdminReceipts";
import { CheckCheck, PackageCheck, Printer, Receipt, Undo2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";

type TransferRow = RouterOutputs["inventory"]["transfersList"]["rows"][number];


const REASON_LABELS: Record<string, string> = {
  REBALANCE: "إعادة توزيع المخزون",
  STOCKOUT: "نفاد في الفرع المستلم",
  BRANCH_REQ: "طلب من الفرع",
  SEASONAL: "تجهيز موسمي",
  RETURN_HQ: "إرجاع للمخزن الرئيسي",
  OTHER: "أخرى",
};

function StatusBadge({ status, sent, received }: { status: string; sent: number; received: number | null }) {
  if (status === "IN_TRANSIT") return <Badge className="bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] border-[var(--sem-warn)]/30">بالطريق</Badge>;
  if (status === "CANCELLED") return <Badge variant="secondary">ملغى</Badge>;
  if (received != null && received < sent)
    return <Badge className="bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] border-[var(--sem-warn)]/30">مستلَم بعجز {formatQuantity(sent - received)}</Badge>;
  return <Badge className="bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] border-[var(--sem-pos)]/30">مستلَم مطابق</Badge>;
}

/** نفسُ فروع `StatusBadge` نصّاً — تُغذّي «نسخ القيمة» والفرز بالتسمية المعروضة لا بالرمز. */
function transferStatusLabel(r: TransferRow): string {
  if (r.status === "IN_TRANSIT") return "بالطريق";
  if (r.status === "CANCELLED") return "ملغى";
  const sent = Number(r.totalSentBase);
  const received = r.totalReceivedBase == null ? null : Number(r.totalReceivedBase);
  if (received != null && received < sent) return `مستلَم بعجز ${fmtInt(sent - received)}`;
  return "مستلَم مطابق";
}

/**
 * أعمدةُ سجلّ التحويلات — موجة الجداول (٢/٩/٢٦). قائمةُ عرضٍ خالصة (لا حقلَ في صفٍّ)
 * تُفتَح تفاصيلُها بنقر الصفّ ⇒ `DataTable` بـ`onRowClick`. شبكةُ الاستلام في الحوار
 * أدناه تبقى خامّةً (انظر تعليقَها هناك).
 */
const transferColumns: ColumnDef<TransferRow, unknown>[] = [
  {
    id: "transferNumber",
    header: "السند",
    accessorFn: (r) => r.transferNumber,
    meta: { kind: "code" },
    cell: ({ row }) => <span className="text-xs">{row.original.transferNumber}</span>,
  },
  {
    id: "route",
    header: "من ← إلى",
    accessorFn: (r) => `${r.fromBranchName} ← ${r.toBranchName}`,
    meta: { width: "wide" },
    cell: ({ row }) => `${row.original.fromBranchName} ← ${row.original.toBranchName}`,
  },
  {
    id: "linesCount",
    header: "المنتجات",
    accessorFn: (r) => fmtInt(r.linesCount),
    meta: { kind: "number", align: "center" },
    cell: ({ row }) => fmtInt(row.original.linesCount),
  },
  {
    id: "units",
    header: "كميات الأسطر (مرسَل/مستلَم)",
    accessorFn: (r) => (r.totalReceivedBase != null ? `${fmtInt(r.totalSentBase)} / ${fmtInt(r.totalReceivedBase)}` : fmtInt(r.totalSentBase)),
    meta: { kind: "number", align: "center" },
    /* استثناءٌ مقصود: الخليّة رقمان في نصٍّ واحد («120 / 118») فالمقارنةُ المشتقّة تلصقهما
       عدداً واحداً — نفرز على المرسَل وحده. */
    sortingFn: (a, b) => Number(a.original.totalSentBase) - Number(b.original.totalSentBase),
    cell: ({ row }) =>
      `${formatQuantity(row.original.totalSentBase)}${row.original.totalReceivedBase != null ? ` / ${formatQuantity(row.original.totalReceivedBase)}` : ""}`,
  },
  {
    id: "status",
    header: "الحالة",
    accessorFn: (r) => transferStatusLabel(r),
    meta: { kind: "status" },
    cell: ({ row }) => (
      <StatusBadge
        status={row.original.status}
        sent={Number(row.original.totalSentBase)}
        received={row.original.totalReceivedBase == null ? null : Number(row.original.totalReceivedBase)}
      />
    ),
  },
  {
    id: "createdAt",
    header: "التاريخ",
    accessorFn: (r) => fmtDateTime(r.createdAt),
    meta: { kind: "datetime", align: "end" },
    cell: ({ row }) => <span className="text-xs">{fmtDateTime(row.original.createdAt)}</span>,
  },
];

export default function TransfersLog({
  initialFocusId = null,
}: {
  initialFocusId?: number | null;
} = {}) {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const elevated = me.data?.role === "admin";
  const myBranch = me.data?.branchId == null ? null : Number(me.data.branchId);

  const [status, setStatus] = useState<"all" | "IN_TRANSIT" | "RECEIVED" | "CANCELLED">("all");
  const [direction, setDirection] = useState<"all" | "in" | "out">("all");
  const [q, setQ] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  // فلتر فرع صريح — للمرتفعين فقط (المدير/الأدمن)؛ غيرهم مقيَّد بفرعه خادمياً أصلاً (نفس عزل القائمة).
  const [pickedBranch, setPickedBranch] = useState<number | "">("");

  const activeFilterCount =
    (q ? 1 : 0) + (fromDate ? 1 : 0) + (toDate ? 1 : 0) +
    (status !== "all" ? 1 : 0) + (direction !== "all" ? 1 : 0) + (pickedBranch !== "" ? 1 : 0);

  const resetFilters = () => {
    setQ(""); setFromDate(""); setToDate("");
    setStatus("all"); setDirection("all"); setPickedBranch("");
  };
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: elevated });
  const dq = useDebouncedValue(q, 250);
  const [openId, setOpenId] = useState<number | null>(() => initialFocusId ?? null);
  const [exporting, setExporting] = useState(false);

  const filterInput = {
    status,
    dir: direction,
    branchId: elevated && pickedBranch !== "" ? Number(pickedBranch) : undefined,
    q: dq.trim() || undefined,
    fromDate: fromDate ? startOfDayISO(fromDate) : undefined,
    toDate: toDate ? endOfDayISO(toDate) : undefined,
  };
  const list = trpc.inventory.transfersList.useInfiniteQuery(
    { ...filterInput, limit: 30 },
    { getNextPageParam: (last) => last.nextCursor }
  );
  const rows = useMemo(() => (list.data?.pages ?? []).flatMap((p) => p.rows), [list.data]);

  /** تصدير كامل — كل الصفحات المطابقة للفلاتر الحاليّة (keyset)، لا الصفحة المحمَّلة في الشاشة فقط. */
  async function exportAll() {
    if (exporting) return;
    setExporting(true);
    try {
      const all: TransferRow[] = [];
      let cursor: number | null | undefined;
      for (let i = 0; i < 500; i++) {
        const page = await utils.inventory.transfersList.fetch({ ...filterInput, limit: 100, cursor: cursor ?? undefined });
        all.push(...page.rows);
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      if (all.length === 0) { notify.err("لا سندات مطابقة للفلاتر"); return; }
      exportRows(all, {
        filename: "سندات-التحويل",
        columns: [
          { key: "transferNumber", header: "السند" },
          { key: "fromBranchName", header: "من فرع" },
          { key: "toBranchName", header: "إلى فرع" },
          { key: "status", header: "الحالة", map: (r) => (r.status === "IN_TRANSIT" ? "بالطريق" : r.status === "CANCELLED" ? "ملغى" : "مستلَم") },
          { key: "linesCount", header: "عدد المنتجات" },
          { key: "totalSentBase", header: "الوحدات المرسَلة" },
          { key: "totalReceivedBase", header: "الوحدات المستلَمة", map: (r) => r.totalReceivedBase ?? "" },
          { key: "reason", header: "السبب", map: (r) => (r.reason ? REASON_LABELS[r.reason] ?? r.reason : "") },
          { key: "createdAt", header: "تاريخ الإرسال", map: (r) => fmtDate(r.createdAt) },
        ],
      });
    } finally {
      setExporting(false);
    }
  }

  const detail = trpc.inventory.transferGet.useQuery({ id: openId ?? 0 }, { enabled: openId != null });
  const doc = openId != null ? detail.data : undefined;
  const bundleComponentLabelsByLine = useMemo(() => {
    const labels = new Map<number, string>();
    for (const line of doc?.lines ?? []) {
      if (!line.isBundle) continue;
      labels.set(
        Number(line.id),
        line.bundleComponents
          .map((component) => `${formatQuantity(component.baseQuantityPerBundle)} × ${variantDisplayName(component)}`)
          .join(" + "),
      );
    }
    return labels;
  }, [doc]);

  // وضع الاستلام: كمية مستلَمة + ملاحظة لكل سطر (تُهيّأ عند فتح سند بالطريق بقيم المرسَل).
  const [recv, setRecv] = useState<Record<number, { qty: string; note: string }>>({});
  const [reqId, setReqId] = useState(() => crypto.randomUUID());

  function openDoc(id: number) {
    setRecv({});
    setReqId(crypto.randomUUID());
    setOpenId(id);
  }

  const canReceive = doc?.status === "IN_TRANSIT" && (elevated || (myBranch != null && myBranch === Number(doc.toBranchId)));
  const canCancel = doc?.status === "IN_TRANSIT" && (elevated || (myBranch != null && myBranch === Number(doc.fromBranchId)));

  const lineState = (lineId: number, sent: number) => recv[lineId] ?? { qty: String(sent), note: "" };
  // sent تُمرَّر هنا كي يبقى افتراضي الكمية «المرسَل» حتى لو كُتبت الملاحظة قبل لمس حقل الكمية.
  const setLine = (lineId: number, sent: number, patch: Partial<{ qty: string; note: string }>) =>
    setRecv((p) => ({ ...p, [lineId]: { ...(p[lineId] ?? { qty: String(sent), note: "" }), ...patch } }));

  const recvErrors = useMemo(() => {
    if (!doc || doc.status !== "IN_TRANSIT") return [];
    return doc.lines.map((l) => {
      const st = recv[Number(l.id)] ?? { qty: String(l.quantitySent), note: "" };
      const q = st.qty.trim() === "" ? NaN : Number(st.qty);
      if (!isQuantity(q) || q < 0 || (l.isBundle && !Number.isInteger(q))) return "كمية غير صالحة؛ المواد تقبل أربع منازل عشرية والبكج يُستلم كاملاً";
      if (q > l.quantitySent) return `تتجاوز المرسَل (${formatQuantity(l.quantitySent)})`;
      if (q !== l.quantitySent && !st.note.trim()) return "الفرق يتطلّب ملاحظة";
      return "";
    });
  }, [doc, recv]);
  const recvValid = recvErrors.length > 0 && recvErrors.every((e) => !e);
  const totalDiscrepancy = useMemo(() => {
    if (!doc) return 0;
    return doc.lines.reduce((a, l) => {
      const st = recv[Number(l.id)] ?? { qty: String(l.quantitySent), note: "" };
      const q = Number(st.qty);
      return addQuantities(a, isQuantity(q) && q >= 0 && q <= l.quantitySent ? subtractQuantities(l.quantitySent, q) : 0);
    }, 0);
  }, [doc, recv]);

  const invalidateTransferInventory = () => Promise.all([
    utils.inventory.transfersList.invalidate(),
    utils.inventory.transfersPendingIncoming.invalidate(),
    utils.inventory.transferGet.invalidate(),
    utils.catalog.forPurchase.invalidate(),
    utils.catalog.posList.invalidate(),
    utils.inventory.movements.invalidate(),
    utils.inventory.movementsRich.invalidate(),
  ]);

  const receive = trpc.inventory.transferReceive.useMutation({
    onSuccess: async (res) => {
      notify.ok(res.discrepancyUnits > 0 ? `تمّ الاستلام مع توثيق عجز ${fmtInt(res.discrepancyUnits)} من وحدات السند` : "تمّ الاستلام مطابقاً");
      setOpenId(null);
      await invalidateTransferInventory();
    },
    onError: (e) => notify.err(e.message),
  });

  const cancel = trpc.inventory.transferCancel.useMutation({
    onSuccess: async () => {
      notify.ok("أُلغي السند وأُعيدت الكمية لرصيد الفرع المرسل");
      setOpenId(null);
      await invalidateTransferInventory();
    },
    onError: (e) => notify.err(e.message),
  });

  async function submitReceive() {
    if (!doc || !recvValid) return;
    if (totalDiscrepancy > 0) {
      const ok = await confirm({
        variant: "danger",
        title: `استلام بعجز ${fmtInt(totalDiscrepancy)} من وحدات السند`,
        description: "العجز سيُوثَّق نهائياً على السند ويُخصم من مخزون النظام (خسارة نقل). متابعة؟",
        confirmText: "استلام وتوثيق العجز",
      });
      if (!ok) return;
    }
    receive.mutate({
      transferId: Number(doc.id),
      lines: doc.lines.map((l) => {
        const st = recv[Number(l.id)] ?? { qty: String(l.quantitySent), note: "" };
        return { lineId: Number(l.id), quantityReceived: Number(st.qty), note: st.note.trim() || undefined };
      }),
      clientRequestId: reqId,
    });
  }

  /** طباعة مستند التحويل — متزامنة داخل النقرة (window.open يُحجب بعد await) والبيانات محمَّلة أصلاً. */
  function printDocument() {
    if (!doc || doc.status === "CANCELLED") return;
    printTransferDoc({
      transferNumber: doc.transferNumber,
      status: doc.status,
      fromBranchName: doc.fromBranchName,
      toBranchName: doc.toBranchName,
      reasonLabel: doc.reason ? (REASON_LABELS[doc.reason] ?? doc.reason) : null,
      notes: doc.notes,
      createdByName: doc.createdByName,
      createdAt: fmtDateTime(doc.createdAt),
      receivedByName: doc.receivedByName,
      receivedAt: doc.receivedAt ? fmtDateTime(doc.receivedAt) : null,
      receiveNotes: doc.receiveNotes,
      lines: doc.lines.map((l) => ({
        productName: l.productName,
        variantName: l.variantName,
        color: l.color,
        sku: l.sku,
        unitLabel: l.unitLabel,
        bundleComponents: l.bundleComponents,
        quantitySent: l.quantitySent,
        quantityReceived: l.quantityReceived == null ? null : Number(l.quantityReceived),
        note: l.note,
      })),
    });
  }

  async function printThermalTransfer() {
    if (!doc || doc.status === "CANCELLED") return;
    try {
      const res = await printStockTransferThermal({
        transferNumber: doc.transferNumber,
        date: fmtDateTime(doc.createdAt),
        statusLabel: doc.status === "IN_TRANSIT" ? "بالطريق" : "مستلَم",
        fromBranch: doc.fromBranchName,
        toBranch: doc.toBranchName,
        actorName: doc.createdByName ?? null,
        notes: [doc.notes, doc.receiveNotes].filter(Boolean).join(" — ") || null,
        items: doc.lines.map((l) => ({
          name: variantDisplayName(l),
          quantity:
            doc.status === "RECEIVED" && l.quantityReceived != null
              ? l.quantityReceived
              : l.quantitySent,
          unitName: l.unitLabel,
        })),
      });
      if (!res.ok) {
        notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
      }
    } catch (e) {
      notify.err(e);
    }
  }

  async function submitCancel() {
    if (!doc) return;
    const ok = await confirm({
      variant: "danger",
      title: `إلغاء السند ${doc.transferNumber}`,
      description: "تُعاد الكمية كاملة لرصيد الفرع المرسل ويُغلق السند نهائياً. متابعة؟",
      confirmText: "إلغاء السند",
    });
    if (ok) cancel.mutate({ transferId: Number(doc.id) });
  }

  return (
    <div className="space-y-3">
      {/* الموجة ١: كان شريطاً يدوياً بـ`flex-wrap items-end` وخمسة حقولٍ بتسمياتٍ مكرّرة الأصناف. */}
      <FilterShell
        columns={3}
        activeCount={activeFilterCount}
        onReset={resetFilters}
        headerActions={
          <Button variant="outline" size="sm" disabled={rows.length === 0 || exporting} onClick={() => void exportAll()}>
            {exporting ? ACTION_LABELS.exporting : "تصدير Excel (الكل)"}
          </Button>
        }
      >
        <FilterField label="رقم السند">
          <SearchField value={q} onChange={setQ} placeholder="TRF-…" />
        </FilterField>
        <FilterField label="من تاريخ">
          <Input aria-label="من تاريخ" type="date" dir="ltr" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
        </FilterField>
        <FilterField label="إلى تاريخ">
          <Input aria-label="إلى تاريخ" type="date" dir="ltr" value={toDate} onChange={(e) => setToDate(e.target.value)} />
        </FilterField>
        <FilterField label="الحالة">
          <AppSelect aria-label="الحالة" value={status} onValueChange={(v) => setStatus(v as typeof status)}>
            <option value="all">الكل</option>
            <option value="IN_TRANSIT">بالطريق</option>
            <option value="RECEIVED">مستلَم</option>
            <option value="CANCELLED">ملغى</option>
          </AppSelect>
        </FilterField>
        <FilterField label="الاتجاه">
          <AppSelect aria-label="الاتجاه" value={direction} onValueChange={(v) => setDirection(v as typeof direction)}>
            <option value="all">الكل</option>
            <option value="in">وارد لفرعي</option>
            <option value="out">صادر من فرعي</option>
          </AppSelect>
        </FilterField>
        {elevated && (
          <FilterField label="الفرع">
            <AppSelect aria-label="الفرع" value={pickedBranch === "" ? "" : String(pickedBranch)} onValueChange={(v) => setPickedBranch(v === "" ? "" : Number(v))}>
              <option value="">كل الفروع</option>
              {(branchesQ.data ?? []).map((b) => (
                <option key={Number(b.id)} value={Number(b.id)}>{b.name}</option>
              ))}
            </AppSelect>
          </FilterField>
        )}
      </FilterShell>

      <Card>
        <CardContent className="p-0">
          {/*
            * `pageSize={Infinity}`: الصفحات تُراكَم بـ`useInfiniteQuery` وزرّ «تحميل المزيد»
            * أدناه — ترقيمٌ محلّيّ فوقها يُخفي ما جُلب للتوّ. والفلاتر في `FilterShell` أعلاه
            * ⇒ `searchable={false}` مع `externalFiltersActive` كي لا يُعلن الجدولُ «لا سندات
            * بعد» بينما هي محجوبةٌ بالفلتر.
            */}
          <DataTable<TransferRow>
            columns={transferColumns}
            data={rows}
            pageSize={Infinity}
            searchable={false}
            externalFiltersActive={activeFilterCount > 0}
            loading={list.isLoading}
            errorState={{ isError: list.isError, message: list.error?.message, onRetry: () => void list.refetch() }}
            onRowClick={(r) => openDoc(Number(r.id))}
            emptyText="لا سندات تحويل بعد."
            emptyFilteredState="لا سندات تحويل مطابقة للفلاتر الحالية."
          />
          {list.hasNextPage && (
            <div className="p-3 text-center border-t">
              <Button variant="outline" size="sm" onClick={() => list.fetchNextPage()} disabled={list.isFetchingNextPage}>
                {list.isFetchingNextPage ? ACTION_LABELS.loading : "تحميل المزيد"}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={openId != null} onOpenChange={(o) => { if (!o) setOpenId(null); }}>
        <DialogContent className="sm:max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 flex-wrap">
              <span>سند تحويل</span>
              <span className="font-mono text-sm text-muted-foreground" dir="ltr">{doc?.transferNumber ?? "…"}</span>
              {doc && <StatusBadge status={doc.status} sent={Number(doc.totalSentBase)} received={doc.totalReceivedBase == null ? null : Number(doc.totalReceivedBase)} />}
            </DialogTitle>
            <DialogDescription>
              {doc
                ? `${doc.fromBranchName} ← ${doc.toBranchName}${doc.reason ? ` · ${REASON_LABELS[doc.reason] ?? doc.reason}` : ""} · أنشأه ${doc.createdByName ?? "—"} في ${fmtDateTime(doc.createdAt)}`
                : ACTION_LABELS.loading}
            </DialogDescription>
          </DialogHeader>

          {detail.isLoading || !doc ? (
            <LoadingState />
          ) : (
            <div className="space-y-3">
              {doc.status !== "CANCELLED" && (
                <div className="flex flex-wrap justify-start gap-2">
                  <Button variant="outline" size="sm" onClick={printDocument}>
                    <Printer aria-hidden className="size-4" />
                    {doc.status === "IN_TRANSIT" ? "طباعة A4 (يرافق السائق)" : "طباعة محضر المطابقة (A4)"}
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => void printThermalTransfer()}>
                    <Receipt aria-hidden className="size-4" />
                    إيصال 80مم
                  </Button>
                </div>
              )}
              {doc.notes && <p className="text-sm text-muted-foreground">ملاحظات الإرسال: {doc.notes}</p>}
              {doc.status === "RECEIVED" && (
                <p className="text-sm">
                  استلمه <span className="font-medium">{doc.receivedByName ?? "—"}</span> في <span dir="ltr" className="tabular-nums">{fmtDateTime(doc.receivedAt)}</span>
                  {doc.receiveNotes ? ` — ${doc.receiveNotes}` : ""}
                </p>
              )}
              {doc.status === "CANCELLED" && (
                <p className="text-sm text-muted-foreground">ألغاه {doc.cancelledByName ?? "—"} في <span dir="ltr" className="tabular-nums">{fmtDateTime(doc.cancelledAt)}</span> — أُعيدت الكمية للفرع المرسل.</p>
              )}

              {/* شبكةُ تحرير لا عرض: كل سطرٍ يحمل حقلَ الكمية المستلَمة وحقلَ ملاحظته —
                  `DataTable` أداةُ عرضٍ فتبقى هذه خامّةً عن قصد. قشرتُها مشتركة الآن
                  (`ScrollTableShell` بدل `border rounded-md overflow-hidden`): الترويسة تلتصق
                  فيبقى «المرسَل ← المستلَم ← الفرق» مرئياً في سندٍ طويل. الارتفاع مقيَّد بـ
                  `max-h-[50vh]` لأنّ الحوار نفسه يُمرَّر (`max-h-[85vh]`): بلا قيدٍ يتداخل
                  تمريران ويهبط زرّا «مطابقة الكل» و«تأكيد الاستلام» تحت الأسطر.
                  `showColumnVisibility` معطَّل — إخفاء «المرسَل» أو «الفرق» يُلغي المقارنة
                  التي من أجلها فُتح الحوار. */}
              <ScrollTableShell maxHeightClass="max-h-[50vh]" showColumnVisibility={false}>
                <table className="w-full text-sm">
                  <thead className="bg-muted/40">
                    <tr>
                      <th className="p-2 px-3 text-right">المنتج</th>
                      <th className="p-2 text-center w-24">المرسَل</th>
                      <th className="p-2 text-center w-32">{canReceive ? "المستلَم فعلياً" : "المستلَم"}</th>
                      <th className="p-2 text-center w-20">الفرق</th>
                      <th className="p-2 text-right">ملاحظة السطر</th>
                    </tr>
                  </thead>
                  <tbody>
                    {doc.lines.map((l, i) => {
                      const st = lineState(Number(l.id), l.quantitySent);
                      const q = Number(st.qty);
                      const diff = canReceive
                        ? (isQuantity(q) && q >= 0 && q <= l.quantitySent ? subtractQuantities(l.quantitySent, q) : null)
                        : l.quantityReceived == null ? null : subtractQuantities(l.quantitySent, l.quantityReceived);
                      return (
                        <tr key={Number(l.id)} className="border-t align-top">
                          <td className="p-2 px-3">
                            <div className="font-medium">{variantDisplayName(l)}</div>
                            {l.isBundle && (
                              <div className="mt-1 text-2xs font-medium text-primary">
                                بكج كامل — {bundleComponentLabelsByLine.get(Number(l.id))}
                              </div>
                            )}
                            <div className="text-2xs text-muted-foreground font-mono" dir="ltr">{l.sku}</div>
                          </td>
                          <td className="p-2 text-center tabular-nums" dir="ltr">
                            {formatQuantity(l.quantitySent)}
                            <div className="text-2xs font-normal text-muted-foreground" dir="rtl">{l.unitLabel}</div>
                          </td>
                          <td className="p-2 text-center">
                            {canReceive ? (
                              <>
                                <Input
                                  dir="ltr"
                                  inputMode="decimal"
                                  value={st.qty}
                                  onChange={(e) => setLine(Number(l.id), l.quantitySent, { qty: normalizeCountDraft(e.target.value) })}
                                  className={`h-8 text-center ${recvErrors[i] ? "border-destructive" : ""}`}
                                  aria-label={`الكمية المستلَمة بوحدة ${l.unitLabel} — ${l.productName}`}
                                />
                                {recvErrors[i] && <p className="text-2xs text-destructive mt-0.5">{recvErrors[i]}</p>}
                              </>
                            ) : (
                              <span className="tabular-nums" dir="ltr">{l.quantityReceived == null ? "—" : formatQuantity(l.quantityReceived)}</span>
                            )}
                          </td>
                          <td className="p-2 text-center tabular-nums" dir="ltr">
                            {diff == null ? "—" : diff === 0 ? <CheckCheck aria-hidden className="size-4 inline text-[var(--sem-pos)]" /> : <span className="text-destructive font-semibold">-{formatQuantity(diff)}</span>}
                          </td>
                          <td className="p-2">
                            {canReceive ? (
                              <Input
                                value={st.note}
                                onChange={(e) => setLine(Number(l.id), l.quantitySent, { note: e.target.value })}
                                placeholder={diff != null && diff > 0 ? "إلزامية — ما سبب العجز؟" : "اختيارية"}
                                className="h-8"
                                aria-label={`ملاحظة السطر — ${l.productName}`}
                              />
                            ) : (
                              <span className="text-xs text-muted-foreground">{l.note ?? "—"}</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </ScrollTableShell>

              {canReceive && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button variant="outline" size="sm" onClick={() => { setRecv({}); }}>
                    <CheckCheck aria-hidden className="size-4" /> مطابقة الكل (استلام كامل)
                  </Button>
                  <div className="flex items-center gap-2">
                    {canCancel && (
                      <Button variant="ghost" className="text-destructive" onClick={submitCancel} disabled={cancel.isPending}>
                        <Undo2 aria-hidden className="size-4" /> إلغاء السند
                      </Button>
                    )}
                    <Button onClick={submitReceive} disabled={!recvValid || receive.isPending}>
                      <PackageCheck aria-hidden className="size-4" />
                      {receive.isPending ? ACTION_LABELS.saving : totalDiscrepancy > 0 ? `استلام مع عجز ${fmtInt(totalDiscrepancy)}` : "تأكيد الاستلام مطابقاً"}
                    </Button>
                  </div>
                </div>
              )}
              {!canReceive && canCancel && (
                <div className="flex justify-start">
                  <Button variant="ghost" className="text-destructive" onClick={submitCancel} disabled={cancel.isPending}>
                    <Undo2 aria-hidden className="size-4" /> إلغاء السند (يعيد الكمية للمصدر)
                  </Button>
                </div>
              )}
              {doc.status === "IN_TRANSIT" && !canReceive && !canCancel && (
                <p className="text-xs text-muted-foreground">السند بالطريق — الاستلام يتمّ من الفرع الوجهة ({doc.toBranchName}).</p>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
