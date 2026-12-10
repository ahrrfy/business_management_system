import type { RouterOutputs } from "@/lib/trpc";
import {
  printRemittanceReceiptAsync,
  type RemittanceReceiptData,
} from "@/components/delivery/printRemittanceReceipt";
import {
  printCompanyStatementReceiptAsync,
  type CompanyStatementReceiptData,
} from "@/lib/printing/printCompanyStatementReceipt";
import { errMsg, notify } from "@/lib/notify";
import type { WorkflowScanPreview } from "@shared/deliveryWorkflow";

export type PartyObligation = RouterOutputs["delivery"]["obligations"][number];
export type DeliveryPartyRow = RouterOutputs["delivery"]["listParties"][number];
export type OpenConsignmentRow =
  RouterOutputs["delivery"]["openConsignments"]["rows"][number];
export type PartialCollectionPreview =
  RouterOutputs["delivery"]["workflow"]["previewPartialOutcome"];

export type LegacyCodCandidate = {
  consignmentId: number;
  consignmentNumber?: string | null;
  invoiceNumber?: string | null;
  chargeAmount?: string | number | null;
  amount?: string | number | null;
  shiftId?: number | null;
  shiftStatus?: string | null;
  currentCodAmount?: string | number | null;
  projectedCodAmount?: string | number | null;
};

export type FinancialRetry = { signature: string; key: string };

export type SavedRemittancePrint = {
  partyName: string;
  branchId: number;
  receipt: RemittanceReceiptData;
};

export type SavedCompanyStatementPrint = {
  branchId: number;
  receipt: CompanyStatementReceiptData;
};

export type PendingCustomerCollectionState = {
  preview: WorkflowScanPreview;
  groupKey: string;
  partyName?: string;
};

export interface ReceptionCollectSectionProps {
  onLookupReset?: () => void;
  branchId: number;
  shift: {
    id: number;
    shiftType?: "RETAIL" | "RECEPTION" | "PRINT_SERVICES";
  } | null;
  scannedBarcode?: string | null;
  onBarcodeConsumed?: () => void;
  onNavigateToDispatchBarcode?: (raw: string) => void;
  onNavigateToReturnBarcode?: (raw: string) => void;
  onNavigateToCancelAssignmentBarcode?: (raw: string) => void;
  onNavigateToAftercare?: (context: {
    caseId?: number;
    executionId?: number;
    raw?: string;
  }) => void;
  onOpenCharge?: (chargeId: number) => void;
}

export function financialRetryKey(
  ref: { current: FinancialRetry | null },
  payload: unknown,
): string {
  const signature = JSON.stringify(payload);
  if (ref.current?.signature !== signature) {
    ref.current = { signature, key: crypto.randomUUID() };
  }
  return ref.current!.key;
}

export async function runPrintSavedRemittance(opts: {
  saved: SavedRemittancePrint;
  into: Window | null;
  reprint: boolean;
  setPrintingRemittance: (v: boolean) => void;
  setRemittancePrintMessage: (msg: string) => void;
}): Promise<void> {
  const { saved, into, reprint, setPrintingRemittance, setRemittancePrintMessage } = opts;
  setPrintingRemittance(true);
  setRemittancePrintMessage("");
  try {
    const result = await printRemittanceReceiptAsync(
      saved.partyName,
      {
        ...saved.receipt,
        ...(reprint
          ? {
              copy: {
                kind: "REPRINT" as const,
                reason: "إعادة طباعة سند التوريد المحفوظ",
              },
            }
          : {}),
      },
      { into },
    );
    if (!result.ok) {
      throw new Error(
        "حُجبت نافذة الطباعة؛ اسمح بها ثم استخدم إعادة طباعة السند المحفوظ",
      );
    }
    setRemittancePrintMessage(
      result.via === "browser"
        ? "فتحت معاينة السند المحفوظ للطباعة"
        : "أرسل السند المحفوظ إلى الطابعة",
    );
  } catch (error) {
    setRemittancePrintMessage(
      `التوريد مثبت؛ تعذرت الطباعة فقط. ${errMsg(error)}`,
    );
    notify.err(
      error,
      "التوريد مثبت؛ لا تعِد تسجيله. أعد طباعة السند المحفوظ",
    );
    try {
      if (into && !into.closed) into.close();
    } catch {
      /* Only the failed print window is released. */
    }
  } finally {
    setPrintingRemittance(false);
  }
}

export async function runPrintSavedCompanyStatement(opts: {
  saved: SavedCompanyStatementPrint;
  into: Window | null;
  reprint: boolean;
  setPrintingCompanyStatement: (v: boolean) => void;
  setCompanyPrintMessage: (msg: string) => void;
}): Promise<void> {
  const { saved, into, reprint, setPrintingCompanyStatement, setCompanyPrintMessage } = opts;
  setPrintingCompanyStatement(true);
  setCompanyPrintMessage("");
  try {
    const result = await printCompanyStatementReceiptAsync(
      {
        ...saved.receipt,
        ...(reprint
          ? {
              copy: {
                kind: "REPRINT" as const,
                reason: "إعادة طباعة كشف الشركة المحفوظ",
              },
            }
          : {}),
      },
      { into },
    );
    if (!result.ok) {
      throw new Error(
        "حُجبت نافذة الطباعة؛ اسمح بها ثم أعد طباعة الكشف المحفوظ",
      );
    }
    setCompanyPrintMessage(
      result.via === "browser"
        ? "فتحت معاينة الكشف المحفوظ للطباعة"
        : "أرسل الكشف المحفوظ إلى الطابعة",
    );
  } catch (error) {
    setCompanyPrintMessage(`الكشف مثبت؛ تعذرت الطباعة فقط. ${errMsg(error)}`);
    notify.err(
      error,
      "الكشف مثبت؛ أعد طباعة النسخة المحفوظة ولا تسجل كشفاً جديداً",
    );
    try {
      if (into && !into.closed) into.close();
    } catch {
      /* Release only the failed print preview. */
    }
  } finally {
    setPrintingCompanyStatement(false);
  }
}
