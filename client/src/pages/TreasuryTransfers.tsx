import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { DataTable } from "@/components/data-table/DataTable";
import { PageHeader } from "@/components/PageHeader";
import { fmtDateTime } from "@/lib/date";
import { fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { exportRows } from "@/lib/export";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { trpc } from "@/lib/trpc";
import { type ColumnDef } from "@tanstack/react-table";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Send,
  Check,
  Printer,
  Receipt,
  X,
  Plus,
} from "lucide-react";
import { keepPreviousData } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { treasuryOperationAllowed } from "@/lib/treasuryOperationAccess";
import { RowActions } from "@/components/list";
import { VoucherDetailDrawer } from "@/components/vouchers/VoucherDetailDrawer";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printTreasuryTransferThermal } from "@/lib/printing/thermalAdminReceipts";
import { formatArabicMoneyWords } from "@shared/tafqit";
import {
  TREASURY_TRANSFER_STATUS_LABELS,
  TREASURY_TRANSFER_WARNING_LABELS,
} from "@shared/terms";

type Tab = "outgoing" | "incoming" | "all";
type Status = "" | "IN_TRANSIT" | "RECEIVED" | "CANCELLED";

const STATUS_AR: Record<string, string> = TREASURY_TRANSFER_STATUS_LABELS;

const STATUS_CLS: Record<string, string> = {
  IN_TRANSIT: "badge-stock-low",
  RECEIVED: "badge-status-active",
  CANCELLED: "badge-stock-out",
};

const selectCls =
  "h-8 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

const fmtDT = (d: string | number | Date | null | undefined) => fmtDateTime(d);

interface TransferRow {
  id: number;
  transferNumber: string;
  fromBranchId: number;
  fromBranchName: string;
  toBranchId: number;
  toBranchName: string;
  amount: string;
  status: "IN_TRANSIT" | "RECEIVED" | "CANCELLED";
  sentBy: number;
  sentByName: string | null;
  sentAt: string;
  receivedBy: number | null;
  receivedByName: string | null;
  receivedAt: string | Date | null;
  cancelledBy: number | null;
  cancelledByName: string | null;
  cancelledAt: string | Date | null;
  sentReceiptId: number | null;
  receivedReceiptId: number | null;
  reversalReceiptId: number | null;
  notes: string | null;
  cancellationReason: string | null;
  createdAt: string;
  updatedAt: string;
  integrityWarnings: string[];
}

const TRANSFER_WARNING_LABEL: Record<string, string> = TREASURY_TRANSFER_WARNING_LABELS;

const PAGE = 50;

export default function TreasuryTransfers() {
  const [tab, setTab] = useState<Tab>("outgoing");
  const [status, setStatus] = useState<Status>("");
  const [showSendDialog, setShowSendDialog] = useState(false);
  const [receivingId, setReceivingId] = useState<number | null>(null);
  const [cancellingId, setCancellingId] = useState<number | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [exporting, setExporting] = useState(false);
  const [drawerVoucherId, setDrawerVoucherId] = useState<number | null>(null);
  // ترقيم فعلي — كان offset مثبَّتاً على صفر صامتاً (٥٠ الأحدث فقط بلا تصفّح لما قبلها).
  // limit+1 يكشف hasMore دون تعديل عقد الراوتر (يعيد مصفوفة صرفة كما هو).
  const [page, setPage] = useState(0);

  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const canSend = treasuryOperationAllowed(me.data, "cashTransfers.send", true);
  const canList = treasuryOperationAllowed(me.data, "cashTransfers.list", true);
  const branches = trpc.branches.list.useQuery();
  const list = trpc.cashTransfers.list.useQuery({
    direction:
      tab === "all" ? "ALL" : tab === "incoming" ? "INCOMING" : "OUTGOING",
    status: status || undefined,
    limit: PAGE + 1,
    offset: page * PAGE,
  }, {
    enabled: canList,
    placeholderData: keepPreviousData,
  });
  const rows = ((list.data ?? []) as TransferRow[]).slice(0, PAGE);
  const hasMore = (list.data?.length ?? 0) > PAGE;
  useEffect(() => {
    setPage(0);
  }, [tab, status]);

  const cancelMut = trpc.cashTransfers.cancel.useMutation({
    onSuccess: () => {
      notify.ok("أُلغي التحويل");
      setCancellingId(null);
      setCancelReason("");
      void utils.cashTransfers.list.invalidate();
      void utils.treasury.getDashboard.invalidate();
    },
    onError: (e) => notify.err(e.message),
  });
  const receiveMut = trpc.cashTransfers.receive.useMutation({
    onSuccess: () => {
      notify.ok("استُلم التحويل");
      setReceivingId(null);
      void utils.cashTransfers.list.invalidate();
      void utils.treasury.getDashboard.invalidate();
    },
    onError: (e) => notify.err(e.message),
  });

  const userRole = me.data?.role ?? "";
  const isAdmin = userRole === "admin" || Boolean(me.data?.isOwner);

  const cols: ColumnDef<TransferRow>[] = useMemo(
    () => [
      {
        header: "التحويل / الإيصالات",
        accessorKey: "transferNumber",
        cell: ({ row }) => (
          <div className="min-w-44 space-y-0.5 text-2xs" dir="ltr">
            <div className="font-mono font-semibold">
              {row.original.transferNumber}
            </div>
            <div className="flex flex-wrap gap-x-2 text-muted-foreground">
              {row.original.sentReceiptId ? (
                <button
                  type="button"
                  className="text-primary hover:underline"
                  onClick={() => setDrawerVoucherId(Number(row.original.sentReceiptId))}
                >
                  إرسال R#{row.original.sentReceiptId}
                </button>
              ) : (
                <span>إرسال R#—</span>
              )}
              {row.original.receivedReceiptId && (
                <button
                  type="button"
                  className="text-primary hover:underline"
                  onClick={() => setDrawerVoucherId(Number(row.original.receivedReceiptId))}
                >
                  استلام R#{row.original.receivedReceiptId}
                </button>
              )}
              {row.original.reversalReceiptId && (
                <button
                  type="button"
                  className="text-primary hover:underline"
                  onClick={() => setDrawerVoucherId(Number(row.original.reversalReceiptId))}
                >
                  عكس R#{row.original.reversalReceiptId}
                </button>
              )}
            </div>
          </div>
        ),
      },
      {
        header: "من",
        accessorKey: "fromBranchName",
        cell: ({ row }) => (
          <span className="text-xs">
            <ArrowUpRight className="inline h-3 w-3 ml-1 text-[var(--sem-neg)]" />
            {row.original.fromBranchName}
          </span>
        ),
      },
      {
        header: "إلى",
        accessorKey: "toBranchName",
        cell: ({ row }) => (
          <span className="text-xs">
            <ArrowDownLeft className="inline h-3 w-3 ml-1 text-[var(--sem-pos)]" />
            {row.original.toBranchName}
          </span>
        ),
      },
      {
        header: "المبلغ",
        accessorKey: "amount",
        cell: ({ row }) => (
          <span className="tabular-nums font-medium" dir="ltr">
            {fmtAr(row.original.amount)}
          </span>
        ),
      },
      {
        header: "الحالة",
        accessorKey: "status",
        cell: ({ row }) => {
          const isPendingApproval =
            row.original.status === "IN_TRANSIT" &&
            (row.original as { sentReceiptApprovalStatus?: string | null }).sentReceiptApprovalStatus === "PENDING_APPROVAL";
          return (
            <span
              className={`text-2xs rounded-full px-2 py-0.5 ${
                isPendingApproval ? "badge-status-pending" : STATUS_CLS[row.original.status]
              }`}
            >
              {isPendingApproval ? "بانتظار اعتماد الصرف" : STATUS_AR[row.original.status]}
            </span>
          );
        },
      },
      {
        header: "الإرسال / الاستلام",
        accessorKey: "sentAt",
        cell: ({ row }) => (
          <div className="min-w-48 space-y-1 text-xs">
            <div>
              أرسل:{" "}
              <span className="font-medium">
                {row.original.sentByName ?? `#${row.original.sentBy}`}
              </span>
            </div>
            <div className="text-2xs text-muted-foreground" dir="ltr">
              {fmtDT(row.original.sentAt)}
            </div>
            <div>
              استلم:{" "}
              {row.original.receivedByName ??
                (row.original.receivedBy ? `#${row.original.receivedBy}` : "—")}
            </div>
            {row.original.receivedAt && (
              <div className="text-2xs text-muted-foreground" dir="ltr">
                {fmtDT(row.original.receivedAt)}
              </div>
            )}
          </div>
        ),
      },
      {
        header: "البيان / الإلغاء",
        accessorKey: "notes",
        cell: ({ row }) => (
          <div className="max-w-64 space-y-1 text-xs">
            <p
              className={
                row.original.notes ? "line-clamp-2" : "text-muted-foreground"
              }
            >
              {row.original.notes || "لا توجد ملاحظات"}
            </p>
            {row.original.status === "CANCELLED" && (
              <>
                <p
                  className={
                    row.original.cancellationReason
                      ? ""
                      : "font-medium text-destructive"
                  }
                >
                  السبب: {row.original.cancellationReason || "غير موثق"}
                </p>
                <p className="text-2xs text-muted-foreground">
                  ألغى:{" "}
                  {row.original.cancelledByName ??
                    (row.original.cancelledBy
                      ? `#${row.original.cancelledBy}`
                      : "—")}
                </p>
                {row.original.cancelledAt && (
                  <p className="text-2xs text-muted-foreground" dir="ltr">
                    {fmtDT(row.original.cancelledAt)}
                  </p>
                )}
              </>
            )}
          </div>
        ),
      },
      {
        header: "التدقيق",
        accessorKey: "integrityWarnings",
        cell: ({ row }) => (
          <div className="flex max-w-52 flex-wrap gap-1">
            {row.original.integrityWarnings.length ? (
              row.original.integrityWarnings.map((warning) => (
                <span
                  key={warning}
                  className="rounded-full badge-status-cancelled px-2 py-0.5 text-2xs"
                >
                  {TRANSFER_WARNING_LABEL[warning] ?? warning}
                </span>
              ))
            ) : (
              <span className="text-xs text-muted-foreground">سليم</span>
            )}
          </div>
        ),
      },
      {
        header: "إجراء",
        id: "actions",
        meta: { kind: "actions", stickyActions: true },
        cell: ({ row }) => {
          const r = row.original;
          return (
            <RowActions
              mode="auto"
              actions={[
                {
                  key: "print-thermal",
                  kind: "print",
                  label: "طباعة حرارية 80مم",
                  icon: Receipt,
                  onSelect: () =>
                    void printTreasuryTransferThermal({
                      reference: r.transferNumber,
                      date: fmtDT(r.sentAt),
                      statusLabel: STATUS_AR[r.status] ?? r.status,
                      fromLabel: r.fromBranchName,
                      toLabel: r.toBranchName,
                      amount: r.amount,
                      senderName: r.sentByName ?? `#${r.sentBy}`,
                      receiverName: r.receivedByName ?? (r.receivedBy ? `#${r.receivedBy}` : null),
                      notes: r.notes,
                    }),
                },
                {
                  key: "print-a4",
                  kind: "print",
                  label: "طباعة A4",
                  icon: Printer,
                  onSelect: () =>
                    printReportDoc({
                      title: "سند تحويل نقدي بين الفروع",
                      docNum: r.transferNumber,
                      barcode: r.transferNumber,
                      docDate: fmtDT(r.sentAt),
                      headerExtra: [
                        { label: "الحالة", value: STATUS_AR[r.status] ?? r.status },
                        { label: "من فرع", value: r.fromBranchName },
                        { label: "إلى فرع", value: r.toBranchName },
                      ],
                      columns: [
                        { key: "from", label: "الفرع المرسل" },
                        { key: "to", label: "الفرع المستلم" },
                        { key: "sender", label: "أرسل بواسطة" },
                        { key: "receiver", label: "استلم بواسطة" },
                        { key: "amount", label: "المبلغ", align: "left" },
                      ],
                      rows: [
                        {
                          from: r.fromBranchName,
                          to: r.toBranchName,
                          sender: r.sentByName ?? `#${r.sentBy}`,
                          receiver: r.receivedByName ?? (r.receivedBy ? `#${r.receivedBy}` : "—"),
                          amount: `${fmtAr(r.amount)} د.ع`,
                        },
                      ],
                      showIndex: false,
                      summary: [{ label: "مبلغ التحويل", value: `${fmtAr(r.amount)} د.ع`, bold: true, large: true }],
                      tafqit: formatArabicMoneyWords(r.amount),
                      note: r.notes || undefined,
                      signatures: [
                        { label: "المُرسِل / أمين الصندوق" },
                        { label: "المُستلِم / أمين صندوق الفرع" },
                      ],
                    }),
                },
                {
                  key: "receive",
                  kind: "approve",
                  label: "استلام",
                  icon: Check,
                  onSelect: () => setReceivingId(r.id),
                  hidden:
                    r.status !== "IN_TRANSIT" ||
                    (r as { sentReceiptApprovalStatus?: string | null }).sentReceiptApprovalStatus === "PENDING_APPROVAL" ||
                    (!isAdmin && (Number(me.data?.branchId) !== r.toBranchId || Number(me.data?.id) === r.sentBy)),
                  gate: {
                    operations: ["cashTransfers.receive"],
                    roles: ["manager", "accountant"],
                    module: "treasury",
                    level: "FULL",
                  },
                },
                {
                  key: "cancel",
                  kind: "reverse",
                  label: "سحب التحويل المعلّق",
                  icon: X,
                  variant: "destructive",
                  onSelect: () => setCancellingId(r.id),
                  hidden:
                    r.status !== "IN_TRANSIT" ||
                    (!isAdmin && Number(me.data?.branchId) !== r.fromBranchId && Number(me.data?.id) !== r.sentBy),
                  gate: {
                    operations: ["cashTransfers.cancel"],
                    roles: ["manager", "accountant"],
                    module: "treasury",
                    level: "FULL",
                  },
                },
              ]}
            />
          );
        },
      },
    ],
    [isAdmin, me.data?.branchId, me.data?.id],
  );

  async function exportTransfers() {
    setExporting(true);
    try {
      const allRows = await fetchAllPaged<TransferRow>(
        (offset, limit) =>
          utils.cashTransfers.list
            .fetch({
              direction:
                tab === "all"
                  ? "ALL"
                  : tab === "incoming"
                    ? "INCOMING"
                    : "OUTGOING",
              status: status || undefined,
              limit,
              offset,
            })
            .then((result) => ({ rows: result as TransferRow[] })),
        { pageSize: 200 },
      );
      exportRows(allRows, {
        filename: "التحويلات-النقدية",
        columns: [
          { key: "transferNumber", header: "رقم التحويل" },
          { key: "fromBranchName", header: "من فرع" },
          { key: "toBranchName", header: "إلى فرع" },
          { key: "amount", header: "المبلغ", map: (row) => Number(row.amount) },
          {
            key: "status",
            header: "الحالة",
            map: (row) => STATUS_AR[row.status] ?? row.status,
          },
          {
            key: "sentReceiptId",
            header: "إيصال الإرسال",
            map: (row) => row.sentReceiptId ?? "",
          },
          {
            key: "receivedReceiptId",
            header: "إيصال الاستلام",
            map: (row) => row.receivedReceiptId ?? "",
          },
          {
            key: "reversalReceiptId",
            header: "إيصال العكس",
            map: (row) => row.reversalReceiptId ?? "",
          },
          {
            key: "sentByName",
            header: "أرسل",
            map: (row) => row.sentByName ?? `#${row.sentBy}`,
          },
          {
            key: "sentAt",
            header: "وقت الإرسال",
            map: (row) => fmtDT(row.sentAt),
          },
          {
            key: "receivedByName",
            header: "استلم",
            map: (row) =>
              row.receivedByName ??
              (row.receivedBy ? `#${row.receivedBy}` : ""),
          },
          {
            key: "receivedAt",
            header: "وقت الاستلام",
            map: (row) => (row.receivedAt ? fmtDT(row.receivedAt) : ""),
          },
          {
            key: "cancelledByName",
            header: "ألغى",
            map: (row) =>
              row.cancelledByName ??
              (row.cancelledBy ? `#${row.cancelledBy}` : ""),
          },
          {
            key: "cancelledAt",
            header: "وقت الإلغاء",
            map: (row) => (row.cancelledAt ? fmtDT(row.cancelledAt) : ""),
          },
          {
            key: "cancellationReason",
            header: "سبب الإلغاء",
            map: (row) => row.cancellationReason ?? "",
          },
          { key: "notes", header: "الملاحظات", map: (row) => row.notes ?? "" },
          {
            key: "integrityWarnings",
            header: "ملاحظات التدقيق",
            map: (row) =>
              row.integrityWarnings
                .map((warning) => TRANSFER_WARNING_LABEL[warning] ?? warning)
                .join("؛ "),
          },
        ],
      });
    } catch (error) {
      notify.err(error);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="space-y-4" dir="rtl">
      {/* Header */}
      <PageHeader
        icon={<Send className="h-5 w-5 text-primary" />}
        title="تحويلات نقدية بين الفروع"
        description="نقل نقد من خزينة فرع إلى خزينة فرع آخر بتدفّق ثنائي ذرّي."
        actions={
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={exporting || rows.length === 0}
              onClick={() => void exportTransfers()}
            >
              {exporting ? "جارٍ التحضير…" : "تصدير Excel"}
            </Button>
            <Button
              size="sm"
              disabled={!canSend}
              onClick={() => setShowSendDialog(true)}
              className="gap-1.5"
            >
              <Plus className="h-4 w-4" />
              إرسال تحويل جديد
            </Button>
          </>
        }
      />

      {/* Tabs + filter */}
      <Card className="p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="اتجاه تحويلات الخزينة"
            onKeyDown={(e) => {
              const visible = (["outgoing", "incoming", isAdmin ? "all" : null].filter(Boolean) as Tab[]);
              const idx = visible.indexOf(tab);
              if (idx < 0) return;
              const nextIdx =
                e.key === "ArrowLeft"
                  ? (idx + 1) % visible.length
                  : e.key === "ArrowRight"
                    ? (idx - 1 + visible.length) % visible.length
                    : e.key === "Home"
                      ? 0
                      : e.key === "End"
                        ? visible.length - 1
                        : -1;
              if (nextIdx >= 0) {
                e.preventDefault();
                setTab(visible[nextIdx]);
                const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                btns[nextIdx]?.focus();
              }
            }}
            className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {(
              ["outgoing", "incoming", isAdmin ? "all" : null].filter(
                Boolean,
              ) as Tab[]
            ).map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                tabIndex={tab === t ? 0 : -1}
                aria-selected={tab === t}
                onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
                onClick={() => setTab(t)}
                className={
                  tab === t
                    ? "inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-lg border border-border/80 bg-[var(--macos-pill-bg,var(--card))] px-3 py-1 text-sm font-semibold text-foreground shadow-[var(--macos-pill-shadow)] transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] dark:border-[#2a3850]"
                    : "inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-lg border border-transparent px-3 py-1 text-sm text-muted-foreground transition-[color,background-color,border-color,box-shadow,transform] duration-150 hover:text-foreground active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
                }
              >
                {t === "outgoing"
                  ? "صادر"
                  : t === "incoming"
                    ? "وارد"
                    : "الكلّ"}
              </button>
            ))}
          </div>
          <AppSelect
            aria-label="حالة التحويل"
            className="h-9"
            value={status}
            onValueChange={(value) => setStatus(value as Status)}
          >
            <option value="">كل الحالات</option>
            <option value="IN_TRANSIT">في الطريق</option>
            <option value="RECEIVED">مُستلَم</option>
            <option value="CANCELLED">ملغى</option>
          </AppSelect>
        </div>
      </Card>

      {/* Table */}
      <Card className="p-4">
        <div className="overflow-x-auto">
          <DataTable
            data={rows}
            columns={cols}
            loading={list.isLoading}
            error={list.error}
            onRetry={() => void list.refetch()}
            emptyText={
              tab === "incoming"
                ? "لا تحويلات واردة."
                : tab === "outgoing"
                  ? "لا تحويلات صادرة."
                  : "لا تحويلات."
            }
            searchable={false}
            pageSize={PAGE}
          />
        </div>
        <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
          <span dir="ltr">
            {rows.length === 0
              ? "لا صفوف"
              : `${page * PAGE + 1}–${page * PAGE + rows.length}`}
          </span>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={page === 0 || list.isFetching}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              السابق
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!hasMore || list.isFetching}
              onClick={() => setPage((p) => p + 1)}
            >
              التالي
            </Button>
          </div>
        </div>
      </Card>

      {/* Send Dialog */}
      {showSendDialog && canSend && (
        <SendDialog
          branches={branches.data ?? []}
          userRole={userRole}
          isOwner={Boolean(me.data?.isOwner)}
          userBranchId={me.data?.branchId ?? null}
          onClose={() => setShowSendDialog(false)}
          onSuccess={() => {
            setShowSendDialog(false);
            void utils.cashTransfers.list.invalidate();
            void utils.treasury.getDashboard.invalidate();
          }}
        />
      )}

      {/* Receive confirm */}
      {receivingId !== null && (
        <ConfirmDialog
          title="تأكيد استلام التحويل"
          message="هل تَستلم النقد فعلياً وتُؤكّد إتمام التحويل؟ ستُضاف القيمة لخزينة فرعك."
          onCancel={() => setReceivingId(null)}
          onConfirm={() => receiveMut.mutate({ transferId: receivingId })}
          loading={receiveMut.isPending}
          confirmText="تأكيد الاستلام"
          variant="default"
        />
      )}

      {/* Cancel dialog */}
      {cancellingId !== null && (
        <div
          className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4"
          onClick={() => {
            setCancellingId(null);
            setCancelReason("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setCancellingId(null);
              setCancelReason("");
            }
          }}
        >
          <Card
            role="dialog"
            aria-modal="true"
            aria-labelledby="cancel-treasury-transfer-title"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md p-5"
          >
            <h3 id="cancel-treasury-transfer-title" className="text-lg font-semibold mb-2">إلغاء التحويل</h3>
            <p className="text-sm text-muted-foreground mb-3">
              سيُكتب إيصال تعويضي يُعيد النقد لخزينة فرع الإرسال. اشرح السبب (لا
              يَقلّ عن ٣ أحرف):
            </p>
            <Input
              aria-label="سبب إلغاء التحويل"
              placeholder="سبب الإلغاء…"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              className="mb-3"
            />
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  setCancellingId(null);
                  setCancelReason("");
                }}
              >
                تراجع
              </Button>
              <Button
                variant="destructive"
                onClick={() =>
                  cancelMut.mutate({
                    transferId: cancellingId,
                    reason: cancelReason,
                  })
                }
                disabled={cancelReason.trim().length < 3 || cancelMut.isPending}
              >
                {cancelMut.isPending ? "جارٍ…" : "تأكيد الإلغاء"}
              </Button>
            </div>
          </Card>
        </div>
      )}

      <VoucherDetailDrawer
        voucherId={drawerVoucherId}
        open={drawerVoucherId != null}
        onOpenChange={(o) => { if (!o) setDrawerVoucherId(null); }}
        onActionSuccess={() => {
          void utils.cashTransfers.list.invalidate();
          void utils.treasury.getDashboard.invalidate();
        }}
      />
    </div>
  );
}

/* ─── Send dialog ─── */
function SendDialog({
  branches,
  userRole,
  isOwner = false,
  userBranchId,
  onClose,
  onSuccess,
}: {
  branches: Array<{ id: number; name: string }>;
  userRole: string;
  isOwner?: boolean;
  userBranchId: number | null;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const isAdmin = userRole === "admin" || isOwner;
  const defaultFrom = userBranchId ?? branches[0]?.id ?? 0;
  const [fromBranchId, setFromBranchId] = useState<number>(defaultFrom);
  const [toBranchId, setToBranchId] = useState<number>(
    branches.find((b) => b.id !== defaultFrom)?.id ?? 0,
  );
  const [amount, setAmount] = useState("");
  const [notes, setNotes] = useState("");
  const clientRequestId = useMemo(() => {
    return (
      "ct-" + Math.random().toString(36).slice(2) + Date.now().toString(36)
    );
  }, []);

  const mut = trpc.cashTransfers.send.useMutation({
    onSuccess: (res) => {
      if ((res as { approvalStatus?: string | null })?.approvalStatus === "PENDING_APPROVAL") {
        notify.info("سُجّل طلب التحويل بانتظار اعتماد الصرف في طابور المراجعة");
      } else {
        notify.ok("أُرسل التحويل");
      }
      onSuccess();
    },
    onError: (e) => {
      notify.err(e.message);
    },
  });

  const submit = () => {
    if (fromBranchId === toBranchId) {
      notify.err("اختر فرعَين مختلفَين");
      return;
    }
    if (!amount || !/^\d+(\.\d{1,2})?$/.test(amount)) {
      notify.err("أدخل مبلغاً صحيحاً");
      return;
    }
    mut.mutate({
      fromBranchId,
      toBranchId,
      amount,
      notes: notes || undefined,
      clientRequestId,
    });
  };

  return (
    <div
      className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4"
      dir="rtl"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <Card
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-treasury-transfer-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl p-5"
      >
        <h3 id="new-treasury-transfer-title" className="text-lg font-semibold mb-3">إرسال تحويل نقدي جديد</h3>

        <div className="grid gap-4 sm:grid-cols-2 items-start">
          <div>
            <label htmlFor="treasury-transfer-from-branch" className="text-xs text-muted-foreground mb-1 block">
              من فرع
            </label>
            <AppSelect
              id="treasury-transfer-from-branch"
              aria-label="من فرع"
              className={`${selectCls} w-full`}
              value={String(fromBranchId)}
              onValueChange={(value) => setFromBranchId(Number(value))}
              disabled={!isAdmin}
            >
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </AppSelect>
            {!isAdmin && (
              <div className="text-2xs text-muted-foreground mt-1">
                يُسمح للمدير بالإرسال من فرعه فقط
              </div>
            )}
          </div>

          <div>
            <label htmlFor="treasury-transfer-to-branch" className="text-xs text-muted-foreground mb-1 block">
              إلى فرع
            </label>
            <AppSelect
              id="treasury-transfer-to-branch"
              aria-label="إلى فرع"
              className={`${selectCls} w-full`}
              value={String(toBranchId)}
              onValueChange={(value) => setToBranchId(Number(value))}
            >
              <option value={0}>—</option>
              {branches
                .filter((b) => b.id !== fromBranchId)
                .map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
            </AppSelect>
          </div>

          <div>
            <label htmlFor="treasury-transfer-amount" className="text-xs text-muted-foreground mb-1 block">
              المبلغ (د.ع)
            </label>
            <MoneyInput
              id="treasury-transfer-amount"
              ariaLabel="مبلغ التحويل بالدينار"
              value={amount}
              onChange={setAmount}
              placeholder="0.00"
              className="tabular-nums"
            />
          </div>

          <div>
            <label htmlFor="treasury-transfer-notes" className="text-xs text-muted-foreground mb-1 block">
              ملاحظات (اختياري)
            </label>
            <Input
              id="treasury-transfer-notes"
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="مثال: إيداع لتسديد رواتب…"
            />
          </div>
        </div>

        <div className="flex justify-end gap-2 mt-4">
          <Button variant="outline" onClick={onClose}>
            تراجع
          </Button>
          <Button onClick={() => submit()} disabled={mut.isPending}>
            {mut.isPending ? "جارٍ…" : "إرسال"}
          </Button>
        </div>
      </Card>
    </div>
  );
}

/* ─── Generic confirm dialog ─── */
function ConfirmDialog({
  title,
  message,
  onCancel,
  onConfirm,
  loading,
  confirmText,
  variant,
}: {
  title: string;
  message: string;
  onCancel: () => void;
  onConfirm: () => void;
  loading?: boolean;
  confirmText: string;
  variant?: "default" | "destructive";
}) {
  return (
    <div
      className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4"
      dir="rtl"
      onClick={onCancel}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <Card
        role="dialog"
        aria-modal="true"
        aria-labelledby="treasury-transfer-confirm-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm p-5"
      >
        <h3 id="treasury-transfer-confirm-title" className="text-lg font-semibold mb-2">{title}</h3>
        <p className="text-sm text-muted-foreground mb-4">{message}</p>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            تراجع
          </Button>
          <Button
            variant={variant ?? "default"}
            onClick={onConfirm}
            disabled={loading}
          >
            {loading ? "جارٍ…" : confirmText}
          </Button>
        </div>
      </Card>
    </div>
  );
}
