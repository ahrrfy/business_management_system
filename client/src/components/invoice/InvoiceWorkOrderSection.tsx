import { Link } from "wouter";
import { ClipboardList, FileText, Layers, Ruler } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { D, fmt, round2 } from "@/lib/money";
import { receptionChannelLabel } from "@shared/receptionChannel";
import { workOrderStatusLabel } from "@shared/workOrderStatus";
import { WORK_ORDER_SECTION_PRIORITY_LABELS } from "@shared/terms";
import {
  buildWorkOrderInvoiceItemName,
  type CostVisibilityClientUser,
  type WorkOrderInvoiceSpecSnapshot,
} from "@shared/workOrderInvoiceContract";
import { canUserReadModule } from "./InvoiceCrossLinksBar";
import type { InvoiceDetailData, InvoiceItemRow } from "./InvoiceDetailComponents";

const PRIORITY_LABELS: Record<string, string> = WORK_ORDER_SECTION_PRIORITY_LABELS;

/**
 * يضمن عدم ظهور «البنود (0)» للفواتير التاريخية التي صدرت قبل التعبئة الرجعية لجدول `invoiceItems`،
 * باستخلاص سطر العمل التجاري من بيانات أمر الشغل المرتبط أو الملاحظة المسجّلة دون المساس بالبيانات الأصلية.
 */
export function resolveInvoiceDisplayItems(inv: InvoiceDetailData): InvoiceItemRow[] {
  if (inv.items && inv.items.length > 0) return inv.items;
  const wo = inv.workOrder;
  const woNumber = wo?.orderNumber || inv.workOrderNumber || null;
  if (!wo && !woNumber && !inv.notes?.trim()) return [];
  const qty = Math.max(1, Number(wo?.quantity ?? 1));
  const unitPrice = round2(D(inv.subtotal).div(qty)).toFixed(2);
  const label = buildWorkOrderInvoiceItemName({
    orderNumber: woNumber,
    title: wo?.title ?? null,
    fallbackLabel: inv.notes ?? null,
  });
  return [
    {
      id: -1,
      variantId: null,
      productUnitId: null,
      workOrderId: wo?.id ?? inv.workOrderId ?? null,
      quantity: String(qty),
      baseQuantity: qty,
      returnedBaseQuantity: inv.status === "RETURNED" || inv.status === "CANCELLED" ? qty : 0,
      unitPrice,
      discountAmount: "0.00",
      total: String(inv.subtotal),
      promotionId: null,
      promotionDiscount: "0.00",
      promotionName: null,
      isGift: false,
      itemNameSnapshot: label,
      specSnapshotJson: wo
        ? {
            version: 1,
            workOrderId: wo.id,
            orderNumber: wo.orderNumber,
            title: wo.title,
            customizationText: wo.customizationText ?? undefined,
          }
        : null,
      serviceMaterialsSnapshotted: false,
      productId: null,
      productName: label,
      sku: woNumber ? `WO-${woNumber}` : null,
      barcode: null,
      variantName: null,
      color: null,
      size: null,
      colorHex: null,
      variantKind: null,
      unitName: "طلب",
    } as InvoiceItemRow,
  ];
}

export interface InvoiceWorkOrderSectionProps {
  inv: InvoiceDetailData;
  user: CostVisibilityClientUser | null | undefined;
  compact?: boolean;
}

export function InvoiceWorkOrderSection({
  inv,
  user,
  compact = false,
}: InvoiceWorkOrderSectionProps) {
  const wo = inv.workOrder;
  const firstSpec = (inv.items ?? [])
    .map((it) => it.specSnapshotJson as WorkOrderInvoiceSpecSnapshot | null | undefined)
    .find((s): s is WorkOrderInvoiceSpecSnapshot => s != null);

  const cleanNotes = inv.notes?.trim() || null;
  const expectedWoLabel = wo
    ? buildWorkOrderInvoiceItemName({ orderNumber: wo.orderNumber, title: wo.title })
    : null;
  const nonRedundantNotes =
    cleanNotes && expectedWoLabel && cleanNotes === expectedWoLabel ? null : cleanNotes;

  if (!wo && !firstSpec && !nonRedundantNotes) return null;

  const canReadWorkOrders = canUserReadModule(user, "workorders");
  const rawCustomization =
    wo?.customizationText?.trim() || firstSpec?.customizationText?.trim() || null;
  const firstCapture = (m: RegExpMatchArray | null | undefined) =>
    (m?.[1] ?? m?.[2])?.trim() || null;
  const dimChip =
    firstSpec?.dimensionsLabel ||
    firstCapture(rawCustomization?.match(/\[(?:المقاس|الأبعاد|القياس)\]\s*([^\n]+)|\[(?:المقاس|الأبعاد|القياس)\s*:\s*([^\]]+)\]/)) ||
    null;
  const mediaChip =
    firstSpec?.mediaName ||
    firstCapture(rawCustomization?.match(/\[(?:الخامة|الوسيط)\]\s*([^\n]+)|\[(?:الخامة|الوسيط)\s*:\s*([^\]]+)\]/)) ||
    null;

  return (
    <Card className="border-primary/20 bg-muted/15">
      <CardHeader className={compact ? "p-3 pb-2" : "pb-2.5"}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-bold flex items-center gap-1.5">
            <ClipboardList aria-hidden className="size-4 text-primary" />
            <span>
              {wo
                ? `تفاصيل أمر الشغل #${wo.orderNumber}`
                : firstSpec
                  ? `مواصفات أمر الشغل #${firstSpec.orderNumber}`
                  : "ملاحظات ومواصفات الفاتورة"}
            </span>
          </CardTitle>
          <div className="flex flex-wrap items-center gap-1.5">
            {wo?.status && (
              <Badge variant="secondary" className="text-[11px]">
                {workOrderStatusLabel(wo.status)}
              </Badge>
            )}
            {wo?.priority && wo.priority !== "NORMAL" && (
              <Badge
                variant={wo.priority === "URGENT" ? "destructive" : "outline"}
                className="text-[11px]"
              >
                {PRIORITY_LABELS[wo.priority] ?? wo.priority}
              </Badge>
            )}
            {wo?.receptionChannel && (
              <Badge variant="outline" className="text-[11px]">
                {receptionChannelLabel(wo.receptionChannel)}
              </Badge>
            )}
            {wo && canReadWorkOrders && (
              <Link
                href={`/work-orders/${wo.id}`}
                className="text-xs font-semibold text-primary hover:underline"
              >
                فتح أمر الشغل
              </Link>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className={compact ? "p-3 pt-0 space-y-2.5 text-xs" : "space-y-3 text-sm"}>
        {(wo?.title || firstSpec?.title) && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 rounded-md border bg-card p-2.5">
            <div className="sm:col-span-2">
              <div className="text-[11px] text-muted-foreground">عنوان العمل / الخدمة</div>
              <div className="font-semibold text-foreground">
                {wo?.title ?? firstSpec?.title}
              </div>
            </div>
            {wo && (
              <div className="flex items-center justify-between sm:justify-end gap-4">
                <div>
                  <div className="text-[11px] text-muted-foreground">الكمية</div>
                  <div className="font-bold tabular-nums">{wo.quantity}</div>
                </div>
                {D(wo.deposit ?? 0).gt(0) && (
                  <div>
                    <div className="text-[11px] text-muted-foreground">العربون</div>
                    <div className="font-bold tabular-nums" dir="ltr">
                      {fmt(wo.deposit)} د.ع
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {(dimChip || mediaChip || (firstSpec?.finishingLabels?.length ?? 0) > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {dimChip && (
              <Badge variant="outline" className="gap-1 font-normal">
                <Ruler aria-hidden className="size-3 text-primary" />
                <span>المقاس: {dimChip}</span>
              </Badge>
            )}
            {mediaChip && (
              <Badge variant="outline" className="gap-1 font-normal">
                <Layers aria-hidden className="size-3 text-primary" />
                <span>الخامة: {mediaChip}</span>
              </Badge>
            )}
            {firstSpec?.finishingLabels?.map((fin) => (
              <Badge key={fin} variant="outline" className="font-normal">
                تشطيب: {fin}
              </Badge>
            ))}
          </div>
        )}

        {rawCustomization && (
          <div className="rounded-md border bg-card p-2.5 space-y-1">
            <div className="text-[11px] font-semibold text-muted-foreground flex items-center gap-1">
              <FileText aria-hidden className="size-3" />
              <span>المواصفات ونص التخصيص</span>
            </div>
            <p className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
              {rawCustomization}
            </p>
          </div>
        )}

        {nonRedundantNotes && (
          <div className="rounded-md border bg-card p-2.5 space-y-1">
            <div className="text-[11px] font-semibold text-muted-foreground">ملاحظات الفاتورة</div>
            <p className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
              {nonRedundantNotes}
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
