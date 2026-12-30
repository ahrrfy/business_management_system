import { SUPPLIER_INVOICE_STATUS_LABEL } from "@shared/supplierInvoiceStatus";
import { findConflictingSupplierExternalInvoice } from "@shared/supplierExternalInvoiceNumber";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import type { OperationUser } from "@shared/operationPermissions";
import { getPurchaseSettlementIntentLabel } from "@shared/purchaseSettlement";
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, ExternalLink, Eye, FileWarning, Pencil, RotateCcw, ShieldCheck, Trash2 } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import { Link, useSearch } from "wouter";
import { ACTION_LABELS } from "@shared/actionLabels";
import { DataTable } from "@/components/data-table/DataTable";
import {
  GovernanceApprovalQueue,
  type GovernanceQueueRow,
} from "./GovernanceApprovalQueue";
import { GovernanceRequestNotice } from "./GovernanceRequestNotice";
import { SupplierInvoiceDetailDrawer } from "./SupplierInvoiceDetailDrawer";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Textarea } from "@/components/ui/textarea";
import { AppSelect } from "@/components/ui/AppSelect";
import { D, fmt, moneyInput, round2 } from "@/lib/money";
import { fmtDate } from "@/lib/date";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { cn } from "@/lib/utils";
import { trpc } from "@/lib/trpc";
import { newGovernanceKey } from "./purchaseGovernanceUiPolicy";

export function computeSupplierInvoiceDraftEditPreview(input: {
  currency?: string | null;
  lines: ReadonlyArray<{
    invoicedBaseQuantity: number;
    unitPrice: string;
  }>;
  taxAmount: string;
  discountAmount: string;
  agreedRate: string;
}): { totalDoc: string; totalIqd: string | null } {
  const subtotalDoc = input.lines.reduce((sum, line) => {
    const qty = Math.max(1, Math.trunc(Number(line.invoicedBaseQuantity) || 1));
    return sum.plus(round2(moneyInput(line.unitPrice).times(qty)));
  }, D(0));
  const taxDoc = round2(moneyInput(input.taxAmount));
  const discountDoc = round2(moneyInput(input.discountAmount));
  const totalDoc = round2(subtotalDoc.plus(taxDoc).minus(discountDoc));
  const rate = moneyInput(input.agreedRate);
  const totalIqd =
    input.currency === "USD"
      ? rate.gt(0)
        ? round2(totalDoc.times(rate))
        : null
      : totalDoc;
  return {
    totalDoc: totalDoc.toFixed(2),
    totalIqd: totalIqd ? totalIqd.toFixed(2) : null,
  };
}

export type SupplierInvoiceListRow = {
  id: number;
  invoiceNumber: string;
  externalInvoiceNumber: string | null;
  version: number;
  status: "DRAFT" | "ON_HOLD" | "MATCHED" | "POSTED" | "REVERSED";
  draftState?: "ACTIVE" | "VOIDED";
  supplierId?: number;
  supplierName?: string;
  supplierPhone?: string | null;
  purchaseOrderId?: number | null;
  purchaseOrderNumber?: string | null;
  settlementType?: "CASH" | "CREDIT" | null;
  createdByName?: string | null;
  approvedByName?: string | null;
  postedByName?: string | null;
  isAutoPostedFromPo?: boolean;
  postedAt?: string | Date | null;
  totalAmount: string;
  subtotal?: string | null;
  discountAmount?: string | null;
  taxAmount?: string | null;
  currency?: string;
  agreedRate?: string | null;
  dueDate?: string | Date | null;
  invoiceDate: string | Date;
};

type DraftEditLine = {
  purchaseOrderRevisionItemId: number;
  description: string;
  invoicedBaseQuantity: number;
  unitPrice: string;
};

const STATUS_CLASS: Record<string, string> = {
  DRAFT: "badge-status-pending",
  ON_HOLD: "badge-status-warning",
  MATCHED: "badge-status-info",
  POSTED: "badge-status-active",
  REVERSED: "badge-status-cancelled",
  VOIDED: "badge-status-cancelled",
};

function toDateInputString(val: string | Date | null | undefined): string {
  if (!val) return "";
  if (typeof val === "string") return val.slice(0, 10);
  return val.toISOString().slice(0, 10);
}

export function SupplierInvoiceApprovalGovernanceWorkspace({
  operationUser,
  invoices,
  pendingApprovals,
  currentUserId,
  isOwner,
  documentsLoading,
  documentsError,
  onRetryDocuments,
  pendingLoading,
  pendingError,
  onRetryPending,
  requestPending,
  decisionPending,
  draftActionPending,
  withdrawPending = false,
  onRequestReversal,
  onRequestPost,
  onUpdateDraft,
  onVoidDraft,
  onRunThreeWayMatch,
  onDecideApproval,
  onWithdrawApproval,
}: {
  operationUser?: OperationUser | null;
  invoices: SupplierInvoiceListRow[];
  pendingApprovals: GovernanceQueueRow[];
  currentUserId: number | null | undefined;
  isOwner?: boolean;
  documentsLoading: boolean;
  documentsError?: unknown;
  onRetryDocuments: () => void;
  pendingLoading: boolean;
  pendingError?: unknown;
  onRetryPending: () => void;
  requestPending: boolean;
  decisionPending: boolean;
  withdrawPending?: boolean;
  draftActionPending?: boolean;
  onRequestReversal: (input: {
    supplierInvoiceId: number;
    expectedInvoiceVersion: number;
    requestKey: string;
    reason: string;
    evidenceReference: string;
  }) => Promise<unknown>;
  onRequestPost?: (input: {
    supplierInvoiceId: number;
    expectedInvoiceVersion: number;
    requestKey: string;
    reason: string;
  }) => Promise<unknown>;
  onUpdateDraft?: (input: {
    supplierInvoiceId: number;
    expectedVersion: number;
    requestKey: string;
    reason: string;
    document: {
      externalInvoiceNumber: string;
      invoiceDate: string;
      dueDate?: string | null;
      agreedRate?: string | null;
      taxAmount?: string;
      discountAmount?: string;
      evidenceType: "DOCUMENT_IMAGE" | "PDF" | "EMAIL" | "EDI" | "OTHER";
      evidenceReference: string;
      lines: DraftEditLine[];
    };
  }) => Promise<unknown>;
  onVoidDraft?: (input: {
    supplierInvoiceId: number;
    expectedVersion: number;
    requestKey: string;
    reason: string;
  }) => Promise<unknown>;
  onRunThreeWayMatch?: (input: {
    supplierInvoiceId: number;
    expectedInvoiceVersion: number;
    matchKey: string;
  }) => Promise<unknown>;
  onDecideApproval: Parameters<typeof GovernanceApprovalQueue>[0]["onDecide"];
  onWithdrawApproval?: Parameters<typeof GovernanceApprovalQueue>[0]["onWithdraw"];
}) {
  const can = (path: string) =>
    operationUser == null || canLifecycleOperation(operationUser, path, true);
  const [target, setTarget] = useState<SupplierInvoiceListRow | null>(null);
  const [postTarget, setPostTarget] = useState<SupplierInvoiceListRow | null>(null);
  const [voidTarget, setVoidTarget] = useState<SupplierInvoiceListRow | null>(null);
  const searchStr = useSearch();
  const [editInvoiceId, setEditInvoiceId] = useState<number | null>(null);
  const [detailInvoiceId, setDetailInvoiceId] = useState<number | null>(() => {
    const raw = new URLSearchParams(searchStr).get("invoiceId");
    const parsed = raw ? Number(raw) : NaN;
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  });
  useEffect(() => {
    const raw = new URLSearchParams(searchStr).get("invoiceId");
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isInteger(parsed) && parsed > 0) {
      setDetailInvoiceId(parsed);
    }
  }, [searchStr]);
  const [evidenceReference, setEvidenceReference] = useState("");
  const [reason, setReason] = useState("");
  const [postReason, setPostReason] = useState("");
  const [voidReason, setVoidReason] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("ALL");
  const [settlementFilter, setSettlementFilter] = useState<string>("ALL");

  const editDetailQuery = trpc.supplierInvoiceApproval.get.useQuery(
    { supplierInvoiceId: editInvoiceId ?? 0 },
    { enabled: editInvoiceId != null },
  );
  const [editExtNumber, setEditExtNumber] = useState("");
  const [editInvoiceDate, setEditInvoiceDate] = useState("");
  const [editDueDate, setEditDueDate] = useState("");
  const [editAgreedRate, setEditAgreedRate] = useState("");
  const [editTaxAmount, setEditTaxAmount] = useState("0.00");
  const [editDiscountAmount, setEditDiscountAmount] = useState("0.00");
  const [editEvidenceRef, setEditEvidenceRef] = useState("");
  const [editReason, setEditReason] = useState("");
  const [editLines, setEditLines] = useState<DraftEditLine[]>([]);

  useEffect(() => {
    const d = editDetailQuery.data;
    if (!d || editInvoiceId == null) return;
    const isUsd = d.invoice.currency === "USD";
    const rateDec = moneyInput(d.invoice.agreedRate);
    setEditExtNumber(d.invoice.externalInvoiceNumber ?? d.invoice.invoiceNumber);
    setEditInvoiceDate(toDateInputString(d.invoice.invoiceDate));
    setEditDueDate(toDateInputString(d.invoice.dueDate));
    setEditAgreedRate(d.invoice.agreedRate ? String(d.invoice.agreedRate) : "");
    setEditTaxAmount(
      String(
        d.invoice.documentTaxAmount ??
          (isUsd && rateDec.gt(0)
            ? round2(moneyInput(d.invoice.taxAmount).dividedBy(rateDec)).toFixed(2)
            : (d.invoice.taxAmount ?? "0.00")),
      ),
    );
    setEditDiscountAmount(
      String(
        d.invoice.documentDiscountAmount ??
          (isUsd && rateDec.gt(0)
            ? round2(moneyInput(d.invoice.discountAmount).dividedBy(rateDec)).toFixed(2)
            : (d.invoice.discountAmount ?? "0.00")),
      ),
    );
    setEditEvidenceRef(d.invoice.evidenceReference ?? "تعديل مسودة فاتورة مورد");
    setEditLines(
      d.lines
        .filter((l) => l.purchaseOrderRevisionItemId != null)
        .map((l) => ({
          purchaseOrderRevisionItemId: Number(l.purchaseOrderRevisionItemId),
          description: l.description,
          invoicedBaseQuantity: Number(l.invoicedBaseQuantity),
          unitPrice: isUsd
            ? l.usdUnitPrice != null
              ? String(l.usdUnitPrice)
              : rateDec.gt(0) && l.unitPriceIqd != null
                ? moneyInput(l.unitPriceIqd).dividedBy(rateDec).toFixed(4)
                : "0.0000"
            : String(l.unitPriceIqd ?? "0.00"),
        })),
    );
  }, [editDetailQuery.data, editInvoiceId]);

  const debouncedEditExtNumber = useDebouncedValue(editExtNumber.trim(), 250);
  const editInvoiceData = editDetailQuery.data?.invoice;
  const serverDuplicateCheck =
    trpc.supplierInvoiceApproval.checkDuplicateExternalNumber.useQuery(
      {
        branchId: Number(editInvoiceData?.branchId ?? 0),
        supplierId: Number(editInvoiceData?.supplierId ?? 0),
        externalInvoiceNumber: debouncedEditExtNumber,
        excludeSupplierInvoiceId:
          editInvoiceData?.id != null ? Number(editInvoiceData.id) : null,
      },
      {
        enabled:
          editInvoiceId != null &&
          editInvoiceData != null &&
          Number(editInvoiceData.branchId) > 0 &&
          Number(editInvoiceData.supplierId) > 0 &&
          debouncedEditExtNumber.length > 0 &&
          can("supplierInvoiceApproval.checkDuplicateExternalNumber"),
      },
    );

  const localDuplicateConflict = useMemo(() => {
    if (!editInvoiceData || !editExtNumber.trim()) return null;
    return findConflictingSupplierExternalInvoice(invoices, {
      supplierId: Number(editInvoiceData.supplierId),
      externalInvoiceNumber: editExtNumber,
      excludeSupplierInvoiceId: Number(editInvoiceData.id),
    });
  }, [invoices, editInvoiceData, editExtNumber]);

  const duplicateExternalConflict =
    serverDuplicateCheck.data?.conflictingInvoice ??
    (localDuplicateConflict
      ? {
          id: localDuplicateConflict.id,
          invoiceNumber: localDuplicateConflict.invoiceNumber,
          externalInvoiceNumber: localDuplicateConflict.externalInvoiceNumber,
          status: localDuplicateConflict.status,
          invoiceDate: localDuplicateConflict.invoiceDate,
        }
      : null);

  const editCurrencyCode = editInvoiceData?.currency === "USD" ? "$" : "د.ع";
  const editPreviewTotals = useMemo(
    () =>
      computeSupplierInvoiceDraftEditPreview({
        currency: editInvoiceData?.currency,
        lines: editLines,
        taxAmount: editTaxAmount,
        discountAmount: editDiscountAmount,
        agreedRate: editAgreedRate,
      }),
    [editLines, editTaxAmount, editDiscountAmount, editAgreedRate, editInvoiceData?.currency],
  );

  const requestValid =
    target != null &&
    evidenceReference.trim().length > 0 &&
    reason.trim().length >= 3;

  function close() {
    if (requestPending) return;
    setTarget(null);
    setEvidenceReference("");
    setReason("");
  }

  async function submit() {
    if (!can("supplierInvoiceApproval.requestApproval")) return;
    if (!requestValid || !target) return;
    try {
      await onRequestReversal({
        supplierInvoiceId: target.id,
        expectedInvoiceVersion: target.version,
        requestKey: newGovernanceKey(`supplier-invoice-reversal-${target.id}`),
        reason: reason.trim(),
        evidenceReference: evidenceReference.trim(),
      });
      close();
    } catch {
      // يبقى الحوار مفتوحا لاعادة المحاولة
    }
  }

  async function submitPost() {
    if (!postTarget || !onRequestPost || postReason.trim().length < 3) return;
    try {
      await onRequestPost({
        supplierInvoiceId: postTarget.id,
        expectedInvoiceVersion: postTarget.version,
        requestKey: newGovernanceKey(`supplier-invoice-post-${postTarget.id}`),
        reason: postReason.trim(),
      });
      setPostTarget(null);
      setPostReason("");
    } catch {
      // يبقى الحوار مفتوحا لاعادة المحاولة
    }
  }

  async function submitVoid() {
    if (!voidTarget || !onVoidDraft || voidReason.trim().length < 3) return;
    try {
      await onVoidDraft({
        supplierInvoiceId: voidTarget.id,
        expectedVersion: voidTarget.version,
        requestKey: newGovernanceKey(`supplier-invoice-void-${voidTarget.id}`),
        reason: voidReason.trim(),
      });
      setVoidTarget(null);
      setVoidReason("");
    } catch {
      // يبقى الحوار مفتوحا لاعادة المحاولة
    }
  }

  async function submitEditDraft() {
    const d = editDetailQuery.data;
    if (!d || !onUpdateDraft || editReason.trim().length < 3 || editLines.length === 0) return;
    try {
      await onUpdateDraft({
        supplierInvoiceId: Number(d.invoice.id),
        expectedVersion: Number(d.invoice.version),
        requestKey: newGovernanceKey(`supplier-invoice-edit-${d.invoice.id}`),
        reason: editReason.trim(),
        document: {
          externalInvoiceNumber: editExtNumber.trim(),
          invoiceDate: editInvoiceDate,
          dueDate: editDueDate.trim() || null,
          agreedRate: d.invoice.currency === "USD" ? editAgreedRate.trim() : null,
          taxAmount: editTaxAmount.trim() || "0",
          discountAmount: editDiscountAmount.trim() || "0",
          evidenceType: (d.invoice.evidenceType as any) ?? "OTHER",
          evidenceReference: editEvidenceRef.trim() || "تعديل مسودة فاتورة مورد",
          lines: editLines,
        },
      });
      setEditInvoiceId(null);
      setEditReason("");
    } catch {
      // يبقى الحوار مفتوحا لاعادة المحاولة
    }
  }

  const filteredInvoices = useMemo(() => {
    return invoices.filter((row) => {
      if (statusFilter === "VOIDED") {
        if (row.draftState !== "VOIDED") return false;
      } else if (statusFilter !== "ALL") {
        if (row.draftState === "VOIDED" || row.status !== statusFilter) return false;
      }
      if (settlementFilter !== "ALL" && row.settlementType !== settlementFilter)
        return false;
      return true;
    });
  }, [invoices, statusFilter, settlementFilter]);

  const columns = useMemo<ColumnDef<SupplierInvoiceListRow, unknown>[]>(
    () => [
      {
        accessorKey: "invoiceNumber",
        header: "رقم الفاتورة",
        cell: ({ row }) => (
          <div className="space-y-0.5">
            <div className="font-mono font-semibold" dir="ltr">
              {row.original.invoiceNumber}
            </div>
            {row.original.externalInvoiceNumber && (
              <div
                className="text-2xs text-muted-foreground font-mono"
                dir="ltr"
              >
                فاتورة المورد: {row.original.externalInvoiceNumber}
              </div>
            )}
          </div>
        ),
      },
      {
        accessorKey: "supplierName",
        header: "المورد",
        cell: ({ row }) => (
          <div className="space-y-0.5">
            <div className="font-medium text-foreground">
              {row.original.supplierName ?? "—"}
            </div>
            {row.original.supplierPhone && (
              <div
                className="text-2xs text-muted-foreground font-mono"
                dir="ltr"
              >
                {row.original.supplierPhone}
              </div>
            )}
          </div>
        ),
      },
      {
        accessorKey: "purchaseOrderNumber",
        header: "امر الشراء",
        cell: ({ row }) =>
          row.original.purchaseOrderNumber ? (
            <Link
              href={`/purchases/${row.original.purchaseOrderId ?? ""}`}
              className="font-mono text-xs text-primary font-medium hover:underline inline-flex items-center gap-1"
            >
              <span>{row.original.purchaseOrderNumber}</span>
              <ExternalLink aria-hidden className="size-3" />
            </Link>
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      {
        accessorKey: "settlementType",
        header: "طريقة السداد المتفق عليها",
        cell: ({ row }) => {
          if (row.original.settlementType === "CASH") {
            return (
              <span className="px-2 py-0.5 text-xs rounded-md font-medium badge-status-info">
                {getPurchaseSettlementIntentLabel("CASH")}
              </span>
            );
          }
          if (row.original.settlementType === "CREDIT") {
            return (
              <span className="px-2 py-0.5 text-xs rounded-md font-medium badge-status-pending">
                {getPurchaseSettlementIntentLabel("CREDIT")}
              </span>
            );
          }
          return <span className="text-muted-foreground">—</span>;
        },
      },
      {
        accessorKey: "invoiceDate",
        header: "التاريخ",
        cell: ({ row }) => (
          <div className="space-y-0.5 text-xs">
            <div className="font-mono">{fmtDate(row.original.invoiceDate)}</div>
            {row.original.dueDate && (
              <div className="text-2xs text-muted-foreground font-mono">
                الاستحقاق: {fmtDate(row.original.dueDate)}
              </div>
            )}
          </div>
        ),
      },
      {
        accessorKey: "totalAmount",
        header: "المبلغ",
        cell: ({ row }) => (
          <span dir="ltr" className="font-mono font-semibold">
            {fmt(row.original.totalAmount)}{" "}
            {row.original.currency === "USD" ? "$" : "د.ع"}
          </span>
        ),
      },
      {
        accessorKey: "createdByName",
        header: "المنفذون",
        cell: ({ row }) => (
          <div className="space-y-0.5 text-xs">
            <div>انشاها: {row.original.createdByName ?? "—"}</div>
            {row.original.approvedByName && (
              <div className="text-2xs text-muted-foreground">
                اعتمدها: {row.original.approvedByName}
              </div>
            )}
            {(row.original.postedByName || row.original.isAutoPostedFromPo) && (
              <div className="text-2xs text-muted-foreground">
                رحلها:{" "}
                {row.original.postedByName ?? "ترحيل الي عند الاعتماد"}
              </div>
            )}
          </div>
        ),
      },
      {
        accessorKey: "status",
        header: "الحالة",
        cell: ({ row }) => {
          const voided = row.original.draftState === "VOIDED";
          const stKey = voided ? "VOIDED" : row.original.status;
          const stLabel = voided
            ? "ملغاة (مسودة)"
            : (SUPPLIER_INVOICE_STATUS_LABEL[row.original.status] ?? row.original.status);
          return (
            <span
              className={cn(
                "px-2 py-0.5 text-xs rounded-md font-medium",
                STATUS_CLASS[stKey] ?? "bg-muted",
              )}
            >
              {stLabel}
            </span>
          );
        },
      },
      {
        id: "actions",
        header: "الاجراء",
        cell: ({ row }) => {
          const r = row.original;
          const voided = r.draftState === "VOIDED";
          return (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8 px-2 gap-1 text-xs"
                onClick={() => setDetailInvoiceId(r.id)}
              >
                <Eye aria-hidden className="size-3.5" />
                <span>تفاصيل</span>
              </Button>
              {!voided && (r.status === "DRAFT" || r.status === "ON_HOLD") && onRunThreeWayMatch ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 px-2 gap-1 text-xs"
                  disabled={Boolean(draftActionPending) || !can("supplierInvoiceApproval.runThreeWayMatch")}
                  onClick={() =>
                    void onRunThreeWayMatch({
                      supplierInvoiceId: r.id,
                      expectedInvoiceVersion: r.version,
                      matchKey: newGovernanceKey(`supplier-invoice-match-${r.id}`),
                    })
                  }
                >
                  <CheckCircle2 aria-hidden className="size-3.5" />
                  <span>مطابقة</span>
                </Button>
              ) : null}
              {!voided && r.status === "MATCHED" && onRequestPost ? (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className="h-8 px-2 gap-1 text-xs"
                  disabled={requestPending || !can("supplierInvoiceApproval.requestApproval")}
                  onClick={() => setPostTarget(r)}
                >
                  <ShieldCheck aria-hidden className="size-3.5" />
                  <span>طلب ترحيل</span>
                </Button>
              ) : null}
              {!voided && ["DRAFT", "ON_HOLD", "MATCHED"].includes(r.status) && onUpdateDraft && r.totalAmount != null ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 px-2 gap-1 text-xs"
                  disabled={Boolean(draftActionPending) || !can("supplierInvoiceApproval.updateDraft")}
                  onClick={() => setEditInvoiceId(r.id)}
                >
                  <Pencil aria-hidden className="size-3.5" />
                  <span>تعديل</span>
                </Button>
              ) : null}
              {!voided && ["DRAFT", "ON_HOLD", "MATCHED"].includes(r.status) && onVoidDraft ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2 gap-1 text-xs text-destructive"
                  disabled={Boolean(draftActionPending) || !can("supplierInvoiceApproval.voidDraft")}
                  onClick={() => setVoidTarget(r)}
                >
                  <Trash2 aria-hidden className="size-3.5" />
                  <span>الغاء مسودة</span>
                </Button>
              ) : null}
              {r.status === "POSTED" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 px-2 text-xs"
                  onClick={() => setTarget(r)}
                  disabled={!can("supplierInvoiceApproval.requestApproval")}
                >
                  طلب عكس
                </Button>
              ) : null}
            </div>
          );
        },
      },
    ],
    [draftActionPending, onRequestPost, onRunThreeWayMatch, onUpdateDraft, onVoidDraft, requestPending],
  );

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
            <span className="inline-flex items-center gap-2">
              <FileWarning aria-hidden className="size-4" />
              فواتير الموردين
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={documentsLoading}
              onClick={onRetryDocuments}
            >
              <RotateCcw aria-hidden className="size-4" />
              {ACTION_LABELS.refresh}
            </Button>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <GovernanceRequestNotice>
            الترحيل الاعتيادي يتم تلقائيا عند اعتماد امر الشراء المكتمل الاستلام والمطابق.
            ومن هنا يمكنك مراجعة الفواتير، او عكس فاتورة مرحلة، او تعديل المسودة البديلة وتشغيل مطابقتها الثلاثية وترحيلها او الغاؤها نظاميا.
          </GovernanceRequestNotice>

          <div className="flex flex-wrap items-center gap-3 pt-1 pb-1">
            <div className="flex items-center gap-2">
              <Label
                htmlFor="filter-status"
                className="text-xs text-muted-foreground whitespace-nowrap"
              >
                الحالة:
              </Label>
              <AppSelect
                id="filter-status"
                value={statusFilter}
                onValueChange={setStatusFilter}
                className="w-40 h-8 text-xs"
              >
                <option value="ALL">جميع الحالات</option>
                <option value="POSTED">مرحلة</option>
                <option value="DRAFT">مسودة نشطة</option>
                <option value="MATCHED">مطابقة</option>
                <option value="ON_HOLD">محجوزة</option>
                <option value="REVERSED">معكوسة</option>
                <option value="VOIDED">مسودة ملغاة</option>
              </AppSelect>
            </div>
            <div className="flex items-center gap-2">
              <Label
                htmlFor="filter-settlement"
                className="text-xs text-muted-foreground whitespace-nowrap"
              >
                طريقة السداد:
              </Label>
              <AppSelect
                id="filter-settlement"
                value={settlementFilter}
                onValueChange={setSettlementFilter}
                className="w-36 h-8 text-xs"
              >
                <option value="ALL">جميع الطرق</option>
                <option value="CASH">نقدي</option>
                <option value="CREDIT">اجل</option>
              </AppSelect>
            </div>
          </div>

          {documentsError ? (
            <p role="alert" className="text-sm text-destructive">
              تعذر تحميل فواتير الموردين. اعد المحاولة.
            </p>
          ) : null}
          <DataTable
            columns={columns}
            data={filteredInvoices}
            loading={documentsLoading}
            searchable
            searchPlaceholder="بحث برقم الفاتورة او المورد"
            emptyText="لا توجد فواتير موردين مطابقة للبحث."
          />
        </CardContent>
      </Card>

      <GovernanceApprovalQueue
        reviewAllowed={can("supplierInvoiceApproval.decideApproval")}
        title="طلبات ترحيل وعكس فواتير الموردين"
        scope="supplier-invoice-reversal"
        rows={pendingApprovals}
        currentUserId={currentUserId}
        isOwner={isOwner}
        loading={pendingLoading}
        error={pendingError}
        pending={decisionPending}
        withdrawPending={withdrawPending}
        onRetry={onRetryPending}
        onDecide={onDecideApproval}
        onWithdraw={onWithdrawApproval}
      />

      <SupplierInvoiceDetailDrawer
        supplierInvoiceId={detailInvoiceId}
        open={detailInvoiceId != null}
        onClose={() => setDetailInvoiceId(null)}
        onEditDraft={
          onUpdateDraft && can("supplierInvoiceApproval.updateDraft")
            ? (detail) => {
                if (detail.invoice.totalAmount == null) return;
                setEditInvoiceId(Number(detail.invoice.id));
              }
            : undefined
        }
        onRunMatch={
          onRunThreeWayMatch && can("supplierInvoiceApproval.runThreeWayMatch")
            ? (inv) => {
                void onRunThreeWayMatch({
                  supplierInvoiceId: Number(inv.id),
                  expectedInvoiceVersion: Number(inv.version),
                  matchKey: newGovernanceKey(`supplier-invoice-match-${inv.id}`),
                });
              }
            : undefined
        }
        onVoidDraft={
          onVoidDraft && can("supplierInvoiceApproval.voidDraft")
            ? (inv) =>
                setVoidTarget({
                  id: Number(inv.id),
                  invoiceNumber: inv.invoiceNumber,
                  externalInvoiceNumber: inv.externalInvoiceNumber,
                  version: Number(inv.version),
                  status: inv.status as any,
                  draftState: inv.draftState as any,
                  totalAmount: inv.totalAmount,
                  invoiceDate: inv.invoiceDate,
                })
            : undefined
        }
        onRequestPost={
          onRequestPost && can("supplierInvoiceApproval.requestApproval")
            ? (inv) =>
                setPostTarget({
                  id: Number(inv.id),
                  invoiceNumber: inv.invoiceNumber,
                  externalInvoiceNumber: inv.externalInvoiceNumber,
                  version: Number(inv.version),
                  status: inv.status as any,
                  draftState: inv.draftState as any,
                  totalAmount: inv.totalAmount,
                  invoiceDate: inv.invoiceDate,
                })
            : undefined
        }
        onRequestReversal={
          can("supplierInvoiceApproval.requestApproval")
            ? (invoice) => {
                setDetailInvoiceId(null);
                setTarget({
                  id: Number(invoice.id),
                  invoiceNumber: invoice.invoiceNumber,
                  externalInvoiceNumber: invoice.externalInvoiceNumber,
                  version: Number(invoice.version),
                  status: invoice.status as any,
                  draftState: invoice.draftState as any,
                  supplierId: Number(invoice.supplierId),
                  supplierName: invoice.supplierName,
                  supplierPhone: invoice.supplierPhone,
                  purchaseOrderId: invoice.purchaseOrderId,
                  purchaseOrderNumber: invoice.purchaseOrderNumber,
                  settlementType: invoice.settlementType,
                  createdByName: invoice.createdByName,
                  approvedByName: invoice.approvedByName,
                  postedByName: invoice.postedByName,
                  isAutoPostedFromPo: invoice.isAutoPostedFromPo,
                  postedAt: invoice.postedAt,
                  totalAmount: invoice.totalAmount,
                  subtotal: invoice.subtotal,
                  discountAmount: invoice.discountAmount,
                  taxAmount: invoice.taxAmount,
                  currency: invoice.currency,
                  dueDate: invoice.dueDate,
                  invoiceDate: invoice.invoiceDate,
                });
              }
            : undefined
        }
      />

      <Dialog open={target != null} onOpenChange={(open) => !open && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>طلب عكس فاتورة {target?.invoiceNumber}</DialogTitle>
            <DialogDescription>
              الطلب لا يغير القيود او ذمة المورد حتى يعتمده مستخدم مستقل.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="supplier-invoice-reversal-evidence">
                مرجع الدليل
              </Label>
              <Input
                id="supplier-invoice-reversal-evidence"
                value={evidenceReference}
                maxLength={500}
                onChange={(event) => setEvidenceReference(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="supplier-invoice-reversal-reason">السبب</Label>
              <Textarea
                id="supplier-invoice-reversal-reason"
                value={reason}
                rows={4}
                maxLength={500}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={requestPending}
              onClick={close}
            >
              تراجع
            </Button>
            <SubmitButton
              type="button"
              pending={requestPending}
              pendingText={ACTION_LABELS.sending}
              disabled={
                !requestValid || !can("supplierInvoiceApproval.requestApproval")
              }
              onClick={() => void submit()}
            >
              ارسال طلب العكس للاعتماد
            </SubmitButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={postTarget != null} onOpenChange={(open) => { if (!open && !requestPending) { setPostTarget(null); setPostReason(""); } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>طلب ترحيل الفاتورة المطابقة {postTarget?.invoiceNumber}</DialogTitle>
            <DialogDescription>
              يرسل طلب ترحيل الفاتورة الى حساب الذمم الدائنة وتصفية وسيط الاستلام غير المفوّتر بعد اجتياز المطابقة الثلاثية.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="supplier-invoice-post-reason">سبب الترحيل</Label>
            <Textarea
              id="supplier-invoice-post-reason"
              value={postReason}
              rows={3}
              maxLength={500}
              onChange={(event) => setPostReason(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={requestPending}
              onClick={() => { setPostTarget(null); setPostReason(""); }}
            >
              تراجع
            </Button>
            <SubmitButton
              type="button"
              pending={requestPending}
              pendingText={ACTION_LABELS.sending}
              disabled={postReason.trim().length < 3}
              onClick={() => void submitPost()}
            >
              ارسال طلب الترحيل للاعتماد
            </SubmitButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={voidTarget != null} onOpenChange={(open) => { if (!open && !draftActionPending) { setVoidTarget(null); setVoidReason(""); } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>الغاء مسودة فاتورة {voidTarget?.invoiceNumber}</DialogTitle>
            <DialogDescription>
              يلغي المسودة نظاميا مع توثيق السبب في سجل مراجعات المسودات حتى لا تحجز اقفال الشهر المالي.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="supplier-invoice-void-reason">سبب الغاء المسودة</Label>
            <Textarea
              id="supplier-invoice-void-reason"
              value={voidReason}
              rows={3}
              maxLength={500}
              onChange={(event) => setVoidReason(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={Boolean(draftActionPending)}
              onClick={() => { setVoidTarget(null); setVoidReason(""); }}
            >
              تراجع
            </Button>
            <SubmitButton
              type="button"
              pending={Boolean(draftActionPending)}
              pendingText={ACTION_LABELS.saving}
              disabled={voidReason.trim().length < 3}
              onClick={() => void submitVoid()}
            >
              تاكيد الغاء المسودة
            </SubmitButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={editInvoiceId != null} onOpenChange={(open) => { if (!open && !draftActionPending) { setEditInvoiceId(null); setEditReason(""); } }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>تعديل مسودة فاتورة المورد {editDetailQuery.data?.invoice.invoiceNumber}</DialogTitle>
            <DialogDescription>
              يحفظ تعديل المسودة في سجل المراجعات غير القابل للمحو ويعيدها لحالة المسودة لاعادة تشغيل المطابقة الثلاثية.
            </DialogDescription>
          </DialogHeader>
          {editDetailQuery.isLoading ? (
            <p className="text-sm text-muted-foreground">جار تحميل بيانات المسودة...</p>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="edit-draft-ext-no">رقم فاتورة المورد الخارجي</Label>
                  <Input
                    id="edit-draft-ext-no"
                    value={editExtNumber}
                    onChange={(e) => setEditExtNumber(e.target.value)}
                  />
                  {duplicateExternalConflict && (
                    <p
                      role="alert"
                      className="flex items-start gap-1.5 rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-2xs font-semibold text-destructive"
                    >
                      <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                      <span>
                        تنبيه تكرار فاتورة ورقية: هذا الرقم مطابق للفاتورة القائمة ({duplicateExternalConflict.invoiceNumber}) لنفس المورد. صحح الرقم قبل الحفظ.
                      </span>
                    </p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="edit-draft-date">تاريخ الفاتورة</Label>
                  <Input
                    id="edit-draft-date"
                    type="date"
                    value={editInvoiceDate}
                    onChange={(e) => setEditInvoiceDate(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="edit-draft-tax">مبلغ الضريبة ({editCurrencyCode})</Label>
                  <MoneyInput
                    id="edit-draft-tax"
                    value={editTaxAmount}
                    onChange={setEditTaxAmount}
                    ariaLabel="مبلغ الضريبة"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="edit-draft-discount">مبلغ الخصم ({editCurrencyCode})</Label>
                  <MoneyInput
                    id="edit-draft-discount"
                    value={editDiscountAmount}
                    onChange={setEditDiscountAmount}
                    ariaLabel="مبلغ الخصم"
                  />
                </div>
                {editDetailQuery.data?.invoice.currency === "USD" ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-draft-rate">سعر الصرف المتفق عليه</Label>
                    <MoneyInput
                      id="edit-draft-rate"
                      value={editAgreedRate}
                      onChange={setEditAgreedRate}
                      decimals={4}
                      ariaLabel="سعر الصرف المتفق عليه"
                    />
                  </div>
                ) : null}
                <div className="space-y-1.5">
                  <Label htmlFor="edit-draft-ev">مرجع الدليل</Label>
                  <Input
                    id="edit-draft-ev"
                    value={editEvidenceRef}
                    onChange={(e) => setEditEvidenceRef(e.target.value)}
                  />
                </div>
              </div>

              <div className="space-y-2 border rounded-md p-3">
                <div className="text-xs font-semibold">بنود الفاتورة</div>
                {editLines.map((line, index) => (
                  <div key={line.purchaseOrderRevisionItemId} className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-end border-b pb-2 last:border-b-0 last:pb-0">
                    <div className="text-xs font-medium truncate">{line.description}</div>
                    <div className="space-y-1">
                      <Label htmlFor={`sinv-edit-qty-${line.purchaseOrderRevisionItemId}`} className="text-2xs">الكمية بالوحدة الاساس</Label>
                      <Input
                        id={`sinv-edit-qty-${line.purchaseOrderRevisionItemId}`}
                        type="number"
                        min={1}
                        value={line.invoicedBaseQuantity}
                        onChange={(e) => {
                          const qty = Math.max(1, Number(e.target.value) || 1);
                          setEditLines((prev) =>
                            prev.map((item, idx) => (idx === index ? { ...item, invoicedBaseQuantity: qty } : item)),
                          );
                        }}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`supplier-inv-edit-price-${index}`} className="text-2xs">سعر الوحدة ({editCurrencyCode})</Label>
                      <MoneyInput
                        id={`supplier-inv-edit-price-${index}`}
                        value={line.unitPrice}
                        decimals={editDetailQuery.data?.invoice.currency === "USD" ? 4 : 2}
                        ariaLabel="سعر الوحدة"
                        onChange={(val) => {
                          setEditLines((prev) =>
                            prev.map((item, idx) => (idx === index ? { ...item, unitPrice: val } : item)),
                          );
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/25 px-3 py-2 text-xs">
                <span>
                  صافي المستند ({editCurrencyCode}):{" "}
                  <strong dir="ltr" className="font-mono">
                    {fmt(editPreviewTotals.totalDoc)} {editCurrencyCode}
                  </strong>
                </span>
                {editInvoiceData?.currency === "USD" && editPreviewTotals.totalIqd && (
                  <span className="text-muted-foreground">
                    المعادل الدفتري:{" "}
                    <strong dir="ltr" className="font-mono text-foreground">
                      {fmt(editPreviewTotals.totalIqd)} د.ع
                    </strong>
                  </span>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="edit-draft-reason">سبب تعديل المسودة</Label>
                <Textarea
                  id="edit-draft-reason"
                  rows={2}
                  value={editReason}
                  onChange={(e) => setEditReason(e.target.value)}
                />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={Boolean(draftActionPending)}
              onClick={() => { setEditInvoiceId(null); setEditReason(""); }}
            >
              تراجع
            </Button>
            <SubmitButton
              type="button"
              pending={Boolean(draftActionPending)}
              pendingText={ACTION_LABELS.saving}
              disabled={
                editDetailQuery.isLoading ||
                !editExtNumber.trim() ||
                duplicateExternalConflict != null ||
                !editInvoiceDate ||
                editLines.length === 0 ||
                editReason.trim().length < 3
              }
              onClick={() => void submitEditDraft()}
            >
              حفظ تعديل المسودة
            </SubmitButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
