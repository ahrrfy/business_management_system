import { type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { priceTierLabel as tierLabel } from "@shared/terms";
import { variantDisplayName } from "@shared/variantDisplay";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { fmtDate, fmtDateTime } from "@/lib/date";
import { D, fmt, formatQuantity } from "@/lib/money";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import {
  buildSalesCorrectionComparison,
  type CorrectionComparisonPayload,
} from "@/lib/salesCorrectionComparison";
import { trpc, type RouterOutputs } from "@/lib/trpc";

export type SalesControlRequestRow = RouterOutputs["salesControl"]["list"][number];

export function CorrectionBeforeAfter({
  request,
  approvalAction,
}: {
  request: SalesControlRequestRow;
  approvalAction?: ReactNode;
}) {
  const payload = request.payload as CorrectionComparisonPayload;
  const original = trpc.sales.get.useQuery({ invoiceId: Number(request.invoiceId) });
  const catalog = trpc.salesControl.correctionCatalog.useQuery({ requestId: Number(request.id) });

  if (original.isLoading || catalog.isLoading) {
    return (
      <div className="rounded-md border p-3 text-xs text-muted-foreground">
        جاري اعداد مقارنة الفاتورة...
      </div>
    );
  }
  if (original.isError || catalog.isError || !original.data || !catalog.data) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
        <span>تعذر تحميل المقارنة كاملة؛ الاعتماد محجوب حتى تنجح اعادة المحاولة.</span>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void Promise.all([original.refetch(), catalog.refetch()])}
        >
          إعادة تحميل المقارنة
        </Button>
      </div>
    );
  }

  const comparison = buildSalesCorrectionComparison(original.data, payload, catalog.data.rows);
  const delta = D(comparison.afterTotal).minus(D(comparison.beforeTotal));
  const beforeCustomer = original.data.customerName
    ? `${original.data.customerName}${original.data.customerId ? ` (#${original.data.customerId})` : ""}`
    : "عميل نقدي";
  const afterCustomer = payload.customerId == null
    ? "عميل نقدي"
    : `${catalog.data.targetCustomerName ?? "عميل"} (#${payload.customerId})`;

  return (
    <div className="space-y-2 rounded-lg border-2 border-primary/20 bg-primary/5 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="font-extrabold text-primary">مقارنة التعديل قبل الاعتماد</div>
        <Badge variant={delta.eq(0) ? "neutral" : delta.gt(0) ? "warning" : "success"}>
          {delta.eq(0) ? "الإجمالي بلا تغيير" : `${delta.gt(0) ? "+" : "−"}${fmt(delta.abs().toFixed(2))} د.ع`}
        </Badge>
      </div>
      <div className="grid items-stretch gap-2 md:grid-cols-[1fr_auto_1fr]">
        <div className="rounded-md border bg-card p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-extrabold">كان هكذا</span>
            <span className="font-mono text-xs text-muted-foreground">#{request.invoiceNumber}</span>
          </div>
          <div className="mb-2 text-xs text-muted-foreground">تاريخ الفاتورة: {fmtDateTime(original.data.invoiceDate)}</div>
          <dl className="mb-3 grid gap-x-3 gap-y-1 rounded-md bg-muted/30 p-2 text-xs sm:grid-cols-2">
            <div><dt className="text-muted-foreground">العميل</dt><dd className="font-medium">{beforeCustomer}</dd></div>
            <div><dt className="text-muted-foreground">جهة الاتصال</dt><dd className="font-medium">{original.data.contactName || "—"} · {original.data.contactPhone || "—"}</dd></div>
            <div><dt className="text-muted-foreground">فئة السعر</dt><dd className="font-medium">{tierLabel(original.data.priceTier)}</dd></div>
            <div><dt className="text-muted-foreground">الاستحقاق</dt><dd className="font-medium">{original.data.dueDate ? fmtDate(original.data.dueDate) : "—"}</dd></div>
            <div className="sm:col-span-2"><dt className="text-muted-foreground">الملاحظات</dt><dd className="whitespace-pre-wrap font-medium">{original.data.notes || "—"}</dd></div>
          </dl>
          <div className="space-y-1.5">
            {original.data.items.map((line) => (
              <div key={line.id} className="flex items-start justify-between gap-2 border-b pb-1.5 last:border-0">
                <div>
                  <div className="font-medium">
                    {variantDisplayName({
                      productName: line.productName ?? "—",
                      variantName: line.variantName,
                      color: (line as { color?: string | null }).color,
                      size: (line as { size?: string | null }).size,
                      variantKind: (line as { variantKind?: string | null }).variantKind,
                      sku: (line as { sku?: string | null }).sku,
                    })}
                  </div>
                  <div className="text-xs text-muted-foreground">{formatQuantity(line.quantity)} {line.unitName ?? "وحدة"} × {fmt(line.unitPrice)}</div>
                </div>
                <div dir="ltr" className="shrink-0 font-bold tabular-nums">{fmt(line.total)}</div>
              </div>
            ))}
          </div>
          <div className="mt-2 border-t pt-2 text-xs">
            <div className="flex justify-between"><span>الإجمالي</span><strong>{fmt(comparison.beforeTotal)} د.ع</strong></div>
            <div className="flex justify-between"><span>خصم الفاتورة</span><strong>{fmt(original.data.discountAmount ?? 0)} د.ع</strong></div>
            <div className="flex justify-between"><span>الضريبة</span><strong>{fmt(original.data.taxAmount ?? 0)} د.ع</strong></div>
            <div className="flex justify-between"><span>التوصيل</span><strong>{original.data.deliveryFree ? `مجاني${D(original.data.deliveryWaivedAmount ?? 0).gt(0) ? ` · متنازل ${fmt(original.data.deliveryWaivedAmount)} د.ع` : ""}` : `${fmt(original.data.deliveryFee ?? 0)} د.ع`}</strong></div>
            <div className="flex justify-between"><span>المدفوع</span><strong>{fmt(comparison.beforePaid)} د.ع</strong></div>
            <div className="flex justify-between">
              <span>طريقة الدفع</span>
              <strong className="inline-flex items-center gap-1.5">
                {original.data.paymentMethod === "CARD" && <CardBrandLogos size="xs" />}
                <span>{paymentMethodLabel(original.data.paymentMethod)}</span>
              </strong>
            </div>
          </div>
        </div>

        <div className="hidden items-center md:flex"><ArrowLeft aria-hidden className="size-5 text-primary" /></div>

        <div className="rounded-md border border-primary/30 bg-card p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-extrabold text-primary">سيصبح هكذا</span>
            <Badge variant="outline">فاتورة جديدة</Badge>
          </div>
          <div className="mb-2 text-xs text-muted-foreground">رقم وتاريخ جديدان ينشان لحظة الاعتماد</div>
          <dl className="mb-3 grid gap-x-3 gap-y-1 rounded-md bg-primary/5 p-2 text-xs sm:grid-cols-2">
            <div><dt className="text-muted-foreground">العميل</dt><dd className="font-medium">{afterCustomer}</dd></div>
            <div><dt className="text-muted-foreground">جهة الاتصال</dt><dd className="font-medium">{payload.contactName || "—"} · {payload.contactPhone || "—"}</dd></div>
            <div><dt className="text-muted-foreground">فئة السعر</dt><dd className="font-medium">{tierLabel(payload.priceTier)}</dd></div>
            <div><dt className="text-muted-foreground">الاستحقاق</dt><dd className="font-medium">{payload.dueDate || "—"}</dd></div>
            <div className="sm:col-span-2"><dt className="text-muted-foreground">الملاحظات</dt><dd className="whitespace-pre-wrap font-medium">{payload.notes || "—"}</dd></div>
          </dl>
          <div className="space-y-1.5">
            {comparison.afterLines.map((line) => (
              <div key={line.productUnitId} className="flex items-start justify-between gap-2 border-b pb-1.5 last:border-0">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5 font-medium">
                    <span>{line.name}</span>
                    {line.change === "added" && <Badge variant="success">مضاف</Badge>}
                    {line.change === "changed" && <Badge variant="warning">معدل</Badge>}
                    {line.isGift && <Badge variant="neutral">هدية</Badge>}
                  </div>
                  <div className="text-xs text-muted-foreground">{formatQuantity(line.quantity)} {line.unitName} × {fmt(line.unitPrice)}</div>
                </div>
                <div dir="ltr" className="shrink-0 font-bold tabular-nums">{fmt(line.total)}</div>
              </div>
            ))}
            {comparison.removedLines.map((line) => (
              <div key={`removed-${line.productUnitId}`} className="flex items-center justify-between gap-2 text-muted-foreground line-through">
                <span>{line.name}</span>
                <Badge variant="danger">محذوف</Badge>
              </div>
            ))}
          </div>
          <div className="mt-2 space-y-0.5 border-t pt-2 text-xs">
            <div className="flex justify-between"><span>الإجمالي الجديد</span><strong>{fmt(comparison.afterTotal)} د.ع</strong></div>
            <div className="flex justify-between"><span>خصم الفاتورة</span><strong>{fmt(comparison.afterDiscount)} د.ع</strong></div>
            <div className="flex justify-between"><span>الضريبة</span><strong>{fmt(comparison.afterTax)} د.ع</strong></div>
            <div className="flex justify-between"><span>التوصيل</span><strong>{comparison.afterDeliveryFree ? `مجاني${D(comparison.afterDeliveryWaived).gt(0) ? ` · متنازل ${fmt(comparison.afterDeliveryWaived)} د.ع` : ""}` : `${fmt(comparison.afterDelivery)} د.ع`}</strong></div>
            <div className="flex justify-between"><span>المدفوع بعد النقل/التحصيل</span><strong>{fmt(comparison.afterPaid)} د.ع</strong></div>
            <div className="flex justify-between"><span>المتبقي</span><strong>{fmt(comparison.afterDue)} د.ع</strong></div>
            <div className="flex justify-between">
              <span>طريقة الدفع</span>
              <strong className="inline-flex items-center gap-1.5">
                {comparison.paymentMethod === "CARD" && <CardBrandLogos size="xs" />}
                <span>{paymentMethodLabel(comparison.paymentMethod)}</span>
              </strong>
            </div>
            {D(comparison.overpay).gt(0) && (
              <div className="flex justify-between text-[var(--sem-warn)]">
                <span>فرق زائد</span>
                <strong>{fmt(comparison.overpay)} د.ع · {comparison.overpayHandling === "CREDIT" ? "رصيد للعميل" : "رد نقدي"}</strong>
              </div>
            )}
          </div>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">عند الاعتماد فقط: يعكس الاصل، يعود مخزونه، تنقل ايصالاته كما هي، ثم ترحل الفاتورة الجديدة والفرق في معاملة واحدة.</p>
      {approvalAction ? <div className="flex flex-wrap gap-2 border-t pt-3">{approvalAction}</div> : null}
    </div>
  );
}
