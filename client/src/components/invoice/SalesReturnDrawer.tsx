import { useEffect, useState } from "react";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { ReturnComposer } from "@/components/returns/ReturnComposer";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { D, fmt, round2 } from "@/lib/money";
import { trpc } from "@/lib/trpc";

export interface SalesReturnDrawerProps {
  invoiceId: number | null;
  initialMode?: "FULL" | "PARTIAL";
  onClose: () => void;
  onSuccess?: () => void;
}

export function SalesReturnDrawer({
  invoiceId,
  initialMode = "FULL",
  onClose,
  onSuccess,
}: SalesReturnDrawerProps) {
  const isOpen = invoiceId != null && invoiceId > 0;
  const [deductDeliveryFee, setDeductDeliveryFee] = useState(false);

  useEffect(() => {
    setDeductDeliveryFee(false);
  }, [invoiceId, isOpen]);

  const invQ = trpc.sales.get.useQuery(
    { invoiceId: invoiceId ?? 0 },
    { enabled: isOpen },
  );
  const returnInvQ = trpc.returns?.getInvoice?.useQuery?.(
    { invoiceId: invoiceId ?? 0 },
    { enabled: isOpen },
  );
  const inv = invQ.data as
    | (NonNullable<typeof invQ.data> & {
        deliveryFree?: boolean | null;
        deliveryWaivedAmount?: string | null;
        courierFee?: string | null;
        consignmentStatus?: string | null;
        consignmentParcelStatus?: string | null;
      })
    | undefined;

  const serverEligibleFeeD =
    returnInvQ?.data != null
      ? round2(
          D(returnInvQ.data.eligibleDeliveryFeeDeduction ?? "0").clamp(
            0,
            Infinity,
          ),
        )
      : null;
  const fallbackWaivedFeeD = round2(
    D(inv?.deliveryWaivedAmount ?? inv?.courierFee ?? "0").clamp(0, Infinity),
  );
  const waivedFeeD = serverEligibleFeeD ?? fallbackWaivedFeeD;
  const isDeliveredFreeShipping =
    serverEligibleFeeD != null
      ? serverEligibleFeeD.gt(0)
      : Boolean(inv?.deliveryFree || fallbackWaivedFeeD.gt(0)) &&
        inv?.consignmentStatus !== "CANCELLED" &&
        inv?.consignmentParcelStatus !== "CANCELLED" &&
        (inv?.consignmentStatus === "DELIVERED" ||
          inv?.consignmentParcelStatus === "DELIVERED" ||
          inv?.consignmentStatus === "PARTIAL" ||
          inv?.consignmentId == null);

  return (
    <Sheet open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        className="w-full sm:max-w-3xl overflow-y-auto space-y-4"
        dir="rtl"
      >
        <SheetHeader className="border-b pb-3">
          <SheetTitle className="flex items-center gap-2 text-base">
            <RotateCcw aria-hidden className="size-5 text-primary" />
            <span>مرتجع المبيعات</span>
          </SheetTitle>
        </SheetHeader>

        {isDeliveredFreeShipping ? (
          <div
            role="status"
            data-testid="free-shipping-return-threshold-alert"
            className="space-y-2 rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-xs text-[var(--sem-warn)]"
          >
            <div className="flex items-start gap-2 font-bold">
              <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                هذه الفاتورة استفادت من توصيل مجاني على حساب المكتبة
                {waivedFeeD.gt(0) ? ` (أجرة التوصيل ${fmt(waivedFeeD.toFixed(2))} د.ع)` : ""}. عند المرتجع الجزئي الذي يُنزل صافي الفاتورة المسلّمة دون حد العرض المؤهّل، يمكنك استقطاع أجرة التوصيل من مبلغ الاسترداد.
              </span>
            </div>
            <label className="flex cursor-pointer items-center gap-2 font-semibold text-foreground">
              <input
                type="checkbox"
                checked={deductDeliveryFee}
                onChange={(e) => setDeductDeliveryFee(e.target.checked)}
                className="size-3.5"
              />
              <span>
                استقطاع أجرة التوصيل من مبلغ الاسترداد
                {waivedFeeD.gt(0) ? ` (${fmt(waivedFeeD.toFixed(2))} د.ع)` : ""}
              </span>
            </label>
          </div>
        ) : null}

        {invoiceId ? (
          <ReturnComposer
            invoiceId={invoiceId}
            initialMode={initialMode}
            deductDeliveryFee={isDeliveredFreeShipping && deductDeliveryFee}
            onDone={() => {
              onSuccess?.();
              onClose();
            }}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
