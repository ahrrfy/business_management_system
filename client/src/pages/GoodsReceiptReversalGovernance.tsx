import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useSearch } from "wouter";
import { PackageMinus } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState } from "@/components/PageState";
import { DecideInInboxNotice } from "@/components/purchases/DecideInInboxNotice";
import type { GovernanceQueueRow } from "@/components/purchases/GovernanceApprovalQueue";
import {
  GoodsReceiptReversalGovernanceWorkspace,
  type GoodsReceiptDetailItem,
  type GoodsReceiptListRow,
} from "@/components/purchases/GoodsReceiptReversalGovernanceWorkspace";
import { governanceDecisionMessage } from "@/components/purchases/purchaseGovernanceUiPolicy";
import { AppSelect } from "@/components/ui/AppSelect";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export default function GoodsReceiptReversalGovernance() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const canCrossBranches = me.data?.role === "admin" || me.data?.isOwner === true;
  const branches = trpc.branches.list.useQuery(undefined, { enabled: canCrossBranches });
  const [pickedBranchId, setPickedBranchId] = useState("");
  useEffect(() => {
    if (me.data?.branchId != null) setPickedBranchId(String(me.data.branchId));
  }, [me.data?.branchId]);
  const branchId =
    canCrossBranches && pickedBranchId
      ? Number(pickedBranchId)
      : me.data?.branchId != null
        ? Number(me.data.branchId)
        : null;
  const queryBranchId = branchId === null ? 0 : branchId;
  const enabled = queryBranchId > 0;
  const [selectedReceiptId, setSelectedReceiptId] = useState<number | null>(null);
  const [location] = useLocation();
  const search = useSearch();
  const urlPurchaseOrderId = useMemo(() => {
    const raw = new URLSearchParams(search).get("purchaseOrderId");
    const n = raw ? Number(raw) : NaN;
    return Number.isInteger(n) && n > 0 ? n : null;
  }, [search]);
  const prefilledPoIdRef = useRef<number | null>(null);

  const receiptsQuery = trpc.goodsReceiptReversal.list.useQuery(
    { branchId: queryBranchId, limit: 200 },
    { enabled },
  );
  const pendingQuery = trpc.goodsReceiptReversal.pendingReversals.useQuery(
    { branchId: queryBranchId },
    { enabled },
  );
  const detailQuery = trpc.goodsReceiptReversal.get.useQuery(
    { goodsReceiptId: selectedReceiptId ?? 0 },
    { enabled: selectedReceiptId != null },
  );

  const receipts = useMemo<GoodsReceiptListRow[]>(
    () =>
      (receiptsQuery.data ?? []).map((row) => ({
        id: Number(row.id),
        receiptNumber: row.receiptNumber,
        purchaseOrderId: "purchaseOrderId" in row && row.purchaseOrderId != null ? Number(row.purchaseOrderId) : null,
        poNumber: "poNumber" in row ? (row.poNumber as string | null) : null,
        poStatus: "poStatus" in row ? (row.poStatus as string | null) : null,
        version: Number(row.version),
        status: row.status,
        totalAmount: row.totalAmount,
        receivedAt: row.receivedAt,
      })),
    [receiptsQuery.data],
  );
  const pendingReversals = useMemo<GovernanceQueueRow[]>(
    () =>
      (pendingQuery.data ?? []).map((row) => ({
        id: Number(row.id),
        requestedBy: Number(row.requestedBy),
        requestedAt: row.requestedAt,
        title: "عكس استلام بضاعة",
        reference: `GRN-REVERSAL-${row.goodsReceiptId}`,
        reason: row.reason,
      })),
    [pendingQuery.data],
  );
  const detailItems = useMemo<GoodsReceiptDetailItem[]>(
    () =>
      (detailQuery.data?.items ?? []).map((row) => ({
        id: Number(row.id),
        lineNo: Number(row.lineNo),
        productName: row.productName,
        variantSku: row.variantSku,
        acceptedBaseQuantity: Number(row.acceptedBaseQuantity),
        reversedBaseQuantity: Number(row.reversedBaseQuantity),
        returnedBaseQuantity: Number(row.returnedBaseQuantity),
      })),
    [detailQuery.data],
  );

  useEffect(() => {
    if (urlPurchaseOrderId == null || receipts.length === 0) return;
    if (prefilledPoIdRef.current === urlPurchaseOrderId) return;
    const matched = receipts.find((r) => r.purchaseOrderId === urlPurchaseOrderId);
    if (matched) {
      prefilledPoIdRef.current = urlPurchaseOrderId;
      setSelectedReceiptId(matched.id);
    }
  }, [urlPurchaseOrderId, receipts]);

  async function invalidateAll() {
    await Promise.all([
      utils.goodsReceiptReversal.list.invalidate(),
      utils.goodsReceiptReversal.pendingReversals.invalidate(),
      utils.goodsReceiptReversal.get.invalidate(),
      utils.purchases.invalidate(),
    ]);
  }
  const requestReversal = trpc.goodsReceiptReversal.requestReversal.useMutation({
    onSuccess: async () => {
      notify.info("تم ارسال طلب عكس الاستلام للاعتماد", "لم يتغير المخزون او القيد بعد");
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const recreateAfterReversal = trpc.goodsReceiptReversal.recreateAfterReversal.useMutation({
    onSuccess: async (res) => {
      notify.ok(`تم اعادة استلام البضاعة باذن رقم ${res.receiptNumber}`);
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const decideReversal = trpc.goodsReceiptReversal.decideReversal.useMutation({
    onSuccess: async (result) => {
      const message = governanceDecisionMessage(result.status);
      result.status === "APPROVED" ? notify.ok(message) : notify.info(message);
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const withdrawReversal = trpc.goodsReceiptReversal.withdrawReversal.useMutation({
    onSuccess: async () => {
      notify.ok("تم سحب طلب عكس الاستلام المعلّق");
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });

  return (
    <div className="space-y-4">
      <PageHeader
        title="عكس استلام البضاعة واعادة الاستلام"
        description="عكس اذن استلام مستند لاثر مالي ومخزني حقيقي عبر اعتماد مستقل، مع اتاحة اعادة الاستلام المحكوم بعد العكس."
        icon={<PackageMinus aria-hidden className="size-6" />}
        backHref={location === "/purchases" ? undefined : "/purchases"}
        backLabel={location === "/purchases" ? undefined : "المشتريات"}
        actions={
          canCrossBranches || me.data?.branchId == null ? (
            <AppSelect
              value={pickedBranchId}
              onValueChange={setPickedBranchId}
              className="w-52"
              aria-label="الفرع"
            >
              <option value="">اختر الفرع</option>
              {(branches.data ?? []).map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              ))}
            </AppSelect>
          ) : undefined
        }
      />
      <DecideInInboxNotice />
      {me.isLoading ? (
        <LoadingState />
      ) : branchId == null ? (
        <div
          role="status"
          className="rounded-md border p-8 text-center text-sm text-muted-foreground"
        >
          اختر فرعا لعرض اذون الاستلام.
        </div>
      ) : (
        <GoodsReceiptReversalGovernanceWorkspace
          operationUser={me.data}
          receipts={receipts}
          pendingReversals={pendingReversals}
          currentUserId={me.data?.id}
          isOwner={me.data?.isOwner === true}
          documentsLoading={receiptsQuery.isLoading}
          documentsError={receiptsQuery.error}
          onRetryDocuments={() => void receiptsQuery.refetch()}
          pendingLoading={pendingQuery.isLoading}
          pendingError={pendingQuery.error}
          onRetryPending={() => void pendingQuery.refetch()}
          requestPending={requestReversal.isPending}
          decisionPending={decideReversal.isPending}
          withdrawPending={withdrawReversal.isPending}
          recreatePending={recreateAfterReversal.isPending}
          selectedReceiptId={selectedReceiptId}
          onSelectReceipt={setSelectedReceiptId}
          detailItems={detailItems}
          detailReversals={(detailQuery.data?.reversals ?? []).map((r) => ({
            id: Number(r.id),
            reversalNumber: r.reversalNumber,
            totalAmount: String(r.totalAmount),
            reason: r.reason,
            createdAt: r.postedAt,
          }))}
          detailAccountingLinks={(detailQuery.data?.accountingLinks ?? []).map((l) => ({
            id: Number(l.id),
            linkType: l.linkType,
            accountingEntryId: Number(l.accountingEntryId),
            amount: String(l.amount),
          }))}
          detailLoading={detailQuery.isLoading}
          onRequestReversal={(input) => requestReversal.mutateAsync(input)}
          onRecreateAfterReversal={(input) => recreateAfterReversal.mutateAsync(input)}
          onDecideReversal={(input) => decideReversal.mutateAsync(input)}
          onWithdrawReversal={(input) => withdrawReversal.mutateAsync(input)}
        />
      )}
    </div>
  );
}
