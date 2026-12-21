import { Banknote, Package, Phone, Truck, User, X } from "lucide-react";
import type { WorkflowScanPreview } from "@shared/deliveryWorkflow";
import { invoiceStatusBadgeVariant, invoiceStatusLabel } from "@shared/invoiceStatus";
import { workOrderStatusLabel } from "@shared/workOrderStatus";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { D, fmt } from "@/lib/money";
import { cn } from "@/lib/utils";

export interface WorkflowInquirySummaryCardProps {
  preview: WorkflowScanPreview;
  compact?: boolean;
  onClear?: () => void;
  printActions?: React.ReactNode;
  className?: string;
}

const FEE_COLLECTION_LABEL: Record<"COURIER" | "COUNTER" | "SHOP", string> = {
  COURIER: "يقبضها المندوب من الزبون",
  COUNTER: "مقبوضة بالمكتبة",
  SHOP: "على المكتبة",
};

const PARCEL_STATUS_LABEL: Record<string, string> = {
  PENDING: "قيد التجهيز",
  ASSIGNED: "مسندة لمندوب",
  PICKED_UP: "مستلمة من المندوب",
  IN_TRANSIT: "بالطريق",
  OUT_FOR_DELIVERY: "خارج للتوصيل",
  DELIVERED: "مسلمة للزبون",
  FAILED: "فشل التسليم",
  RETURNED: "مرتجعة",
  RETURN_PENDING: "بانتظار استلام المرتجع",
  CANCELLED: "ملغاة",
};

export function parcelStatusLabel(status: string | null | undefined): string {
  if (!status) return "لا توجد عهدة توصيل";
  return PARCEL_STATUS_LABEL[status] ?? status;
}

function commercialStatusLabel(preview: WorkflowScanPreview): string {
  if (preview.source.kind === "workOrder") {
    return workOrderStatusLabel(preview.status);
  }
  return invoiceStatusLabel(preview.status);
}

export function WorkflowInquirySummaryCard({
  preview,
  compact = false,
  onClear,
  printActions,
  className,
}: WorkflowInquirySummaryCardProps) {
  const money = preview.money;
  const heldFeeD = D(money?.heldDeliveryFee ?? 0);
  const courierCustodyD = D(money?.cashInCourierCustody ?? 0);
  const remainingD = D(money?.remainingAmount ?? 0);
  const paidD = D(money?.paidAmount ?? 0);
  const parcel = preview.summaries?.parcel;
  const recipient = preview.recipient;
  const docNumber =
    preview.source?.number ||
    preview.printSource?.number ||
    parcel?.shipmentNumber ||
    "—";
  const docTitle =
    preview.source?.kind === "invoice"
      ? `فاتورة #${docNumber}`
      : preview.source?.kind === "workOrder"
        ? `أمر شغل #${docNumber}`
        : preview.source?.kind === "onlineOrder"
          ? `طلب متجر #${docNumber}`
          : preview.source?.kind === "consignment"
            ? `إرسالية #${docNumber}`
            : `#${docNumber}`;

  return (
    <section
      dir="rtl"
      className={cn(
        "rounded-xl border bg-card shadow-xs",
        compact ? "p-2.5 text-xs" : "p-3.5 text-sm",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="font-black text-foreground" dir="ltr">
            {docTitle}
          </span>
          <Badge variant={invoiceStatusBadgeVariant(preview.status)}>
            {commercialStatusLabel(preview)}
          </Badge>
          {parcel?.parcelStatus && (
            <Badge variant="outline" className="gap-1">
              <Truck aria-hidden className="size-3" />
              {PARCEL_STATUS_LABEL[parcel.parcelStatus] ?? parcel.parcelStatus}
            </Badge>
          )}
          {heldFeeD.gt(0) && (
            <span className="inline-flex items-center gap-1 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2 py-0.5 text-xs font-bold text-[var(--sem-warn)]">
              أمانة توصيل بالمكتبة: <span dir="ltr">{fmt(heldFeeD.toFixed(2))}</span> د.ع
            </span>
          )}
          {courierCustodyD.gt(0) && (
            <span className="inline-flex items-center gap-1 rounded-md border border-[var(--sem-info)]/40 bg-[var(--sem-info-bg)] px-2 py-0.5 text-xs font-bold text-[var(--sem-info)]">
              نقد بعهدة المندوب: <span dir="ltr">{fmt(courierCustodyD.toFixed(2))}</span> د.ع
            </span>
          )}
        </div>
        {(printActions || onClear) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {printActions}
            {onClear && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={onClear}
                className="h-8 gap-1 text-xs"
              >
                <X aria-hidden className="size-3.5" />
                مسح الاستعلام
              </Button>
            )}
          </div>
        )}
      </div>

      <div
        className={cn(
          "mt-2 grid gap-2 border-t pt-2",
          compact ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4",
        )}
      >
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <User aria-hidden className="size-3 shrink-0" />
            <span>الزبون / المستلم</span>
          </div>
          <div className="truncate font-bold">
            {recipient?.name || "غير محدد"}
          </div>
          {recipient?.phone && (
            <div className="flex items-center gap-1 text-xs text-muted-foreground" dir="ltr">
              <Phone aria-hidden className="size-3 shrink-0" />
              <span>{recipient.phone}</span>
            </div>
          )}
        </div>

        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <Banknote aria-hidden className="size-3 shrink-0" />
            <span>المالية</span>
          </div>
          <div className="font-bold tabular-nums" dir="ltr">
            {fmt(money?.currentTotal ?? 0)} د.ع
          </div>
          <div className="text-xs text-muted-foreground tabular-nums">
            مدفوع: <span dir="ltr">{fmt(paidD.toFixed(2))}</span> · متبقي:{" "}
            <span className="font-bold text-foreground" dir="ltr">
              {fmt(remainingD.toFixed(2))}
            </span>
          </div>
        </div>

        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <Truck aria-hidden className="size-3 shrink-0" />
            <span>جهة التوصيل</span>
          </div>
          <div className="truncate font-bold">
            {parcel?.partyName || "غير مسند"}
            {parcel?.driverName ? ` · ${parcel.driverName}` : ""}
          </div>
          <div className="text-xs text-muted-foreground">
            {money?.feeCollection ? FEE_COLLECTION_LABEL[money.feeCollection] : "غير محدد"} (
            <span dir="ltr">{fmt(money?.deliveryFee ?? 0)}</span> د.ع)
          </div>
        </div>

        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <Package aria-hidden className="size-3 shrink-0" />
            <span>التتبع والعنوان</span>
          </div>
          <div className="truncate text-xs font-bold" dir="ltr">
            {parcel?.externalTrackingRef || parcel?.shipmentNumber || "بلا إرسالية"}
          </div>
          {recipient?.address && (
            <div className="truncate text-xs text-muted-foreground">
              {recipient.address}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
