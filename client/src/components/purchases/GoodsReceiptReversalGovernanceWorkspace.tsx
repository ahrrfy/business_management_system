import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import type { OperationUser } from "@shared/operationPermissions";
import { useEffect, useMemo, useState } from "react";
import { PackageCheck, PackageMinus, RotateCcw } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import { ACTION_LABELS } from "@shared/actionLabels";
import { GOODS_RECEIPT_REVERSAL_STATUS_LABELS } from "@shared/terms";
import { DataTable } from "@/components/data-table/DataTable";
import {
  GovernanceApprovalQueue,
  type GovernanceQueueRow,
} from "./GovernanceApprovalQueue";
import { GovernanceRequestNotice } from "./GovernanceRequestNotice";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Textarea } from "@/components/ui/textarea";
import { fmt } from "@/lib/money";
import { fmtDate } from "@/lib/date";
import { newGovernanceKey } from "./purchaseGovernanceUiPolicy";

export type GoodsReceiptListRow = {
  id: number;
  receiptNumber: string;
  purchaseOrderId?: number | null;
  poNumber?: string | null;
  poStatus?: string | null;
  version: number;
  status: "POSTED" | "PARTIALLY_REVERSED" | "REVERSED";
  totalAmount: string | null;
  receivedAt: string | Date;
};

export type GoodsReceiptDetailItem = {
  id: number;
  lineNo: number;
  productName: string;
  variantSku: string;
  acceptedBaseQuantity: number;
  reversedBaseQuantity: number;
  returnedBaseQuantity: number;
};

const STATUS_LABEL: Record<GoodsReceiptListRow["status"], string> =
  GOODS_RECEIPT_REVERSAL_STATUS_LABELS;

export function GoodsReceiptReversalGovernanceWorkspace({
  operationUser,
  receipts,
  pendingReversals,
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
  recreatePending,
  selectedReceiptId,
  onSelectReceipt,
  detailItems,
  detailReversals,
  detailAccountingLinks,
  detailLoading,
  withdrawPending = false,
  onRequestReversal,
  onRecreateAfterReversal,
  onDecideReversal,
  onWithdrawReversal,
}: {
  operationUser?: OperationUser | null;
  receipts: GoodsReceiptListRow[];
  pendingReversals: GovernanceQueueRow[];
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
  recreatePending?: boolean;
  selectedReceiptId: number | null;
  onSelectReceipt: (receiptId: number | null) => void;
  detailItems: GoodsReceiptDetailItem[];
  detailReversals?: Array<{
    id: number;
    reversalNumber: string;
    totalAmount: string;
    reason: string;
    createdAt: string | Date;
  }>;
  detailAccountingLinks?: Array<{
    id: number;
    linkType: string;
    accountingEntryId: number;
    amount: string;
  }>;
  detailLoading: boolean;
  onRequestReversal: (input: {
    goodsReceiptId: number;
    expectedReceiptVersion: number;
    requestKey: string;
    reason: string;
    lines: Array<{ goodsReceiptItemId: number; baseQuantity: number }>;
  }) => Promise<unknown>;
  onRecreateAfterReversal?: (input: {
    purchaseOrderId: number;
    clientRequestId: string;
    supplierDeliveryNote?: string | null;
    notes?: string | null;
  }) => Promise<unknown>;
  onDecideReversal: Parameters<typeof GovernanceApprovalQueue>[0]["onDecide"];
  onWithdrawReversal?: Parameters<typeof GovernanceApprovalQueue>[0]["onWithdraw"];
}) {
  const can = (path: string) =>
    operationUser == null || canLifecycleOperation(operationUser, path, true);
  const [reason, setReason] = useState("");
  const [recreateTarget, setRecreateTarget] = useState<GoodsReceiptListRow | null>(null);
  const [deliveryNote, setDeliveryNote] = useState("");
  const [recreateNotes, setRecreateNotes] = useState("");
  const selectedReceipt =
    receipts.find((row) => row.id === selectedReceiptId) ?? null;

  useEffect(() => {
    if (!selectedReceiptId) setReason("");
  }, [selectedReceiptId]);

  const lines = useMemo(
    () =>
      detailItems
        .map((item) => ({
          goodsReceiptItemId: item.id,
          baseQuantity:
            item.acceptedBaseQuantity -
            item.reversedBaseQuantity -
            item.returnedBaseQuantity,
        }))
        .filter((line) => line.baseQuantity > 0),
    [detailItems],
  );
  const requestValid =
    selectedReceipt != null && lines.length > 0 && reason.trim().length >= 3;

  function close() {
    if (requestPending) return;
    onSelectReceipt(null);
  }

  async function submit() {
    if (!can("goodsReceiptReversal.requestReversal")) return;
    if (!requestValid || !selectedReceipt) return;
    try {
      await onRequestReversal({
        goodsReceiptId: selectedReceipt.id,
        expectedReceiptVersion: selectedReceipt.version,
        requestKey: newGovernanceKey(`grn-reversal-${selectedReceipt.id}`),
        reason: reason.trim(),
        lines,
      });
      onSelectReceipt(null);
    } catch {
      // يبقى الحوار مفتوحا لاعادة المحاولة
    }
  }

  async function submitRecreate() {
    if (!recreateTarget?.purchaseOrderId || !onRecreateAfterReversal) return;
    try {
      await onRecreateAfterReversal({
        purchaseOrderId: recreateTarget.purchaseOrderId,
        clientRequestId: newGovernanceKey(`grn-recreate-${recreateTarget.purchaseOrderId}`),
        supplierDeliveryNote: deliveryNote.trim() || null,
        notes: recreateNotes.trim() || null,
      });
      setRecreateTarget(null);
      setDeliveryNote("");
      setRecreateNotes("");
    } catch {
      // يبقى الحوار مفتوحا لاعادة المحاولة
    }
  }

  const columns = useMemo<ColumnDef<GoodsReceiptListRow, unknown>[]>(
    () => [
      {
        accessorKey: "receiptNumber",
        header: "رقم الاذن",
        cell: ({ row }) => (
          <div className="space-y-0.5">
            <bdi dir="ltr" className="font-mono font-semibold">{row.original.receiptNumber}</bdi>
            {row.original.poNumber ? (
              <div className="text-2xs text-muted-foreground font-mono" dir="ltr">
                {row.original.poNumber}
              </div>
            ) : null}
          </div>
        ),
      },
      {
        accessorKey: "receivedAt",
        header: "تاريخ الاستلام",
        cell: ({ row }) => fmtDate(row.original.receivedAt),
      },
      {
        accessorKey: "totalAmount",
        header: "القيمة",
        cell: ({ row }) => (
          <span dir="ltr" className="font-semibold">
            {row.original.totalAmount == null ? "—" : `${fmt(row.original.totalAmount)} د.ع`}
          </span>
        ),
      },
      {
        accessorKey: "status",
        header: "الحالة",
        cell: ({ row }) => STATUS_LABEL[row.original.status],
      },
      {
        id: "actions",
        header: "الاجراء",
        cell: ({ row }) => {
          const r = row.original;
          const canRecreate =
            onRecreateAfterReversal != null &&
            r.purchaseOrderId != null &&
            r.poStatus === "CONFIRMED" &&
            (r.status === "REVERSED" || r.status === "PARTIALLY_REVERSED");
          return (
            <div className="flex flex-wrap items-center gap-1.5">
              {r.status !== "REVERSED" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onSelectReceipt(r.id)}
                  disabled={!can("goodsReceiptReversal.requestReversal")}
                >
                  طلب عكس
                </Button>
              ) : null}
              {canRecreate ? (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className="gap-1"
                  onClick={() => setRecreateTarget(r)}
                  disabled={Boolean(recreatePending) || !can("goodsReceiptReversal.recreateAfterReversal")}
                >
                  <PackageCheck aria-hidden className="size-3.5" />
                  <span>اعادة الاستلام</span>
                </Button>
              ) : r.status === "REVERSED" ? (
                <span className="text-muted-foreground">—</span>
              ) : null}
            </div>
          );
        },
      },
    ],
    [onRecreateAfterReversal, onSelectReceipt, recreatePending],
  );

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
            <span className="inline-flex items-center gap-2">
              <PackageMinus aria-hidden className="size-4" />
              اذون الاستلام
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
            عكس الاستلام يخرج مخزونا ادخل ويمحو التزام الاستلام غير المفوّتر بعد اعتماد مستقل. وبعد اعتماد العكس على امر الشراء المؤكد يمكنك اعادة الاستلام المحكوم للكميات المتبقية او الغاء امر الشراء من شاشة الامر.
          </GovernanceRequestNotice>
          {documentsError ? (
            <p role="alert" className="text-sm text-destructive">
              تعذر تحميل اذون الاستلام. اعد المحاولة.
            </p>
          ) : null}
          <DataTable
            columns={columns}
            data={receipts}
            loading={documentsLoading}
            searchable
            searchPlaceholder="بحث برقم الاذن"
            emptyText="لا توجد اذون استلام بعد."
          />
        </CardContent>
      </Card>

      <GovernanceApprovalQueue
        reviewAllowed={can("goodsReceiptReversal.decideReversal")}
        title="طلبات عكس الاستلام"
        scope="goods-receipt-reversal"
        rows={pendingReversals}
        currentUserId={currentUserId}
        isOwner={isOwner}
        loading={pendingLoading}
        error={pendingError}
        pending={decisionPending}
        withdrawPending={withdrawPending}
        onRetry={onRetryPending}
        onDecide={onDecideReversal}
        onWithdraw={onWithdrawReversal}
      />

      <Dialog
        open={selectedReceiptId != null}
        onOpenChange={(open) => !open && close()}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              طلب عكس اذن الاستلام {selectedReceipt?.receiptNumber}
            </DialogTitle>
            <DialogDescription>
              يعكس الطلب الاذن بالكامل — كل بند بكامل كميته المتاحة. الطلب لا يغير المخزون او القيود حتى يعتمده مستخدم مستقل.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {detailLoading ? (
              <p className="text-sm text-muted-foreground">
                {ACTION_LABELS.loading}
              </p>
            ) : (
              <div className="space-y-2 rounded-md border p-3">
                {detailItems.map((item) => {
                  const available =
                    item.acceptedBaseQuantity -
                    item.reversedBaseQuantity -
                    item.returnedBaseQuantity;
                  return (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 text-sm"
                    >
                      <div>
                        <p>{item.productName}</p>
                        <p className="text-xs text-muted-foreground">
                          <bdi dir="ltr">{item.variantSku}</bdi>
                        </p>
                      </div>
                      <span
                        dir="ltr"
                        className={
                          available > 0
                            ? "font-semibold"
                            : "text-muted-foreground line-through"
                        }
                      >
                        {available > 0
                          ? `يعكس بالكامل: ${available}`
                          : "لا شيء متاح للعكس"}
                      </span>
                    </div>
                  );
                })}
                {!detailLoading && lines.length === 0 ? (
                  <p role="alert" className="text-sm text-destructive">
                    لا كمية متاحة للعكس على هذا الاذن — كل بنودها مربوطة بفاتورة مورد مطابقة او مرتجع سابق.
                  </p>
                ) : null}
                {(detailReversals?.length ?? 0) > 0 ? (
                  <div className="mt-2 border-t pt-2 space-y-1 text-xs">
                    <p className="font-semibold">مستندات العكس المسجلة:</p>
                    {detailReversals!.map((rev) => (
                      <div key={rev.id} className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                        <bdi dir="ltr" className="font-mono text-foreground">{rev.reversalNumber}</bdi>
                        <span dir="ltr">{fmt(rev.totalAmount)} د.ع</span>
                        <span>{fmtDate(rev.createdAt)}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
                {(detailAccountingLinks?.length ?? 0) > 0 ? (
                  <div className="mt-2 border-t pt-2 space-y-1 text-xs">
                    <p className="font-semibold">روابط القيود المحاسبية (الاستلام غير المفوّتر):</p>
                    {detailAccountingLinks!.map((lnk) => (
                      <div key={lnk.id} className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                        <span>{lnk.linkType === "GRNI_RECOGNITION" ? "ترحيل استلام" : lnk.linkType === "GRNI_REVERSAL" ? "عكس استلام" : "قيد شراء"}</span>
                        <bdi dir="ltr" className="font-mono">قيد #{lnk.accountingEntryId}</bdi>
                        <span dir="ltr">{fmt(lnk.amount)} د.ع</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor="grn-reversal-reason">سبب العكس</Label>
              <Textarea
                id="grn-reversal-reason"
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
                !requestValid || !can("goodsReceiptReversal.requestReversal")
              }
              onClick={() => void submit()}
            >
              ارسال طلب عكس الاذن كاملا للاعتماد
            </SubmitButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={recreateTarget != null}
        onOpenChange={(open) => {
          if (!open && !recreatePending) {
            setRecreateTarget(null);
            setDeliveryNote("");
            setRecreateNotes("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              اعادة استلام البضاعة لامر الشراء {recreateTarget?.poNumber ?? `#${recreateTarget?.purchaseOrderId ?? ""}`}
            </DialogTitle>
            <DialogDescription>
              ينشئ اذن استلام جديدا للكميات المتبقية على النسخة المعتمدة لامر الشراء بعد عكس الاستلام السابق، مع اثبات مخزون ووسيط الاستلام غير المفوّتر ذريا.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="grn-recreate-delivery-note">رقم اشعار تسليم المورد (اختياري)</Label>
              <Input
                id="grn-recreate-delivery-note"
                value={deliveryNote}
                maxLength={160}
                onChange={(e) => setDeliveryNote(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="grn-recreate-notes">ملاحظات الاستلام (اختياري)</Label>
              <Textarea
                id="grn-recreate-notes"
                rows={3}
                maxLength={500}
                value={recreateNotes}
                onChange={(e) => setRecreateNotes(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={Boolean(recreatePending)}
              onClick={() => {
                setRecreateTarget(null);
                setDeliveryNote("");
                setRecreateNotes("");
              }}
            >
              تراجع
            </Button>
            <SubmitButton
              type="button"
              pending={Boolean(recreatePending)}
              pendingText={ACTION_LABELS.saving}
              onClick={() => void submitRecreate()}
            >
              تاكيد اعادة الاستلام
            </SubmitButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
