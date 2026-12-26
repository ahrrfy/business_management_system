import type { ComponentProps } from "react";
import { ShiftCloseDialog } from "@/components/shifts/ShiftCloseDialog";
import { ShiftFundingDecisionDialogs } from "@/components/shifts/ShiftFundingDecisionDialogs";
import { ShiftFundingDialog } from "@/components/shifts/ShiftFundingDialog";
import { ShiftInvoicesDialog } from "@/components/shifts/ShiftInvoicesDialog";
import { ShiftRecountDialog } from "@/components/shifts/ShiftRecountDialog";
import { ShiftSurplusSettleDialog } from "@/components/shifts/ShiftSurplusSettleDialog";

export function ShiftsModalsCluster({
  fundingProps,
  fundingDecisionProps,
  closeProps,
  invoicesProps,
  surplusProps,
  recountProps,
}: {
  fundingProps: ComponentProps<typeof ShiftFundingDialog>;
  fundingDecisionProps: ComponentProps<typeof ShiftFundingDecisionDialogs>;
  closeProps: ComponentProps<typeof ShiftCloseDialog>;
  invoicesProps: ComponentProps<typeof ShiftInvoicesDialog>;
  surplusProps: ComponentProps<typeof ShiftSurplusSettleDialog>;
  recountProps: ComponentProps<typeof ShiftRecountDialog>;
}) {
  return (
    <>
      <ShiftFundingDialog {...fundingProps} />
      <ShiftFundingDecisionDialogs {...fundingDecisionProps} />
      <ShiftCloseDialog {...closeProps} />
      <ShiftInvoicesDialog {...invoicesProps} />
      <ShiftSurplusSettleDialog {...surplusProps} />
      <ShiftRecountDialog {...recountProps} />
    </>
  );
}
