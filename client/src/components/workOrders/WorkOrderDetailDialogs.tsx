import { Button } from "@/components/ui/button";
import { DispatchDialog } from "@/components/delivery/DispatchDialog";
import { Truck } from "lucide-react";
import { canSwitchInvoiceDelivery, InvoiceDeliverySwitchDialog } from "@/components/delivery/InvoiceDeliverySwitchDialog";
import { InvoiceDispatchDialog } from "@/components/delivery/InvoiceDispatchDialog";
import { ManagerApprovalDialog, type ManagerApprovalInput } from "@/components/reception/ManagerApprovalDialog";
import CancelWorkOrderDialog from "@/components/workOrders/CancelWorkOrderDialog";
import { EditWorkOrderDialog } from "@/components/workOrders/EditWorkOrderDialog";
import { ReclassifyDeliveryDialog } from "@/components/workOrders/ReclassifyDeliveryDialog";
import { WorkOrderDepositDialog, WorkOrderExtraChargeDialog } from "@/components/workOrders/WorkOrderFinancialActionsModal";
import { WorkOrderReopenStatusDialog } from "@/components/workOrders/WorkOrderReopenStatusDialog";
import { confirm } from "@/lib/confirm";
import { isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { isPartialDispatchRejection } from "@shared/partialDispatch";
import { newClientRequestId } from "@/lib/countQueue";
import { D, positiveDiff } from "@/lib/money";
import { notifyPrintFailure } from "@/lib/notify";
import { preopenDocumentWindow } from "@/lib/printing/brand";
import { printDeliveryFeeHeldReceipt, printDeliveryFeeRefundReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { printDeliverySlip, printReadyOrderLabel } from "@/lib/printing/deliveryDocs";
import { preopenShippingLabelWindow } from "@/lib/printing/shippingLabel";
import { trpc, type RouterInputs, type RouterOutputs } from "@/lib/trpc";
import { variantDisplayName } from "@shared/variantDisplay";
import type { MutableRefObject } from "react";

type WorkOrderDetailData = NonNullable<RouterOutputs["workOrders"]["get"]>;
type ControlPreflightData = RouterOutputs["workOrders"]["controlPreflight"];
type DispatchParties = Parameters<typeof DispatchDialog>[0]["parties"];
type ReclassifyPayload = Omit<RouterInputs["workOrders"]["setDeliveryMethod"], "workOrderId">;
type DispatchResult = RouterOutputs["delivery"]["dispatch"];
type CancelConfirmPayload = Parameters<Parameters<typeof CancelWorkOrderDialog>[0]["onConfirm"]>[0];

export function printWorkOrderReclassifyReceipt(params: {
  workOrderId: number;
  data: WorkOrderDetailData | null | undefined;
  result: { refundedFee?: string | null; collectedFee?: string | null; feeReceiptId?: number | null };
  vars: Omit<RouterInputs["workOrders"]["setDeliveryMethod"], "workOrderId">;
  cashierName?: string | null;
  win: Window | null;
}) {
  const { workOrderId, data, result, vars, cashierName, win } = params;
  if (D(result.refundedFee ?? 0).gt(0)) {
    void printDeliveryFeeRefundReceipt(
      {
        sourceRef: data?.orderNumber ?? `#${workOrderId}`,
        customerName: data?.customerName,
        customerPhone: data?.customerPhone,
        amount: String(result.refundedFee),
        paymentMethod: "CASH",
        cashierName: cashierName ?? null,
        reason: "تحويل أمر الشغل إلى استلام مباشر",
      },
      win ? { into: win } : undefined,
    ).catch((err) => {
      try { win?.close(); } catch { /* noop */ }
      notifyPrintFailure(err);
    });
  } else if (D(result.collectedFee ?? 0).gt(0)) {
    void printDeliveryFeeHeldReceipt(
      {
        receiptNumber: result.feeReceiptId != null ? `DLV-FEE-${result.feeReceiptId}` : null,
        documentNumber: data?.orderNumber ?? `#${workOrderId}`,
        documentKind: "WORK_ORDER",
        customerName: data?.customerName,
        recipientPhone: vars.deliveryPhone ?? data?.deliveryPhone ?? data?.customerPhone,
        deliveryAddress: vars.deliveryAddress ?? data?.deliveryAddress,
        deliveryGovernorate: vars.governorate ?? null,
        amount: String(result.collectedFee),
        paymentMethod: vars.deliveryFeeTender?.method ?? "CASH",
        paymentReference: vars.deliveryFeeTender?.reference ?? null,
        shiftId: vars.deliveryFeeTender?.shiftId ?? null,
        cashierName: cashierName ?? null,
      },
      win ? { into: win } : undefined,
    ).catch((err) => {
      try { win?.close(); } catch { /* noop */ }
      notifyPrintFailure(err);
    });
  } else {
    try { win?.close(); } catch { /* noop */ }
  }
}

export function DeliveredWorkOrderDeliveryActions({
  data,
  canSwitch,
  canDispatch,
  onOpenSwitch,
  onOpenDispatch,
}: {
  data: WorkOrderDetailData;
  canSwitch: boolean;
  canDispatch: boolean;
  onOpenSwitch: () => void;
  onOpenDispatch: () => void;
}) {
  const meQ = trpc.auth?.me?.useQuery ? trpc.auth.me.useQuery(undefined, { staleTime: 60_000 }) : null;
  const effectiveCanSwitch = meQ?.data
    ? canSwitchInvoiceDelivery(meQ.data, {
        status: data.invoiceStatus ?? "PAID",
        sourceType: "WORKORDER",
        shiftType: "RECEPTION",
        consignmentStatus: data.consignmentStatus,
      })
    : canSwitch;
  const hasActiveConsignment = Boolean(
    data.consignmentId && data.consignmentStatus !== "CANCELLED" && data.consignmentStatus !== "RETURNED",
  );
  if (
    data.status !== "DELIVERED" ||
    data.invoiceId == null ||
    hasActiveConsignment ||
    isDeadInvoiceStatus(data.invoiceStatus) ||
    (!effectiveCanSwitch && !canDispatch)
  ) {
    return null;
  }
  return (
    <>
      {effectiveCanSwitch && (
        <Button variant="outline" onClick={onOpenSwitch}>
          <Truck aria-hidden className="me-1 size-4" />
          تحويل / إسناد للتوصيل
        </Button>
      )}
      {canDispatch && data.invoiceHasDelivery && (
        <Button onClick={onOpenDispatch}>
          <Truck aria-hidden className="me-1 size-4" />
          إسناد لمندوب التوصيل
        </Button>
      )}
    </>
  );
}

export interface WorkOrderDetailDialogsProps {
  workOrderId: number;
  data: WorkOrderDetailData;
  controlPreflight: {
    data: ControlPreflightData | undefined;
    isLoading: boolean;
    isFetching: boolean;
    isError: boolean;
    refetch: () => Promise<unknown>;
  };
  reclassifyOpen: boolean;
  setReclassifyOpen: (open: boolean) => void;
  reclassifyPending: boolean;
  onConfirmReclassify: (payload: ReclassifyPayload) => void;
  editOpen: boolean;
  setEditOpen: (open: boolean) => void;
  depositModalOpen: boolean;
  setDepositModalOpen: (open: boolean) => void;
  extraChargeOpen: boolean;
  setExtraChargeOpen: (open: boolean) => void;
  reopenStatusOpen: boolean;
  setReopenStatusOpen: (open: boolean) => void;
  dispatchOpen: boolean;
  setDispatchOpen: (open: boolean) => void;
  invoiceSwitchOpen: boolean;
  setInvoiceSwitchOpen: (open: boolean) => void;
  invoiceDispatchOpen: boolean;
  setInvoiceDispatchOpen: (open: boolean) => void;
  cashierName?: string | null;
  dispatchParties: DispatchParties;
  dispatchPending: boolean;
  dispatchRequestIdRef: MutableRefObject<string | null>;
  onDispatchMutateAsync: (input: RouterInputs["delivery"]["dispatch"]) => Promise<DispatchResult>;
  cancelOpen: boolean;
  setCancelOpen: (open: boolean) => void;
  cancellationRequiresApproval: boolean;
  approvalRefundPreflight: Parameters<typeof CancelWorkOrderDialog>[0]["refundPreflight"];
  cancelPending: boolean;
  onConfirmCancel: (payload: CancelConfirmPayload) => void;
  showDeliveryMgrApproval: boolean;
  setShowDeliveryMgrApproval: (open: boolean) => void;
  remainingDueFixed: string;
  payAmount: string;
  fmt: (v: string | number | null | undefined) => string;
  onApproveDeliveryMgr: (approval: ManagerApprovalInput) => void;
  onRefresh: () => void;
}

export function WorkOrderDetailDialogs({
  workOrderId,
  data,
  controlPreflight,
  reclassifyOpen,
  setReclassifyOpen,
  reclassifyPending,
  onConfirmReclassify,
  editOpen,
  setEditOpen,
  depositModalOpen,
  setDepositModalOpen,
  extraChargeOpen,
  setExtraChargeOpen,
  reopenStatusOpen,
  setReopenStatusOpen,
  dispatchOpen,
  setDispatchOpen,
  invoiceSwitchOpen,
  setInvoiceSwitchOpen,
  invoiceDispatchOpen,
  setInvoiceDispatchOpen,
  cashierName,
  dispatchParties,
  dispatchPending,
  dispatchRequestIdRef,
  onDispatchMutateAsync,
  cancelOpen,
  setCancelOpen,
  cancellationRequiresApproval,
  approvalRefundPreflight,
  cancelPending,
  onConfirmCancel,
  showDeliveryMgrApproval,
  setShowDeliveryMgrApproval,
  remainingDueFixed,
  payAmount,
  fmt,
  onApproveDeliveryMgr,
  onRefresh,
}: WorkOrderDetailDialogsProps) {
  const deliveryFeeCollection = (data as { deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null }).deliveryFeeCollection ?? null;
  const paymentMode = (data as { paymentMode?: "PREPAID" | "COD" | "CREDIT" | null }).paymentMode ?? null;

  const liveInvoiceForSwitch = data.invoiceId != null ? {
    id: Number(data.invoiceId),
    invoiceNumber: data.invoiceNumber ?? `#${data.invoiceId}`,
    branchId: Number(data.branchId),
    status: data.invoiceStatus ?? "PAID",
    total: data.invoiceTotal ?? data.salePrice,
    paidAmount: data.invoicePaidAmount ?? "0",
    returnedTotal: data.invoiceReturnedTotal ?? "0",
    paymentMode: data.invoicePaymentMode ?? paymentMode,
    customerName: data.customerName ?? null,
    customerPhone: data.customerPhone ?? null,
    hasDelivery: Boolean(data.invoiceHasDelivery ?? data.hasDelivery),
    deliveryAddress: data.invoiceDeliveryAddress ?? data.deliveryAddress ?? null,
    deliveryPhone: data.invoiceDeliveryPhone ?? data.deliveryPhone ?? null,
    deliveryGovernorate: data.invoiceDeliveryGovernorate ?? null,
    plannedDeliveryFee: data.invoicePlannedDeliveryFee ?? data.deliveryCost ?? "0.00",
    deliveryFeeCollection: (data.invoiceDeliveryFeeCollection ?? deliveryFeeCollection ?? "COURIER") as "COURIER" | "COUNTER" | "SHOP",
  } : null;

  const liveInvoiceForDispatch = liveInvoiceForSwitch
    ? { ...liveInvoiceForSwitch, governorate: liveInvoiceForSwitch.deliveryGovernorate }
    : null;

  return (
    <>
      <ReclassifyDeliveryDialog
        order={reclassifyOpen ? {
          id: workOrderId,
          version: Number(data.version),
          orderNumber: data.orderNumber,
          title: data.title,
          hasDelivery: data.hasDelivery,
          deliveryAddress: data.deliveryAddress,
          deliveryPhone: data.deliveryPhone,
          deliveryCost: data.deliveryCost,
          deliveryFeeCollection,
          paymentMode,
          customerName: data.customerName,
          customerPhone: data.customerPhone,
          siblings: data.siblings ? { total: data.siblings.total, draftNumber: data.siblings.draftNumber } : null,
        } : null}
        pending={reclassifyPending}
        onClose={() => setReclassifyOpen(false)}
        onConfirm={onConfirmReclassify}
      />
      <EditWorkOrderDialog
        workOrderId={editOpen ? workOrderId : null}
        onClose={() => setEditOpen(false)}
        onSaved={() => { setEditOpen(false); onRefresh(); }}
        onSwitchToDelivery={() => { setEditOpen(false); setReclassifyOpen(true); }}
      />
      <WorkOrderDepositDialog
        open={depositModalOpen}
        onOpenChange={setDepositModalOpen}
        workOrderId={workOrderId}
        orderNumber={data.orderNumber}
        version={Number(data.version)}
        salePrice={data.salePrice}
        currentDeposit={data.deposit ?? "0"}
        openReceptionShifts={controlPreflight.data?.openReceptionShifts ?? []}
        onSuccess={onRefresh}
      />
      <WorkOrderExtraChargeDialog
        open={extraChargeOpen}
        onOpenChange={setExtraChargeOpen}
        workOrderId={workOrderId}
        orderNumber={data.orderNumber}
        hasCustomerOrInvoice={data.customerId != null || data.invoiceId != null}
        onSuccess={onRefresh}
      />
      {(data.status === "READY" || data.status === "IN_PROGRESS") && (
        <WorkOrderReopenStatusDialog
          open={reopenStatusOpen}
          onOpenChange={setReopenStatusOpen}
          workOrderId={workOrderId}
          orderNumber={data.orderNumber}
          version={Number(data.version)}
          currentStatus={data.status}
          materials={(data.materials ?? []).map((m) => ({
            id: Number(m.id),
            name: variantDisplayName({ productName: m.productName ?? "", variantName: m.variantName, color: m.color, size: m.size, variantKind: m.variantKind, sku: m.sku }) || `#${m.variantId}`,
            baseQuantity: Number(m.baseQuantity),
          }))}
          onSuccess={onRefresh}
        />
      )}
      <DispatchDialog
        order={dispatchOpen ? {
          id: workOrderId,
          branchId: data.branchId,
          orderNumber: data.orderNumber,
          title: data.title,
          customerName: data.customerName,
          customerPhone: data.customerPhone,
          salePrice: data.salePrice,
          deposit: data.deposit,
          paymentMode: data.paymentMode,
          deliveryAddress: data.deliveryAddress,
          deliveryPhone: data.deliveryPhone,
          deliveryCost: data.deliveryCost,
          deliveryFeeCollection,
          notes: (data as { notes?: string | null; customizationText?: string | null }).notes ?? (data as { customizationText?: string | null }).customizationText ?? null,
        } : null}
        parties={dispatchParties}
        pending={dispatchPending}
        externalPaymentChannel="PRINT_POS"
        onClose={() => setDispatchOpen(false)}
        onConfirm={async ({ partyId, fee, feeCollection, recipientName, recipientPhone, deliveryAddress, governorate, notes, assignedUserId, externalTrackingRef, collectCreditOnDelivery, absorbHeldFeeDifferenceByShop, deliveryFeeTender }) => {
          const party = dispatchParties.find((p) => Number(p.id) === partyId);
          const labelWin = preopenShippingLabelWindow();
          const slipWin = preopenDocumentWindow();
          const feeWin = feeCollection === "COUNTER" && deliveryFeeTender != null ? preopenDocumentWindow() : null;
          try {
            const baseInput = {
              workOrderId,
              partyId,
              deliveryFee: fee,
              ...(feeCollection ? { feeCollection } : {}),
              recipientName: recipientName || undefined,
              recipientPhone: recipientPhone || undefined,
              deliveryAddress: deliveryAddress || data.deliveryAddress || undefined,
              ...(governorate ? { governorate } : {}),
              notes: notes || undefined,
              clientRequestId: dispatchRequestIdRef.current ?? (dispatchRequestIdRef.current = newClientRequestId()),
              assignedUserId,
              externalTrackingRef,
              collectCreditOnDelivery,
              ...(absorbHeldFeeDifferenceByShop ? { absorbHeldFeeDifferenceByShop: true } : {}),
              ...(deliveryFeeTender ? { deliveryFeeTender } : {}),
            };
            let r: DispatchResult;
            try {
              r = await onDispatchMutateAsync(baseInput);
            } catch (dispatchErr) {
              const errObj = dispatchErr as { message?: string; data?: { code?: string } | null } | null;
              if (isPartialDispatchRejection(errObj)) {
                const ok = await confirm({
                  variant: "warning",
                  title: "تأكيد إرسال جزئي للطلب",
                  description: `${errObj?.message ?? ""} — هل تريد الإقرار بالإرسال الجزئي ومتابعة الإسناد الآن؟`,
                  confirmText: "أقرّ الإرسال الجزئي وأرسل",
                });
                if (!ok) {
                  labelWin?.close(); slipWin?.close(); feeWin?.close();
                  return;
                }
                dispatchRequestIdRef.current = newClientRequestId();
                r = await onDispatchMutateAsync({
                  ...baseInput,
                  clientRequestId: dispatchRequestIdRef.current,
                  partialDispatchConfirmed: true,
                });
              } else {
                throw dispatchErr;
              }
            }
            const printable = {
              orderNumber: data.orderNumber,
              title: data.title,
              quantity: Number(data.quantity),
              salePrice: data.salePrice,
              deposit: data.deposit ?? null,
              customerName: (recipientName || data.customerName) ?? null,
              customerPhone: (recipientPhone || data.customerPhone) ?? null,
              deliveryAddress: (deliveryAddress || data.deliveryAddress) ?? null,
              deliveryCost: fee || data.deliveryCost || null,
              deliveryFeeCollection: feeCollection ?? deliveryFeeCollection,
            };
            void printReadyOrderLabel(printable, {
              partyName: party?.name ?? null,
              trackingNumber: r.consignmentNumber,
              cod: r.codAmount,
              externalTrackingRef,
              into: labelWin,
            });
            printDeliverySlip(printable, party, { ...r, externalTrackingRef }, { into: slipWin });
            const collectedFeeNum = Number(r.collectedFee ?? 0);
            if (feeCollection === "COUNTER" && deliveryFeeTender != null && collectedFeeNum > 0) {
              void printDeliveryFeeHeldReceipt(
                {
                  receiptNumber: r.feeReceiptId != null ? `DLV-FEE-${r.feeReceiptId}` : r.consignmentNumber,
                  documentNumber: data.orderNumber,
                  documentKind: "WORK_ORDER",
                  customerName: recipientName || data.customerName,
                  recipientPhone: recipientPhone || data.deliveryPhone || data.customerPhone,
                  deliveryAddress: deliveryAddress || data.deliveryAddress,
                  deliveryGovernorate: governorate ?? null,
                  amount: String(r.collectedFee),
                  paymentMethod: deliveryFeeTender.method,
                  paymentReference: deliveryFeeTender.reference ?? null,
                  shiftId: deliveryFeeTender.shiftId ?? null,
                  cashierName: cashierName ?? null,
                },
                feeWin ? { into: feeWin } : undefined,
              ).catch((err) => {
                try { feeWin?.close(); } catch { /* noop */ }
                notifyPrintFailure(err);
              });
            } else if (feeWin) {
              try { feeWin.close(); } catch { /* noop */ }
            }
          } catch {
            labelWin?.close(); slipWin?.close(); feeWin?.close();
          }
        }}
      />
      {invoiceSwitchOpen && liveInvoiceForSwitch && (
        <InvoiceDeliverySwitchDialog
          invoice={liveInvoiceForSwitch}
          open={invoiceSwitchOpen}
          onOpenChange={setInvoiceSwitchOpen}
          onCompleted={onRefresh}
        />
      )}
      {invoiceDispatchOpen && liveInvoiceForDispatch && (
        <InvoiceDispatchDialog
          invoice={liveInvoiceForDispatch}
          open={invoiceDispatchOpen}
          onOpenChange={setInvoiceDispatchOpen}
          onCompleted={onRefresh}
        />
      )}
      <CancelWorkOrderDialog
        open={cancelOpen}
        onOpenChange={setCancelOpen}
        workOrderId={workOrderId}
        orderNumber={data.orderNumber}
        title={data.title}
        materials={
          data.status === "IN_PROGRESS" || data.status === "READY"
            ? (data.materials ?? []).map((m) => ({
                id: Number(m.id),
                name: variantDisplayName({
                  productName: m.productName ?? "",
                  variantName: m.variantName,
                  color: m.color,
                  size: m.size,
                  variantKind: m.variantKind,
                  sku: m.sku,
                }) || m.sku || `#${m.variantId}`,
                baseQuantity: Number(m.baseQuantity),
                unitCost: m.unitCost ?? null,
                lineCost: m.lineCost ?? null,
              }))
            : []
        }
        requiresApproval={cancellationRequiresApproval}
        refundPreflight={approvalRefundPreflight}
        refundPreflightPending={cancellationRequiresApproval && (controlPreflight.isLoading || controlPreflight.isFetching)}
        refundPreflightError={cancellationRequiresApproval && controlPreflight.isError}
        onRetryRefundPreflight={() => { void controlPreflight.refetch(); }}
        pending={cancelPending}
        onConfirm={onConfirmCancel}
      />
      {showDeliveryMgrApproval && (
        <ManagerApprovalDialog
          zIndexClass="z-[110]"
          title="اعتماد مدير — إضافة متبقي طلب لذمة العميل"
          description={`تسليم الطلب مع بقاء ${fmt(positiveDiff(remainingDueFixed, D(payAmount || "0").toFixed(2)).toFixed(2))} د.ع غير مستحصلة يتطلب موافقة المدير لتحويلها إلى ذمة العميل.`}
          onCancel={() => setShowDeliveryMgrApproval(false)}
          onApprove={onApproveDeliveryMgr}
        />
      )}
    </>
  );
}
