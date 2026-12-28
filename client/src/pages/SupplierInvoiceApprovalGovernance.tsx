import { useEffect, useMemo, useState } from "react";
import { ExternalLink, FileWarning, Info } from "lucide-react";
import { Link } from "wouter";
import { Card, CardContent } from "@/components/ui/card";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState } from "@/components/PageState";
import { DecideInInboxNotice } from "@/components/purchases/DecideInInboxNotice";
import type { GovernanceQueueRow } from "@/components/purchases/GovernanceApprovalQueue";
import {
  SupplierInvoiceApprovalGovernanceWorkspace,
  type SupplierInvoiceListRow,
} from "@/components/purchases/SupplierInvoiceApprovalGovernanceWorkspace";
import { governanceDecisionMessage } from "@/components/purchases/purchaseGovernanceUiPolicy";
import { AppSelect } from "@/components/ui/AppSelect";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export default function SupplierInvoiceApprovalGovernance() {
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

  const invoicesQuery = trpc.supplierInvoiceApproval.list.useQuery(
    { branchId: queryBranchId, limit: 200 },
    { enabled },
  );
  const pendingQuery = trpc.supplierInvoiceApproval.pendingApprovals.useQuery(
    { branchId: queryBranchId },
    { enabled },
  );

  const invoices = useMemo<SupplierInvoiceListRow[]>(
    () =>
      (invoicesQuery.data ?? []).map((row) => ({
        id: Number(row.id),
        invoiceNumber: row.invoiceNumber,
        externalInvoiceNumber: row.externalInvoiceNumber,
        version: Number(row.version),
        status: row.status,
        draftState: row.draftState,
        supplierId: Number(row.supplierId),
        supplierName: row.supplierName ?? "مورد غير معروف",
        supplierPhone: row.supplierPhone ?? null,
        purchaseOrderId: row.purchaseOrderId ? Number(row.purchaseOrderId) : null,
        purchaseOrderNumber: row.purchaseOrderNumber ?? null,
        settlementType: row.settlementType ?? null,
        createdByName: row.createdByName ?? null,
        postedByName: row.postedByName ?? null,
        postedAt: row.postedAt ?? null,
        totalAmount: row.totalAmount,
        subtotal: row.subtotal ?? null,
        discountAmount: row.discountAmount ?? null,
        taxAmount: row.taxAmount ?? null,
        currency: row.currency ?? "IQD",
        agreedRate: row.agreedRate ?? null,
        dueDate: row.dueDate ?? null,
        invoiceDate: row.invoiceDate,
      })),
    [invoicesQuery.data],
  );
  const pendingApprovals = useMemo<GovernanceQueueRow[]>(
    () =>
      (pendingQuery.data ?? []).map((row) => ({
        id: Number(row.id),
        requestedBy: Number(row.requestedBy),
        requestedAt: row.requestedAt,
        title: row.kind === "REVERSE_INVOICE" ? "عكس فاتورة مورد" : "ترحيل فاتورة مورد",
        reference: `INVOICE-${row.supplierInvoiceId}`,
        reason: row.reason,
        evidence: row.evidenceReference,
      })),
    [pendingQuery.data],
  );

  async function invalidateAll() {
    await Promise.all([
      utils.supplierInvoiceApproval.list.invalidate(),
      utils.supplierInvoiceApproval.pendingApprovals.invalidate(),
      utils.supplierInvoiceApproval.get.invalidate(),
    ]);
  }
  const requestApproval = trpc.supplierInvoiceApproval.requestApproval.useMutation({
    onSuccess: async (res) => {
      if (res.status === "APPROVED") {
        notify.ok("تم تنفيذ واعتماد طلب فاتورة المورد");
      } else {
        notify.info("تم ارسال طلب فاتورة المورد للاعتماد", "بانتظار مراجعة واعتماد مستقل");
      }
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const updateDraft = trpc.supplierInvoiceApproval.updateDraft.useMutation({
    onSuccess: async () => {
      notify.ok("تم حفظ تعديل مسودة فاتورة المورد وتوثيق المراجعة");
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const voidDraft = trpc.supplierInvoiceApproval.voidDraft.useMutation({
    onSuccess: async () => {
      notify.ok("تم الغاء مسودة فاتورة المورد نظاميا");
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const runMatch = trpc.supplierInvoiceApproval.runThreeWayMatch.useMutation({
    onSuccess: async (res) => {
      if (res.outcome === "HOLD") {
        const codes = Array.isArray(res.holdCodes)
          ? res.holdCodes.map(String)
          : [];
        notify.info("وضعت الفاتورة قيد الحجز للمراجعة", codes.join(", "));
      } else {
        notify.ok("اكتملت المطابقة الثلاثية بنجاح — يمكنك طلب ترحيل الفاتورة");
      }
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const decideApproval = trpc.supplierInvoiceApproval.decideApproval.useMutation({
    onSuccess: async (result) => {
      const message = governanceDecisionMessage(result.status);
      result.status === "APPROVED" ? notify.ok(message) : notify.info(message);
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const withdrawApproval = trpc.supplierInvoiceApproval.withdrawApproval.useMutation({
    onSuccess: async () => {
      notify.ok("تم سحب طلب اعتماد فاتورة المورد المعلّق");
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });

  return (
    <div className="space-y-4">
      <PageHeader
        title="اعتماد فواتير الموردين"
        description="ادارة دورة فواتير الموردين: عكس الفواتير المرحلة، وتعديل المسودات البديلة ومطابقتها الثلاثية وترحيلها او الغاؤها."
        icon={<FileWarning aria-hidden className="size-6" />}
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
      <Card className="bg-muted/20 border-dashed">
        <CardContent className="p-3.5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs">
          <div className="space-y-1">
            <div className="font-semibold text-foreground flex items-center gap-1.5">
              <Info aria-hidden className="size-4 text-primary" />
              <span>دورة فواتير الموردين المحكومة</span>
            </div>
            <p className="text-muted-foreground leading-relaxed">
              تختص هذه الشاشة بفواتير الموردين ومسوداتها البديلة بعد العكس. لمتابعة اوامر الشراء قيد التوريد، انتقل الى شاشة اوامر الشراء.
            </p>
          </div>
          <Link
            href="/purchases?tab=orders"
            className="shrink-0 text-xs font-semibold text-primary hover:underline inline-flex items-center gap-1 bg-background border px-3 py-1.5 rounded-md"
          >
            <span>اوامر الشراء</span>
            <ExternalLink aria-hidden className="size-3.5" />
          </Link>
        </CardContent>
      </Card>
      {me.isLoading ? (
        <LoadingState />
      ) : branchId == null ? (
        <div
          role="status"
          className="rounded-md border p-8 text-center text-sm text-muted-foreground"
        >
          اختر فرعا لعرض فواتير الموردين.
        </div>
      ) : (
        <SupplierInvoiceApprovalGovernanceWorkspace
          operationUser={me.data}
          invoices={invoices}
          pendingApprovals={pendingApprovals}
          currentUserId={me.data?.id}
          isOwner={me.data?.isOwner === true}
          documentsLoading={invoicesQuery.isLoading}
          documentsError={invoicesQuery.error}
          onRetryDocuments={() => void invoicesQuery.refetch()}
          pendingLoading={pendingQuery.isLoading}
          pendingError={pendingQuery.error}
          onRetryPending={() => void pendingQuery.refetch()}
          requestPending={requestApproval.isPending}
          decisionPending={decideApproval.isPending}
          withdrawPending={withdrawApproval.isPending}
          draftActionPending={updateDraft.isPending || voidDraft.isPending || runMatch.isPending}
          onRequestReversal={(input) =>
            requestApproval.mutateAsync({ ...input, kind: "REVERSE_INVOICE" })
          }
          onRequestPost={(input) =>
            requestApproval.mutateAsync({ ...input, kind: "POST_INVOICE" })
          }
          onUpdateDraft={(input) => updateDraft.mutateAsync(input)}
          onVoidDraft={(input) => voidDraft.mutateAsync(input)}
          onRunThreeWayMatch={(input) => runMatch.mutateAsync(input)}
          onDecideApproval={(input) => decideApproval.mutateAsync(input)}
          onWithdrawApproval={(input) => withdrawApproval.mutateAsync(input)}
        />
      )}
    </div>
  );
}
