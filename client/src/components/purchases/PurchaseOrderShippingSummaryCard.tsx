import type { ReactNode } from "react";
import { purchaseShippingAdjustmentLabel } from "@/components/purchases/purchaseGovernanceUiPolicy";
import { PurchaseShippingRefund } from "@/components/purchases/PurchaseShippingRefund";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { D, fmtAr } from "@/lib/money";
import type { RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  HandCoins,
  Landmark,
  Receipt,
  Truck,
} from "lucide-react";
import { Link } from "wouter";

type PurchaseOrderDetailData = NonNullable<RouterOutputs["purchases"]["get"]>;

function SummaryField({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-sm">{children}</div>
    </div>
  );
}

export function PurchaseOrderShippingSummaryCard({
  order: d,
  canSettleShipping,
  settlePending,
  onOpenSettleDialog,
}: {
  order: PurchaseOrderDetailData;
  canSettleShipping: boolean;
  settlePending: boolean;
  onOpenSettleDialog: () => void;
}) {
  if (!D(d.shippingCost ?? 0).gt(0) && !D(d.customsCost ?? 0).gt(0)) {
    return null;
  }

  return (
    <Card>
      <CardContent className="p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
          <div className="flex items-center gap-2">
            <Truck className="size-4 text-primary" aria-hidden />
            <span className="font-semibold text-sm">
              أجور الشحن والكمرك والتفريغ
            </span>
          </div>
          <div>
            {d.shippingPayment?.obligationStatus === "PAID" ? (
              d.shippingPayment.cashBucket === "DRAWER" ? (
                <Badge
                  variant="outline"
                  className="border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] gap-1.5 py-0.5"
                >
                  <CheckCircle2 className="size-3.5" aria-hidden />
                  مدفوع نقدا من درج الوردية #{d.shippingPayment.shiftId}
                </Badge>
              ) : d.shippingPayment.cashBucket === "TREASURY" ? (
                <Badge
                  variant="outline"
                  className="border-[var(--sem-info)]/40 bg-[var(--sem-info-bg)] text-[var(--sem-info)] gap-1.5 py-0.5"
                >
                  <Landmark className="size-3.5" aria-hidden />
                  مدفوع من الخزينة الإدارية
                </Badge>
              ) : (
                <Badge
                  variant="outline"
                  className="border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] gap-1.5 py-0.5"
                >
                  <CheckCircle2 className="size-3.5" aria-hidden />
                  تم السداد بالكامل
                </Badge>
              )
            ) : d.shippingPayment?.obligationStatus === "PAYMENT_PENDING" ? (
              <Badge
                variant="outline"
                className="border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] gap-1.5 py-0.5"
              >
                <Clock className="size-3.5" aria-hidden />
                طلب صرف بانتظار اعتماد المالك
              </Badge>
            ) : (
              <Badge
                variant="outline"
                className="border-[var(--sem-danger)]/40 bg-[var(--sem-danger-bg)] text-[var(--sem-danger)] gap-1.5 py-0.5"
              >
                <AlertTriangle className="size-3.5" aria-hidden />
                {purchaseShippingAdjustmentLabel(
                  d.shippingPayment?.obligationStatus,
                ) ?? "مستحق غير مسدد"}
              </Badge>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <SummaryField label="أجور الشحن">
            {fmtAr(d.shippingCost)} د.ع
          </SummaryField>
          <SummaryField label="الرسوم الجمركية">
            {fmtAr(d.customsCost)} د.ع
          </SummaryField>
          <SummaryField label="إجمالي المصروف الإضافي">
            <span className="font-bold text-foreground">
              {fmtAr(
                d.shippingPayment?.totalLanded ??
                  D(d.shippingCost ?? 0)
                    .plus(D(d.customsCost ?? 0))
                    .toString(),
              )}{" "}
              د.ع
            </span>
          </SummaryField>
          {d.shippingPayment?.voucherNumber ? (
            <SummaryField label="سند الصرف المالي">
              <Link
                href={`/vouchers?search=${encodeURIComponent(d.shippingPayment.voucherNumber)}`}
                className="text-primary hover:underline inline-flex items-center gap-1 font-mono text-xs font-semibold"
              >
                <Receipt className="size-3.5" aria-hidden />
                {d.shippingPayment.voucherNumber}
                <ExternalLink className="size-3" aria-hidden />
              </Link>
            </SummaryField>
          ) : (
            <SummaryField label="سند الصرف المالي">
              <span className="text-muted-foreground text-xs">
                لم ينشأ سند بعد
              </span>
            </SummaryField>
          )}
        </div>

        <PurchaseShippingRefund refund={d.shippingPayment?.refund} />
        {d.shippingPayment?.payee ? (
          <div className="text-xs text-muted-foreground flex items-center gap-1 pt-1">
            <span>الجهة المستفيدة / الناقل:</span>
            <span className="font-medium text-foreground">
              {d.shippingPayment.payee}
            </span>
          </div>
        ) : null}

        {d.shippingFundingSource === "DRAWER" &&
        d.shippingPayment?.obligationStatus === "PAYMENT_PENDING" ? (
          <p className="text-xs text-muted-foreground border-t pt-2">
            تصريح الدفع من درج المنشئ ينتظر اعتماد سند الشحن المرتبط أعلاه،
            مستقلا عن اعتماد الفاتورة. لا تغلق الوردية قبل توثيقه.
          </p>
        ) : null}
        {canSettleShipping &&
        d.shippingFundingSource !== "DRAWER" &&
        !d.shippingPayment?.hasRecordedPayment &&
        d.shippingPayment?.obligationStatus !== "PAID" &&
        (d.status === "RECEIVED" || d.status === "SHORT_CLOSED") ? (
          <div className="pt-2 flex items-center justify-between border-t gap-2 flex-wrap">
            <p className="text-xs text-muted-foreground">
              يمكن صرف أجور الشحن مباشرة من درج الوردية النقدية النشطة لتسجل
              كنفقات وردية وتخصم من رصيد الكاشير.
            </p>
            <Button
              size="sm"
              onClick={onOpenSettleDialog}
              disabled={settlePending}
              className="gap-1.5 font-medium"
            >
              <HandCoins className="size-4" aria-hidden />
              صرف الشحن من درج الوردية
            </Button>
          </div>
        ) : null}

        <p className="text-2xs leading-relaxed text-muted-foreground border-t pt-2">
          يسجل هذا المبلغ مصروف نقل على الشركة عند الاستلام، ولا يضاف إلى تكلفة
          المخزون أو ذمة المورد. مصدر النقد هو درج منفذ الدفع الموثق، وليس وردية
          المعتمد أو المدقق.
        </p>
      </CardContent>
    </Card>
  );
}

export function PurchaseOrderSettleShippingDialog({
  open,
  onOpenChange,
  poNumber,
  shippingTotal,
  pending,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  poNumber: string | null | undefined;
  shippingTotal: string;
  pending: boolean;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <HandCoins className="size-5 text-primary" aria-hidden />
            تأكيد صرف أجور الشحن من درج الوردية
          </DialogTitle>
          <DialogDescription className="space-y-2 pt-2 text-right">
            <div>
              أمر الشراء:{" "}
              <span className="font-semibold text-foreground">{poNumber}</span>
            </div>
            <div>
              مبلغ الشحن والكمرك المستحق:{" "}
              <span className="font-bold text-foreground">
                {fmtAr(shippingTotal)} د.ع
              </span>
            </div>
            <div className="rounded-md border bg-muted/50 p-2.5 text-xs text-muted-foreground leading-relaxed mt-2">
              يوثق هذا الإجراء دفعا نقديا فعليا من درج منشئ الفاتورة في فرعها،
              لا درج المعتمد. ينقص النقد المتوقع بمقدار الشحن؛ لا تؤكد الصرف إلا
              إذا كان هذا مصدر الدفع الحقيقي.
            </div>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={pending}
          >
            إلغاء
          </Button>
          <Button onClick={onConfirm} disabled={pending}>
            {pending
              ? ACTION_LABELS.processing
              : "تأكيد الصرف والخصم من الوردية"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
