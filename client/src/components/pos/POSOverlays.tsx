import type { PosColors as C, Receipt, ShiftData } from "./posShared";
import { ReceiptOverlay } from "@/components/pos/ReceiptOverlay";
import { ShiftCloseDialog } from "@/components/pos/ShiftCloseDialog";
import { CashDropDialog } from "@/components/pos/CashDropDialog";
import { CreditApprovalDialog } from "@/components/pos/CreditApprovalDialog";
import type { ManagerApprovalInput } from "@shared/managerApproval";

export interface POSOverlaysProps {
  C: C;
  receipt: Receipt | null;
  onDismissReceipt: () => void;
  onPrintReceipt: () => void;
  onPrintLabel?: () => void;
  shifting: boolean;
  shift: ShiftData | null | undefined;
  branchId: number;
  onCloseShifting: () => void;
  onClosedShifting: () => void;
  me: any;
  branches: any;
  cashDropping: boolean;
  onCloseCashDropping: () => void;
  creditPrompt: string | null;
  customerId?: number | null;
  mgrEmail: string;
  setMgrEmail: (s: string) => void;
  mgrPwd: string;
  setMgrPwd: (s: string) => void;
  isSalePending: boolean;
  onApproveCredit: (approval?: ManagerApprovalInput, creditApprovalId?: number) => void;
  onCancelCredit: () => void;
}

export function POSOverlays({
  C,
  receipt,
  onDismissReceipt,
  onPrintReceipt,
  onPrintLabel,
  shifting,
  shift,
  branchId,
  onCloseShifting,
  onClosedShifting,
  me,
  branches,
  cashDropping,
  onCloseCashDropping,
  creditPrompt,
  customerId,
  mgrEmail,
  setMgrEmail,
  mgrPwd,
  setMgrPwd,
  isSalePending,
  onApproveCredit,
  onCancelCredit,
}: POSOverlaysProps) {
  return (
    <>
      {receipt && (
        <ReceiptOverlay
          C={C}
          receipt={receipt}
          onDismiss={onDismissReceipt}
          onPrint={onPrintReceipt}
          onPrintLabel={onPrintLabel}
        />
      )}
      {shifting && (
        <ShiftCloseDialog
          C={C}
          shift={shift ?? null}
          branchId={branchId}
          onClose={onCloseShifting}
          onClosed={onClosedShifting}
          me={me}
          branches={branches}
        />
      )}
      {cashDropping && shift && (
        <CashDropDialog C={C} shiftId={shift.id} onClose={onCloseCashDropping} />
      )}
      {creditPrompt && (
        <CreditApprovalDialog
          C={C}
          message={creditPrompt}
          mgrEmail={mgrEmail}
          setMgrEmail={setMgrEmail}
          mgrPwd={mgrPwd}
          setMgrPwd={setMgrPwd}
          isPending={isSalePending}
          onApprove={onApproveCredit}
          onCancel={onCancelCredit}
          branchId={branchId}
          customerId={customerId}
          currentUserId={me?.id}
        />
      )}
    </>
  );
}
