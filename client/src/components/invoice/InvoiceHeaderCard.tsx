import { Link } from "wouter";
import { invoiceDeliveryCollection, isInvoiceCodInTransit } from "@shared/invoiceDeliveryCollection";
import { Truck } from "lucide-react";
import { partialDeliveryStatusLabel } from "@shared/consignmentView";
import { PartialDeliverySettlementButton } from "@/components/delivery/PartialDeliverySettlementButton";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { CopyInline } from "@/components/CopyButton";
import InvoiceChannelBadge from "@/components/InvoiceChannelBadge";
import { Field, SummaryRow, type InvoiceDetailData } from "@/components/invoice/InvoiceDetailComponents";
import { invoiceStatusLabel, invoiceStatusBadgeVariant } from "@shared/invoiceStatus";
import { paymentMethodClass, paymentMethodLabel } from "@/lib/paymentMethod";
import { shiftTypeLabel, sourceTypeLabel } from "@/lib/labels";
import { fmtDate, fmtDateTime } from "@/lib/date";
import { D, fmt, round2 } from "@/lib/money";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import {
  resolvePrintedExtraChargesTotals,
  type InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import { isDeadInvoice } from "@shared/predicates";

interface InvoiceHeaderCardProps {
  data: InvoiceDetailData & { extraCharges?: InvoiceExtraChargesSummary | null };
  remaining: ReturnType<typeof round2>;
  canOpenStatement: boolean;
  canReadWorkOrders?: boolean;
  canReadTreasury?: boolean;
}

export function InvoiceHeaderCard({
  data,
  remaining,
  canOpenStatement,
  canReadWorkOrders = false,
  canReadTreasury = false,
}: InvoiceHeaderCardProps) {
  const hasDiscount = D(data.discountAmount ?? "0").gt(0);
  const hasTax = D(data.taxAmount ?? "0").gt(0);
  const dead = isDeadInvoice(data.status);
  const goodsCurrent = dead
    ? D(0)
    : round2(D(data.total).minus(D(data.returnedTotal ?? 0)).clamp(0, Infinity));
  const extra = resolvePrintedExtraChargesTotals({
    goodsTotal: data.total,
    goodsCurrentTotal: goodsCurrent.toFixed(2),
    goodsPaid: data.paidAmount,
    goodsRemaining: remaining.toFixed(2),
    paymentMode: data.paymentMode,
    collectCreditOnDelivery: data.collectCreditOnDelivery,
    isDead: dead,
    extraCharges: data.extraCharges,
  });
  const combinedRemaining = round2(D(extra.combinedRemaining));
  const partialLabel = partialDeliveryStatusLabel({ status: data.consignmentStatus, parcelStatus: data.consignmentParcelStatus, partialReturnReceived: data.consignmentPartialReturnReceived, hasPartialReturn: D(data.returnedTotal ?? 0).gt(0) && D(data.returnedTotal ?? 0).lt(D(data.total)) });
  const awaitingDelivery = !["DELIVERED", "RETURNED", "CANCELLED"].includes(data.consignmentParcelStatus ?? "");
  const collection = invoiceDeliveryCollection({ remainingAmount: combinedRemaining.toFixed(2), paymentMode: data.paymentMode, collectCreditOnDelivery: data.collectCreditOnDelivery, fee: data.courierFee, feeCollection: data.courierFeeCollection, status: data.status });

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center justify-between gap-2">
          <CopyInline value={data.invoiceNumber} />
          <div className="flex items-center gap-2">
            {data.paymentMode === "CREDIT" && !data.collectCreditOnDelivery ? (
              <span className="text-xs rounded-full px-2.5 py-0.5 font-semibold badge-stock-low">آجل — على حساب العميل</span>
            ) : isInvoiceCodInTransit(data) ? (
              <span
                className="text-xs rounded-full px-2.5 py-0.5 font-semibold badge-stock-low"
                title={
                  D(extra.combinedPaid ?? data.paidAmount ?? 0).gt(0) && data.paymentMethod
                    ? `المتبقّي يُحصَّل عند الاستلام — المقبوض سلفاً بطريقة: ${paymentMethodLabel(data.paymentMethod)}`
                    : "تُحصَّل عند الاستلام عبر المندوب ثم تُورَّد"
                }
              >
                عند الاستلام (COD)
              </span>
            ) : (
              data.paymentMethod && (
                <span
                  className={`inline-flex items-center gap-1.5 text-xs rounded-full px-2.5 py-0.5 font-semibold ${paymentMethodClass(data.paymentMethod)}`}
                  title="طريقة الدفع المسجّلة على هذه الفاتورة"
                >
                  {data.paymentMethod === "CARD" && <CardBrandLogos size="xs" />}
                  <span>{paymentMethodLabel(data.paymentMethod)}</span>
                </span>
              )
            )}
            {/* التمييز البصريّ «مُعدَّلة» */}
            {data.correctionOfInvoiceId != null && (
              <Link
                href={`/invoices/${data.correctionOfInvoiceId}`}
                className="rounded-full bg-[var(--sem-warn-bg)] px-2.5 py-0.5 text-xs font-medium text-[var(--sem-warn)]"
                title="فاتورةٌ مُعدَّلة — اضغط لعرض الأصل المُستبدَل"
              >
                مُعدَّلة
              </Link>
            )}
            {(data.status === "RETURNED" || (D(data.returnedTotal ?? "0").gte(D(data.total)) && D(data.total).gt(0))) && (
              <Badge variant="destructive" className="text-xs font-bold gap-1 bg-red-600 text-white hover:bg-red-700">
                تم إرجاع هذه الفاتورة
              </Badge>
            )}
            <Badge variant={invoiceStatusBadgeVariant(data.status)} className="text-xs">
              {invoiceStatusLabel(data.status)}
            </Badge>
          </div>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-6 lg:grid-cols-12">
          {/* البيانات الوصفية */}
          <div className="lg:col-span-7 grid grid-cols-2 gap-x-6 gap-y-4 text-sm content-start">
            <Field label="القناة">
              <span className="inline-flex items-center gap-1.5">
                <InvoiceChannelBadge row={data} />
                <span className="text-xs text-muted-foreground">{sourceTypeLabel(data.sourceType)}</span>
              </span>
            </Field>
            <Field label="العميل">
              {data.customerId && canOpenStatement ? (
                <Link
                  href={`/customers-statement?id=${data.customerId}`}
                  className="text-primary hover:underline"
                  title="فتح كشف حساب العميل"
                >
                  {data.customerName ?? `#${data.customerId}`}
                </Link>
              ) : (
                data.customerName ?? "عميل نقدي"
              )}
            </Field>
            <Field label="موظف المبيعات">{data.salespersonName ?? "—"}</Field>
            <Field label="الوردية">
              {data.shiftId ? (
                canReadTreasury ? (
                  <Link
                    href={`/treasury?tab=shifts&shiftId=${data.shiftId}`}
                    className="text-primary hover:underline"
                    title="فتح سجل الوردية"
                  >
                    #{data.shiftId} — {shiftTypeLabel(data.shiftType)}
                  </Link>
                ) : (
                  `#${data.shiftId} — ${shiftTypeLabel(data.shiftType)}`
                )
              ) : (
                "—"
              )}
            </Field>
            {data.workOrderNumber && (
              <Field label="أمر الشغل">
                {data.workOrderId && canReadWorkOrders ? (
                  <Link
                    href={`/work-orders/${data.workOrderId}`}
                    className="font-mono text-primary hover:underline"
                    dir="ltr"
                  >
                    #{data.workOrderNumber}
                  </Link>
                ) : (
                  <span className="font-mono" dir="ltr">
                    #{data.workOrderNumber}
                  </span>
                )}
              </Field>
            )}
            <Field label="محطة البيع">
              <span dir="ltr" className="font-mono text-xs">
                {data.deviceId ?? "—"}
              </span>
            </Field>
            <Field label="التاريخ">{fmtDate(data.invoiceDate)}</Field>
            <Field label="آخر تحديث">{fmtDateTime(data.updatedAt)}</Field>
            <Field label="الاستحقاق">
              {data.dueDate ? String(data.dueDate).slice(0, 10) : "—"}
            </Field>
            {data.customerId && data.customerBalance != null && (
              <div className="col-span-2 space-y-0.5">
                <div className="text-xs text-muted-foreground">
                  ذمة العميل الحالية
                </div>
                <div className="font-medium tabular-nums" dir="ltr">
                  <CopyInline
                    value={data.customerBalance ?? "0"}
                    display={fmt(data.customerBalance ?? "0")}
                    mono={false}
                    truncate={false}
                  />
                </div>
              </div>
            )}
          </div>

          {/* لوحة الملخّص المالي */}
          <div className="lg:col-span-5 min-w-[280px] rounded-lg border bg-muted/30 p-4 space-y-2.5 text-sm self-start">
            <SummaryRow label="قبل الضريبة" value={data.subtotal} />
            {hasDiscount && (
              <SummaryRow label="الخصم" value={data.discountAmount} />
            )}
            {hasTax && (
              <SummaryRow
                label={`الضريبة (${data.taxRatePercent ?? "0"}٪)`}
                value={data.taxAmount}
              />
            )}
            {Number(data.deliveryFee ?? 0) > 0 ? (
              <SummaryRow label="أجرة التوصيل" value={data.deliveryFee} />
            ) : data.deliveryFree ? (
              <div className="flex items-center justify-between py-1 text-sm">
                <span className="text-muted-foreground">التوصيل</span>
                <span className="badge-status-active rounded-md px-1.5 py-0.5 text-xs font-extrabold">
                  {Number(data.deliveryWaivedAmount ?? 0) > 0
                    ? `مجاناً — قيمته ${fmt(data.deliveryWaivedAmount)} د.ع`
                    : "مجاناً"}
                </span>
              </div>
            ) : null}
            {extra.hasExtraCharges &&
              (data.extraCharges?.lines ?? []).map((line, idx) => (
                <SummaryRow
                  key={`${idx}-${line.description}`}
                  label={`أجور إضافية — ${line.description}`}
                  value={D(line.amount).toFixed(2)}
                />
              ))}
            <div className="border-t pt-2.5">
              <SummaryRow label="الإجمالي" value={extra.combinedTotal} strong />
            </div>
            {data.courierName && Number(data.courierFee ?? 0) > 0 && data.consignmentStatus !== "CANCELLED" && (
              <div className="mt-1.5 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1 font-bold text-[var(--sem-warn)]">
                    <Truck aria-hidden className="size-3.5" /> أجرة التوصيل ({data.courierFeeCollection === "COUNTER" ? "مقبوضة في الاستقبال" : data.courierFeeCollection === "SHOP" ? "على المكتبة" : data.consignmentParcelStatus === "DELIVERED" ? `قبضها ${data.courierName} من العميل` : `من العميل إلى ${data.courierName}`})
                  </span>
                  <span className="font-black tabular-nums text-[var(--sem-warn)]" dir="ltr">{fmt(data.courierFee)}</span>
                </div>
                {awaitingDelivery && D(collection.atDoorDue).gt(0) && (
                  <div className="mt-1.5 flex items-center justify-between border-t border-[var(--sem-warn)]/30 pt-1.5 font-black text-[var(--sem-warn)]">
                    <span>المطلوب عند التسليم{data.paymentMode === "CREDIT" && !data.collectCreditOnDelivery ? " (أجرة التوصيل فقط)" : " شاملاً التوصيل"}</span>
                    <span className="tabular-nums" dir="ltr">
                      {fmt(collection.atDoorDue)}
                    </span>
                  </div>
                )}
                {D(collection.creditDue).gt(0) && <div className="mt-1 text-xs">رصيد آجل على العميل: {fmt(collection.creditDue)} د.ع — خارج تحصيل المندوب</div>}
              </div>
            )}
            {data.consignmentNumber && data.consignmentStatus !== "CANCELLED" && (
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5 rounded-md border px-2.5 py-2 text-sm">
                <span className="inline-flex items-center gap-1.5">
                  <Truck aria-hidden className="size-3.5 text-muted-foreground" />
                  إرسالية{" "}
                  <span className="font-mono font-bold" dir="ltr">{data.consignmentNumber}</span>
                  <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${
                      data.consignmentStatus === "DELIVERED"
                        ? "badge-status-active"
                        : data.consignmentStatus === "RETURNED" ||
                            data.consignmentStatus === "WRITTEN_OFF"
                          ? "badge-stock-out"
                          : "badge-stock-low"
                    }`}>
                    {partialLabel ?? (data.consignmentStatus === "DISPATCHED" ? "بالطريق"
                      : data.consignmentStatus === "PARTIAL" ? "حُصِّل جزئياً"
                      : data.consignmentStatus === "DELIVERED" ? "سُلِّمت"
                      : data.consignmentStatus === "RETURNED" ? "أُرجعت"
                      : data.consignmentStatus === "WRITTEN_OFF" ? "شُطبت" : data.consignmentStatus)}
                  </span>
                </span>
                <a className="text-xs font-bold text-primary hover:underline" href={`/delivery?tab=parties&detail=${data.deliveryPartyId ?? ""}`}>
                  {data.courierName ?? "جهة التوصيل"} — كشف الجهة
                </a>
              </div>
            )}
            {partialLabel && data.consignmentId && data.consignmentParcelStatus !== "DELIVERED" && <PartialDeliverySettlementButton consignmentId={data.consignmentId} />}
            {D(data.returnedTotal ?? 0).gt(0) && <SummaryRow label="المرتجع التجاري" value={data.returnedTotal} />}
            {D(extra.extraRefunded).gt(0) && <SummaryRow label="مسترد الأجور الإضافية" value={extra.extraRefunded} />}
            <SummaryRow label="المدفوع" value={extra.combinedPaid ?? data.paidAmount} />
            <SummaryRow
              label="المتبقّي"
              value={combinedRemaining.toFixed(2)}
              tone={combinedRemaining.gt(0) ? "amber" : "emerald"}
            />
          </div>
        </div>

        {data.correctionAudit && (
          <div className="grid gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/30 p-3 text-sm md:grid-cols-3">
            <div>
              <div className="text-xs text-muted-foreground">الفاتورة الأصلية</div>
              <Link href={`/invoices/${data.correctionAudit.originalInvoiceId}`} className="font-mono font-bold text-primary hover:underline">
                #{data.correctionAudit.originalInvoiceNumber}
              </Link>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">طلب التعديل</div>
              <div className="font-medium">
                {data.correctionAudit.requestedByName ?? "حساب"}
                {data.correctionAudit.requestedBy != null ? ` (#${data.correctionAudit.requestedBy})` : ""}
              </div>
              <div className="text-xs text-muted-foreground">{fmtDateTime(data.correctionAudit.requestedAt)}</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">اعتمد التعديل</div>
              <div className="font-medium">
                {data.correctionAudit.reviewedByName ?? "حساب"}
                {data.correctionAudit.reviewedBy != null ? ` (#${data.correctionAudit.reviewedBy})` : ""}
              </div>
              <div className="text-xs text-muted-foreground">{fmtDateTime(data.correctionAudit.reviewedAt)}</div>
            </div>
          </div>
        )}

        {Array.isArray(data.exchangeAudit) && data.exchangeAudit.length > 0 && (
          <div className="space-y-2 rounded-md border border-[var(--sem-info)]/40 bg-[var(--sem-info-bg)]/30 p-3 text-sm">
            <div className="text-xs font-bold text-[var(--sem-info)]">سجل اوامر الاستبدال والتسوية المعتمدة</div>
            {data.exchangeAudit.map((ex) => {
              const isReplacementView = Number(ex.replacementInvoiceId) === Number(data.id);
              const settlementLabels: Record<string, string> = {
                NONE: "متساوية بلا فارق",
                COLLECT: "قبض فارق من العميل",
                CASH_REFUND: "رد فارق نقدي للعميل",
                CUSTOMER_CREDIT: "ترصيد الفارق لحساب العميل",
                OUTSTANDING: "فارق ذمة مستحق",
              };
              return (
                <div key={ex.id} className="grid gap-2 border-t border-border/50 pt-2 first:border-t-0 first:pt-0 md:grid-cols-4">
                  <div>
                    <div className="text-xs text-muted-foreground">
                      {isReplacementView ? "استبدلت الفاتورة الاصلية" : "استبدلت بالفاتورة البديلة"}
                    </div>
                    <Link
                      href={`/invoices/${isReplacementView ? ex.originalInvoiceId : ex.replacementInvoiceId}`}
                      className="font-mono font-bold text-primary hover:underline"
                    >
                      #{isReplacementView ? ex.originalInvoiceNumber : ex.replacementInvoiceNumber}
                    </Link>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">الاصلية ← البديلة</div>
                    <div dir="ltr" className="font-mono text-xs font-semibold tabular-nums">
                      {ex.originalTotal} → {ex.replacementTotal}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">فارق التسوية</div>
                    <div className="font-medium tabular-nums">
                      {ex.deltaAmount} د.ع · {settlementLabels[ex.settlementKind] ?? ex.settlementKind}
                      {ex.settlementMethod ? ` (${ex.settlementMethod})` : ""}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">الطالب / المعتمد</div>
                    <div className="text-xs">
                      {ex.requestedByName ?? `#${ex.requestedBy}`} ← {ex.approvedByName ?? `#${ex.approvedBy}`}
                    </div>
                    <div className="text-[11px] text-muted-foreground">{fmtDateTime(ex.executedAt)}</div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {data.notes && (
          <div className="rounded-md bg-muted/40 p-3 text-sm">
            <div className="text-xs text-muted-foreground mb-1">ملاحظات</div>
            <div className="whitespace-pre-wrap">{data.notes}</div>
          </div>
        )}
        {data.status === "CANCELLED" && (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
            ألغيت بواسطة:{" "}
            <strong>{data.cancelledByName ?? "غير موثّق"}</strong>
            {data.cancelledAt ? ` — ${fmtDateTime(data.cancelledAt)}` : ""}
          </div>
        )}
        {(data.status === "RETURNED" || (D(data.returnedTotal ?? "0").gte(D(data.total)) && D(data.total).gt(0))) && (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive flex items-center justify-between flex-wrap gap-2">
            <span className="font-bold flex items-center gap-1.5">
              تم إرجاع هذه الفاتورة بالكامل (إجمالي المسترد: {fmt(data.returnedTotal ?? "0")} د.ع من أصل {fmt(data.total)} د.ع)
            </span>
            <span className="text-xs text-muted-foreground font-mono">
              {(data.returns ?? []).length} حركة مرتجع مسجلة
            </span>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
