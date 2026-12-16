import { Button } from "@/components/ui/button";
import { confirm } from "@/lib/confirm";
import { fmt } from "@/lib/money";
import { cn } from "@/lib/utils";
import { ManagerApprovalDialog, type ManagerApprovalInput } from "@/components/reception/ManagerApprovalDialog";
import { SalesReturnDrawer } from "@/components/invoice/SalesReturnDrawer";
import { QuickCancelInvoiceDialog } from "@/components/invoice/QuickCancelInvoiceDialog";
import { WorkOrderQuickCancelDialog } from "@/components/workOrders/WorkOrderQuickCancelDialog";
import ReverseDeliveryRequestDialog from "@/components/workOrders/ReverseDeliveryRequestDialog";
import {
  ReclassifyDeliveryDialog,
  type ReclassifyOrder,
  type ReclassifyPayload,
} from "@/components/workOrders/ReclassifyDeliveryDialog";

export interface ReceptionHandoverActionDialogsProps {
  orderNumber: string;
  reclassifyOrder: ReclassifyOrder | null;
  reclassifyPending: boolean;
  onCloseReclassify: () => void;
  onConfirmReclassify: (payload: ReclassifyPayload) => Promise<void>;
  returnInvoiceId: number | null;
  onCloseReturn: () => void;
  cancelInvoiceId: number | null;
  onCloseCancelInvoice: () => void;
  onSwitchCancelToReturn: (id: number) => void;
  cancelWorkOrderId: number | null;
  onCloseCancelWorkOrder: () => void;
  reverseWorkOrder: { id: number; orderNumber: string; title: string | null } | null;
  onCloseReverseWorkOrder: () => void;
  onAfterActionReset: () => void;
  showDebtApproval: boolean;
  remainingDueFixed: string | null;
  onCancelDebtApproval: () => void;
  onApproveDebt: (approval: ManagerApprovalInput) => void;
}

export function ReceptionHandoverActionDialogs({
  orderNumber,
  reclassifyOrder,
  reclassifyPending,
  onCloseReclassify,
  onConfirmReclassify,
  returnInvoiceId,
  onCloseReturn,
  cancelInvoiceId,
  onCloseCancelInvoice,
  onSwitchCancelToReturn,
  cancelWorkOrderId,
  onCloseCancelWorkOrder,
  reverseWorkOrder,
  onCloseReverseWorkOrder,
  onAfterActionReset,
  showDebtApproval,
  remainingDueFixed,
  onCancelDebtApproval,
  onApproveDebt,
}: ReceptionHandoverActionDialogsProps) {
  return (
    <>
      <SalesReturnDrawer
        invoiceId={returnInvoiceId}
        initialMode="FULL"
        onClose={onCloseReturn}
        onSuccess={() => {
          onCloseReturn();
          onAfterActionReset();
        }}
      />
      <QuickCancelInvoiceDialog
        invoiceId={cancelInvoiceId}
        open={cancelInvoiceId != null}
        onOpenChange={(v) => {
          if (!v) onCloseCancelInvoice();
        }}
        onSwitchToReturn={(id) => {
          onCloseCancelInvoice();
          onSwitchCancelToReturn(id);
        }}
        onSuccess={() => {
          onCloseCancelInvoice();
          onAfterActionReset();
        }}
      />
      {cancelWorkOrderId != null && (
        <WorkOrderQuickCancelDialog
          workOrderId={cancelWorkOrderId}
          onOpenChange={(v) => {
            if (!v) onCloseCancelWorkOrder();
          }}
          onSuccess={() => {
            onCloseCancelWorkOrder();
            onAfterActionReset();
          }}
        />
      )}
      {reverseWorkOrder && (
        <ReverseDeliveryRequestDialog
          workOrderId={reverseWorkOrder.id}
          orderNumber={reverseWorkOrder.orderNumber}
          title={reverseWorkOrder.title}
          defaultOpen
          hideTrigger
          onOpenChange={(v) => {
            if (!v) onCloseReverseWorkOrder();
          }}
          onRequested={() => {
            onCloseReverseWorkOrder();
            onAfterActionReset();
          }}
        />
      )}
      <ReclassifyDeliveryDialog
        order={reclassifyOrder}
        pending={reclassifyPending}
        onClose={onCloseReclassify}
        onConfirm={onConfirmReclassify}
      />
      {showDebtApproval && remainingDueFixed && (
        <ManagerApprovalDialog
          zIndexClass="z-[110]"
          title="اعتماد مدير — إضافة متبقي طلب لذمة العميل"
          description={`تسليم الطلب #${orderNumber} مع بقاء ${fmt(remainingDueFixed)} د.ع غير مستحصلة يتطلب موافقة المدير لتحويلها إلى ذمة العميل.`}
          onCancel={onCancelDebtApproval}
          onApprove={onApproveDebt}
        />
      )}
    </>
  );
}

export interface ReceptionCreditHandoverButtonProps {
  kind?: "workOrder" | "invoice" | "onlineOrder";
  orderNumber: string;
  remainingDueFixed: string;
  creditDirectAllowed?: boolean;
  isElevated: boolean;
  disabled: boolean;
  onRequestManagerApproval: () => void;
  onExecuteCreditHandover: () => Promise<void>;
}

export function ReceptionCreditHandoverButton({
  kind,
  orderNumber,
  remainingDueFixed,
  creditDirectAllowed,
  isElevated,
  disabled,
  onRequestManagerApproval,
  onExecuteCreditHandover,
}: ReceptionCreditHandoverButtonProps) {
  const directCredit = Boolean(creditDirectAllowed);
  return (
    <Button
      type="button"
      variant="outline"
      className={cn(
        "w-full text-xs font-bold",
        directCredit
          ? "border-[var(--sem-pos)] text-[var(--sem-pos)] hover:bg-[var(--sem-pos)]/10"
          : "border-[var(--sem-warn)] text-[var(--sem-warn)] hover:bg-[var(--sem-warn-bg)]",
      )}
      onClick={async () => {
        if (!directCredit && !isElevated) {
          onRequestManagerApproval();
          return;
        }
        const ok = await confirm({
          variant: "warning",
          title:
            kind === "invoice"
              ? "تحويل الفاتورة إلى آجل على ذمة العميل"
              : "تسليم الطلب وتحويل المتبقي لذمة العميل",
          description:
            kind === "invoice"
              ? `سيُرحَّل المتبقي (${fmt(remainingDueFixed)} د.ع) للفاتورة #${orderNumber} إلى ذمة العميل الآجل. هل تريد المتابعة؟`
              : `سيُسلَّم الطلب #${orderNumber} ويُسجَّل المتبقي (${fmt(remainingDueFixed)} د.ع) في ذمة العميل${directCredit ? " ضمن سقفه الائتماني المعتمد" : " بصلاحيتك الإدارية"}. هل تريد المتابعة؟`,
          confirmText: "تأكيد التسليم الآجل",
        });
        if (!ok) return;
        await onExecuteCreditHandover();
      }}
      disabled={disabled}
    >
      {directCredit
        ? `تسليم وترحيل المتبقي (${fmt(remainingDueFixed)} د.ع) لذمة العميل (آجل)`
        : isElevated
          ? `إضافة المتبقي (${fmt(remainingDueFixed)} د.ع) لذمة العميل (بصلاحيتي الإدارية)`
          : `إضافة المتبقي (${fmt(remainingDueFixed)} د.ع) لذمة العميل (اعتماد مسؤول)`}
    </Button>
  );
}
