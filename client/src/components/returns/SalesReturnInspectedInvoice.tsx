import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type { SalesReturnPortalModel } from "./useSalesReturnPortal";
import { SalesReturnInspectionHeader } from "./SalesReturnInspectionHeader";
import { SalesReturnInspectionBody } from "./SalesReturnInspectionBody";
type Props = Omit<
  Pick<
    SalesReturnPortalModel,
    | "setSalesInvoiceNo"
    | "salesCart"
    | "setSalesCart"
    | "salesRefundMethod"
    | "setSalesReason"
    | "setInspectedInvoice"
    | "inspectedInvoice"
    | "settlementMethod"
    | "noCashNoAccount"
    | "isInvoiceFullyReturned"
    | "handleAddInspectedItemToCart"
    | "handleAddAllRemainingItems"
  >,
  "inspectedInvoice"
> & {
  inspectedInvoice: NonNullable<SalesReturnPortalModel["inspectedInvoice"]>;
};
export function SalesReturnInspectedInvoice({
  setSalesInvoiceNo,
  salesCart,
  setSalesCart,
  salesRefundMethod,
  setSalesReason,
  setInspectedInvoice,
  inspectedInvoice,
  settlementMethod,
  noCashNoAccount,
  isInvoiceFullyReturned,
  handleAddInspectedItemToCart,
  handleAddAllRemainingItems,
}: Props) {
  return (
    <Card
      className={cn(
        "shadow-xs border-2 transition-all",
        inspectedInvoice.isOtherBranch
          ? "border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)]/30"
          : isInvoiceFullyReturned
            ? "border-destructive/60 bg-destructive/5"
            : inspectedInvoice.isDead
              ? "border-destructive/40 bg-destructive/5"
              : "border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)]/25",
      )}
    >
      <SalesReturnInspectionHeader
        {...{
          setSalesInvoiceNo,
          salesCart,
          setSalesCart,
          setSalesReason,
          setInspectedInvoice,
          inspectedInvoice,
          isInvoiceFullyReturned,
          handleAddAllRemainingItems,
        }}
      />
      <SalesReturnInspectionBody
        {...{
          salesCart,
          salesRefundMethod,
          inspectedInvoice,
          settlementMethod,
          noCashNoAccount,
          isInvoiceFullyReturned,
          handleAddInspectedItemToCart,
        }}
      />
    </Card>
  );
}
