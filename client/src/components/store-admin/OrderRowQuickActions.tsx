import React from "react";
import { Check, FileText, Loader2, Pencil, Printer, ReceiptText, Truck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RowActions } from "@/components/list/RowActions";
import { buildOnlineOrderFollowupMessage } from "@/lib/whatsapp";
import { printStoreOrderAlertAuto } from "@/lib/printing/storeOrderAlertSlip";
import { ORDER_NEXT_STEP, type OnlineOrderStatus } from "@shared/onlineOrderStatus";
import type { RouterOutputs } from "@/lib/trpc";

type OrderRow = RouterOutputs["storeAdmin"]["orders"]["list"][number];

export function OrderRowQuickActions({
  order,
  status,
  canDispatch,
  canFulfill,
  isBusy,
  printingId,
  dispatchPending,
  preparation,
  onPrintDual,
  onPrintLabel,
  onPrintThermal,
  onPrintPreparationA4,
  onPrintInvoiceA4,
  onDispatch,
  onCounterPickup,
  onEdit,
  onAdvance,
  onCancel,
}: {
  order: OrderRow;
  status: OnlineOrderStatus;
  canDispatch: boolean;
  canFulfill: boolean;
  isBusy: boolean;
  printingId: number | null;
  dispatchPending: boolean;
  preparation: { disabled: boolean; disabledReason: string };
  onPrintDual: (id: number) => void;
  onPrintLabel: (id: number) => void;
  onPrintThermal: (id: number) => void;
  onPrintPreparationA4: (id: number) => void;
  onPrintInvoiceA4: (id: number) => void;
  onDispatch: () => void;
  onCounterPickup?: () => void;
  onEdit: (id: number) => void;
  onAdvance: (order: OrderRow, to: OnlineOrderStatus, label: string) => void;
  onCancel: (target: {
    id: number;
    orderNumber: string;
    customerName?: string | null;
    customerPhone?: string | null;
  }) => void;
}) {
  const courierShipped = status === "SHIPPED" && order.deliveryPartyId != null;
  const next = courierShipped ? undefined : ORDER_NEXT_STEP[status];
  const canPrintInvoice = status !== "PENDING" && status !== "CANCELLED";
  const showDispatchInline = canDispatch && (status === "CONFIRMED" || status === "PROCESSING");
  const showAdvanceInline = canFulfill && status === "PENDING" && Boolean(next);
  const showPrintLabelInline = status !== "CANCELLED";

  return (
    <div className="flex items-center justify-end gap-1.5">
      {showAdvanceInline && next && (
        <Button
          type="button"
          size="sm"
          className="h-7 px-2.5 text-xs font-bold gap-1"
          disabled={isBusy}
          onClick={() => onAdvance(order, next.to, next.label)}
        >
          <Check className="size-3.5" aria-hidden />
          {next.label}
        </Button>
      )}
      {showDispatchInline && (
        <Button
          type="button"
          size="sm"
          className="h-7 px-2.5 text-xs font-bold gap-1"
          disabled={isBusy || dispatchPending}
          onClick={onDispatch}
        >
          <Truck className="size-3.5" aria-hidden />
          إرسال لمندوب
        </Button>
      )}
      {showPrintLabelInline && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2 text-xs font-semibold gap-1"
          disabled={isBusy}
          onClick={() => onPrintLabel(order.id)}
          title="طباعة ملصق الشحن"
        >
          {printingId === order.id ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
          ) : (
            <Printer className="size-3.5" aria-hidden />
          )}
          <span className="hidden xl:inline">ملصق</span>
        </Button>
      )}
      <RowActions
        mode="menu"
        contact={{
          phone: order.customerPhone,
          label: `واتساب ${order.customerName ?? "العميل"}`,
          message: buildOnlineOrderFollowupMessage({
            orderNumber: order.orderNumber,
            customerName: order.customerName,
            total: order.total,
            status: order.status,
          }),
          gate: { module: "store", level: "READ" },
        }}
        actions={[
          {
            key: "print-alert-slip",
            kind: "print",
            label: "طباعة قصاصة الطلب (10 سم)",
            icon: Printer,
            gate: { module: "store", level: "READ" },
            disabled: isBusy || status === "CANCELLED",
            disabledReason: status === "CANCELLED" ? "لا يمكن الطباعة لطلب ملغى" : "هناك عملية جارية على الطلب",
            onSelect: () => {
              void printStoreOrderAlertAuto(
                { orderNumber: order.orderNumber, createdAt: order.createdAt, itemsCount: order.itemCount, totalAmount: order.total },
                { allowBrowserFallback: true },
              );
            },
          },
          {
            key: "print-dual",
            kind: "print",
            label: printingId === order.id ? "جارٍ الطباعة المزدوجة…" : "طباعة مزدوجة (إيصال + ملصق)",
            icon: printingId === order.id ? Loader2 : Printer,
            gate: { module: "store", level: "READ" },
            disabled: isBusy || status === "CANCELLED",
            disabledReason: status === "CANCELLED" ? "لا يمكن الطباعة لطلب ملغى" : "هناك عملية جارية على الطلب",
            onSelect: () => onPrintDual(order.id),
          },
          {
            key: "print-label",
            kind: "print",
            label: printingId === order.id ? "جارٍ طباعة الملصق…" : "طباعة الملصق",
            icon: printingId === order.id ? Loader2 : Printer,
            gate: { module: "store", level: "READ" },
            disabled: isBusy,
            disabledReason: "هناك عملية جارية على الطلب",
            onSelect: () => onPrintLabel(order.id),
          },
          {
            key: "print-thermal",
            kind: "print",
            label: "طباعة فاتورة حرارية",
            icon: ReceiptText,
            gate: { module: "store", level: "READ" },
            disabled: isBusy,
            disabledReason: "هناك عملية جارية على الطلب",
            onSelect: () => onPrintThermal(order.id),
          },
          {
            key: "print-preparation-a4",
            kind: "print",
            label: "طباعة ورقة تجهيز A4",
            icon: FileText,
            gate: { module: "store", level: "READ" },
            disabled: preparation.disabled,
            disabledReason: preparation.disabledReason,
            onSelect: () => onPrintPreparationA4(order.id),
          },
          {
            key: "print-unified-invoice-a4",
            kind: "print",
            label: "طباعة الفاتورة الموحدة A4",
            icon: FileText,
            gate: { module: "store", level: "READ" },
            disabled: isBusy || !canPrintInvoice,
            disabledReason: isBusy
              ? "هناك عملية جارية على الطلب"
              : status === "CANCELLED"
                ? "لا يمكن طباعة فاتورة لطلب ملغى"
                : "ثبّت الطلب أولاً قبل طباعة الفاتورة الموحدة",
            onSelect: () => onPrintInvoiceA4(order.id),
          },
          {
            key: "dispatch",
            kind: "approve",
            label: "إرسال لمندوب",
            icon: Truck,
            hidden: !canDispatch || (status !== "CONFIRMED" && status !== "PROCESSING"),
            gate: { roles: ["cashier", "manager"], module: "store", level: "FULL" },
            disabled: isBusy || dispatchPending,
            disabledReason: "هناك عملية جارية على الطلب",
            onSelect: onDispatch,
          },
          {
            key: "counter-pickup",
            kind: "approve",
            label: "تسليم مباشر من المكتبة (نقدي)",
            icon: Check,
            hidden: !canDispatch || !onCounterPickup || (status !== "CONFIRMED" && status !== "PROCESSING") || order.invoiceId != null,
            gate: { roles: ["cashier", "manager"], module: "store", level: "FULL" },
            disabled: isBusy || dispatchPending,
            disabledReason: "هناك عملية جارية على الطلب",
            onSelect: () => onCounterPickup?.(),
          },
          {
            key: "edit",
            kind: "edit",
            label: "تعديل الطلب",
            icon: Pencil,
            hidden: (status !== "PENDING" && status !== "CONFIRMED" && status !== "PROCESSING") || order.invoiceId != null,
            gate: { module: "store", level: "FULL" },
            disabled: isBusy,
            disabledReason: "هناك عملية جارية على الطلب",
            onSelect: () => onEdit(order.id),
          },
          {
            key: "advance",
            kind: "approve",
            label: next?.label ?? "تحديث الحالة",
            icon: Check,
            hidden: !next,
            gate: { module: "store", level: "FULL" },
            disabled: isBusy,
            disabledReason: "هناك عملية جارية على الطلب",
            onSelect: () => next && onAdvance(order, next.to, next.label),
          },
          {
            key: "cancel",
            kind: "delete",
            label: "إلغاء الطلب",
            icon: X,
            variant: "destructive",
            hidden: (status !== "PENDING" && status !== "CONFIRMED" && status !== "PROCESSING") || order.invoiceId != null,
            gate: { module: "store", level: "FULL" },
            disabled: isBusy,
            disabledReason: "هناك عملية جارية على الطلب",
            onSelect: () =>
              onCancel({
                id: order.id,
                orderNumber: order.orderNumber,
                customerName: order.customerName,
                customerPhone: order.customerPhone,
              }),
          },
        ]}
      />
    </div>
  );
}
