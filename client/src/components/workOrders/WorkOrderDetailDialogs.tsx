import { DispatchDialog } from "@/components/delivery/DispatchDialog";
import { ManagerApprovalDialog, type ManagerApprovalInput } from "@/components/reception/ManagerApprovalDialog";
import CancelWorkOrderDialog from "@/components/workOrders/CancelWorkOrderDialog";
import { EditWorkOrderDialog } from "@/components/workOrders/EditWorkOrderDialog";
import { ReclassifyDeliveryDialog } from "@/components/workOrders/ReclassifyDeliveryDialog";
import { WorkOrderDepositDialog, WorkOrderExtraChargeDialog } from "@/components/workOrders/WorkOrderFinancialActionsModal";
import { WorkOrderReopenStatusDialog } from "@/components/workOrders/WorkOrderReopenStatusDialog";
import { confirm } from "@/lib/confirm";
import { isPartialDispatchRejection } from "@shared/partialDispatch";
import { newClientRequestId } from "@/lib/countQueue";
import { D, positiveDiff } from "@/lib/money";
import { preopenDocumentWindow } from "@/lib/printing/brand";
import { printDeliverySlip, printReadyOrderLabel } from "@/lib/printing/deliveryDocs";
import { preopenShippingLabelWindow } from "@/lib/printing/shippingLabel";
import type { RouterInputs, RouterOutputs } from "@/lib/trpc";
import { variantDisplayName } from "@shared/variantDisplay";
import type { MutableRefObject } from "react";

type WorkOrderDetailData = NonNullable<RouterOutputs["workOrders"]["get"]>;
type ControlPreflightData = RouterOutputs["workOrders"]["controlPreflight"];
type DispatchParties = Parameters<typeof DispatchDialog>[0]["parties"];
type ReclassifyPayload = Omit<RouterInputs["workOrders"]["setDeliveryMethod"], "workOrderId">;
type DispatchResult = RouterOutputs["delivery"]["dispatch"];
type CancelConfirmPayload = Parameters<Parameters<typeof CancelWorkOrderDialog>[0]["onConfirm"]>[0];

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
          customerPhone: data.customerPhone,
        } : null}
        pending={reclassifyPending}
        onClose={() => setReclassifyOpen(false)}
        onConfirm={onConfirmReclassify}
      />
      <EditWorkOrderDialog
        workOrderId={editOpen ? workOrderId : null}
        onClose={() => setEditOpen(false)}
        onSaved={() => { setEditOpen(false); onRefresh(); }}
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
        onClose={() => setDispatchOpen(false)}
        onConfirm={async ({ partyId, fee, recipientName, recipientPhone, deliveryAddress, governorate, notes, assignedUserId, externalTrackingRef, collectCreditOnDelivery, absorbHeldFeeDifferenceByShop }) => {
          const party = dispatchParties.find((p) => Number(p.id) === partyId);
          const labelWin = preopenShippingLabelWindow(), slipWin = preopenDocumentWindow();
          try {
            const baseInput = {
              workOrderId,
              partyId,
              deliveryFee: fee,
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
                  labelWin?.close(); slipWin?.close();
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
              deliveryCost: data.deliveryCost ?? null,
              deliveryFeeCollection,
            };
            void printReadyOrderLabel(printable, {
              partyName: party?.name ?? null,
              trackingNumber: r.consignmentNumber,
              cod: r.codAmount,
              externalTrackingRef,
              into: labelWin,
            });
            printDeliverySlip(printable, party, { ...r, externalTrackingRef }, { into: slipWin });
          } catch {
            labelWin?.close(); slipWin?.close();
          }
        }}
      />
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
