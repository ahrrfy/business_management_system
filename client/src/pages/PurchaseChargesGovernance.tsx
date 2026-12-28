import { useEffect, useMemo, useRef, useState } from "react";
import { ReceiptText } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState } from "@/components/PageState";
import { DecideInInboxNotice } from "@/components/purchases/DecideInInboxNotice";
import type { GovernanceQueueRow } from "@/components/purchases/GovernanceApprovalQueue";
import {
  PurchaseChargesGovernanceWorkspace,
  type PurchaseChargeListRow,
  type PurchaseChargeSource,
} from "@/components/purchases/PurchaseChargesGovernanceWorkspace";
import { governanceDecisionMessage } from "@/components/purchases/purchaseGovernanceUiPolicy";
import { ScopedBranchSelect, canUserCrossBranches } from "@/components/form/ScopedBranchSelect";
import { fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterInputs } from "@/lib/trpc";

export default function PurchaseChargesGovernance() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();
  const [pickedBranchId, setPickedBranchId] = useState("");
  const canCross = canUserCrossBranches(me.data);
  useEffect(() => {
    if (!pickedBranchId && me.data?.branchId != null) {
      setPickedBranchId(String(me.data.branchId));
    }
  }, [me.data?.branchId, pickedBranchId]);
  const branchId = canCross
    ? pickedBranchId
      ? Number(pickedBranchId)
      : me.data?.branchId != null
        ? Number(me.data.branchId)
        : null
    : me.data?.branchId != null
      ? Number(me.data.branchId)
      : null;
  const queryBranchId = branchId === null ? 0 : branchId;
  const enabled = queryBranchId > 0;
  const sourcesQuery = trpc.purchaseCharges.sources.useQuery(
    { branchId: queryBranchId, limit: 200 },
    { enabled },
  );
  const chargesQuery = trpc.purchaseCharges.list.useQuery(
    { branchId: queryBranchId, limit: 200 },
    { enabled },
  );
  const pendingQuery = trpc.purchaseCharges.pendingControls.useQuery(
    { branchId: queryBranchId },
    { enabled },
  );

  const sources = useMemo<PurchaseChargeSource[]>(() => {
    const data = sourcesQuery.data;
    if (!data) return [];
    return [
      ...data.orders.map((row) => ({
        key: `PO:${row.id}`,
        kind: "PURCHASE_ORDER" as const,
        id: Number(row.id),
        label: `أمر ${row.poNumber}`,
        supplierId: Number(row.supplierId),
        amount: row.total,
      })),
      ...data.goodsReceipts.map((row) => ({
        key: `GRN:${row.id}`,
        kind: "GOODS_RECEIPT" as const,
        id: Number(row.id),
        label: `استلام ${row.receiptNumber}`,
        supplierId: Number(row.supplierId),
        amount: row.totalAmount,
      })),
      ...data.supplierInvoices.map((row) => ({
        key: `INV:${row.id}`,
        kind: "SUPPLIER_INVOICE" as const,
        id: Number(row.id),
        label: `فاتورة ${row.externalInvoiceNumber || row.invoiceNumber}`,
        supplierId: Number(row.supplierId),
        amount: row.totalAmount,
      })),
    ];
  }, [sourcesQuery.data]);
  const charges = useMemo<PurchaseChargeListRow[]>(
    () =>
      (chargesQuery.data ?? []).map((row) => ({
        id: Number(row.id),
        chargeNumber: row.chargeNumber,
        version: Number(row.version),
        status: row.status,
        chargeType: row.chargeType,
        settlement: row.settlement,
        amount: row.amount,
        expenseDate: row.expenseDate,
        payeeSupplierName: row.payeeSupplierName ?? null,
        allocations: (row.allocations ?? []).map((a) => ({
          id: Number(a.id),
          poNumber: a.poNumber ?? null,
          receiptNumber: a.receiptNumber ?? null,
          invoiceNumber: a.invoiceNumber ?? null,
          allocatedAmount: a.allocatedAmount,
        })),
      })),
    [chargesQuery.data],
  );
  const pendingControls = useMemo<GovernanceQueueRow[]>(
    () =>
      (pendingQuery.data ?? []).map((row) => ({
        id: Number(row.id),
        requestedBy: Number(row.requestedBy),
        requestedAt: row.requestedAt,
        title: row.kind === "POST" ? "ترحيل مصروف شراء" : "عكس مصروف شراء",
        reference: `CHARGE-${row.purchaseChargeId}`,
        reason: row.reason,
        evidence: row.evidenceReference,
      })),
    [pendingQuery.data],
  );
  const expenseAccounts = useMemo(
    () =>
      (sourcesQuery.data?.expenseAccounts ?? []).map((row) => ({
        id: Number(row.id),
        label: `${row.code} — ${row.name}`,
      })),
    [sourcesQuery.data],
  );
  const suppliers = useMemo(
    () =>
      (sourcesQuery.data?.suppliers ?? []).map((row) => ({
        id: Number(row.id),
        label: row.name,
      })),
    [sourcesQuery.data],
  );

  async function invalidateAll() {
    await Promise.all([
      utils.purchaseCharges.sources.invalidate(),
      utils.purchaseCharges.list.invalidate(),
      utils.purchaseCharges.pendingControls.invalidate(),
      utils.purchaseIntegrity.monthCloseBlockers.invalidate(),
    ]);
  }
  const create = trpc.purchaseCharges.create.useMutation({
    onSuccess: async () => {
      await utils.purchaseCharges.list.invalidate();
    },
    onError: (error) => notify.err(error),
  });
  const requestControl = trpc.purchaseCharges.requestControl.useMutation({
    onSuccess: async () => {
      notify.info(
        "تم إرسال إجراء المصروف للاعتماد",
        "لم يُرحّل قيد ولم يتحرك نقد بعد",
      );
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const decideControl = trpc.purchaseCharges.decideControl.useMutation({
    onSuccess: async (result) => {
      const message = governanceDecisionMessage(result.status);
      result.status === "APPROVED" ? notify.ok(message) : notify.info(message);
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const voidDraft = trpc.purchaseCharges.voidDraft.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء مسودة مصروف الشراء بنجاح");
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const withdrawControl = trpc.purchaseCharges.withdrawControl.useMutation({
    onSuccess: async () => {
      notify.ok("تم سحب طلب مصروف الشراء المعلّق بنجاح");
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });

  const createdByRequestIdRef = useRef<Map<string, number>>(new Map());
  async function createAndRequestPost(
    input: RouterInputs["purchaseCharges"]["create"],
    control: { requestKey: string; evidenceReference: string; reason: string },
  ) {
    let purchaseChargeId = createdByRequestIdRef.current.get(input.clientRequestId);
    if (purchaseChargeId == null) {
      const result = await create.mutateAsync(input);
      purchaseChargeId = Number(result.purchaseChargeId);
      createdByRequestIdRef.current.set(input.clientRequestId, purchaseChargeId);
    }
    const res = await requestControl.mutateAsync({
      purchaseChargeId,
      expectedChargeVersion: 1,
      kind: "POST",
      ...control,
    });
    createdByRequestIdRef.current.delete(input.clientRequestId);
    return res;
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="مصاريف الشراء"
        description="الشحن والكمرك والنقل كمصروف شركة موزّع على مستنداته، بلا تحميل على المخزون."
        icon={<ReceiptText aria-hidden className="size-6" />}
        actions={
          <ScopedBranchSelect
            user={me.data}
            branches={branches.data}
            value={pickedBranchId || (branchId != null ? String(branchId) : "")}
            onValueChange={setPickedBranchId}
            allowAllOption={branchId == null}
            allOptionValue=""
            allOptionLabel="اختر الفرع"
            className="w-52"
            ariaLabel="الفرع"
          />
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
          اختر فرعاً لعرض مصاريف الشراء.
        </div>
      ) : (
        <PurchaseChargesGovernanceWorkspace
          operationUser={me.data}
          branchId={branchId}
          sources={sources}
          charges={charges}
          expenseAccounts={expenseAccounts}
          suppliers={suppliers}
          pendingControls={pendingControls}
          currentUserId={me.data?.id}
          isOwner={me.data?.isOwner === true}
          loading={
            sourcesQuery.isLoading ||
            chargesQuery.isLoading ||
            pendingQuery.isLoading
          }
          error={sourcesQuery.error ?? chargesQuery.error ?? pendingQuery.error}
          onRetry={() =>
            void Promise.all([
              sourcesQuery.refetch(),
              chargesQuery.refetch(),
              pendingQuery.refetch(),
            ])
          }
          requestPending={create.isPending || requestControl.isPending}
          decisionPending={decideControl.isPending}
          voidPending={voidDraft.isPending}
          withdrawPending={withdrawControl.isPending}
          onCreateAndRequestPost={createAndRequestPost}
          onRequestControl={(input) => requestControl.mutateAsync(input)}
          onDecideControl={(input) => decideControl.mutateAsync(input)}
          onVoidDraft={(input) => voidDraft.mutateAsync(input)}
          onWithdrawControl={(input) => withdrawControl.mutateAsync(input)}
        />
      )}
    </div>
  );
}
