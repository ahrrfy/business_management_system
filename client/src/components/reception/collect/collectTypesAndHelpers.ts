import type { RouterOutputs } from "@/lib/trpc";
import { D } from "@/lib/money";
import { deliverySourceView } from "@shared/deliverySource";
import {
  printRemittanceReceiptAsync,
  type RemittanceReceiptData,
} from "@/components/delivery/printRemittanceReceipt";
import {
  printCompanyStatementReceiptAsync,
  type CompanyStatementLinePrintRow,
  type CompanyStatementReceiptData,
} from "@/lib/printing/printCompanyStatementReceipt";
import { errMsg, notify } from "@/lib/notify";
import {
  effectiveStatementLineShopFee,
  statementEffectiveLineCollected,
  type CompanyStatementQueueCandidate,
  type StatementDecision,
} from "@/components/delivery/companyStatementQueue";
import type { WorkflowScanPreview } from "@shared/deliveryWorkflow";
import type { InboundTenderSelection } from "./DeliveryInboundTenderPicker";

export type PartyObligation = RouterOutputs["delivery"]["obligations"][number];
export type DeliveryPartyRow = RouterOutputs["delivery"]["listParties"][number] & {
  useCommissionForSettlement?: boolean | null;
};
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

export function isStatementRowConfirmable(row: OpenConsignmentRow): boolean {
  if (
    row.returnDeclaredAt != null ||
    row.parcelStatus === "CANCELLED" ||
    row.parcelStatus === "RETURNED"
  ) {
    return false;
  }
  if (row.sourceType === "AFTERCARE_EXECUTION") {
    return (
      row.status === "DISPATCHED" ||
      (row.parcelStatus === "DELIVERED" &&
        !row.feeSettledAt &&
        (D(row.feeWithholdingCash ?? "0").gt(0) ||
          D(row.deliveryFee ?? "0").gt(0)))
    );
  }
  return (
    (row.parcelStatus === "DELIVERED" &&
      (row.moneyStatus === "UNSETTLED" || row.moneyStatus === "PARTIAL")) ||
    ((row.status === "DISPATCHED" || row.status === "PARTIAL") &&
      (row.moneyStatus === "UNSETTLED" ||
        row.moneyStatus === "PARTIAL" ||
        row.moneyStatus === "NOT_APPLICABLE")) ||
    (row.parcelStatus === "DELIVERED" &&
      !row.feeSettledAt &&
      (D(row.feeWithholdingCash ?? "0").gt(0) ||
        (D(row.codAmount ?? "0").isZero() && D(row.deliveryFee ?? "0").gt(0))))
  );
}

export function mergeCollectPartiesWithObligations(
  parties: DeliveryPartyRow[] | undefined,
  obligations: PartyObligation[] | undefined,
  selectedPartyId: number | null,
): DeliveryPartyRow[] {
  const obligationsByPartyId = new Map((obligations ?? []).map((o) => [o.partyId, o]));
  const list = (parties ?? []).filter((p) => {
    const isActive = (p as { isActive?: boolean | null }).isActive !== false;
    return isActive || obligationsByPartyId.has(p.id) || p.id === selectedPartyId;
  });
  const seenIds = new Set(list.map((p) => p.id));
  const extras: DeliveryPartyRow[] = [];
  for (const ob of obligations ?? []) {
    if (seenIds.has(ob.partyId)) continue;
    extras.push({
      id: ob.partyId,
      name: ob.name,
      partyType: ob.partyType,
      branchId: (ob as { branchId?: number | null }).branchId ?? null,
      isActive: false,
      shortfallOwedAmount: ob.shortfallOwedAmount ?? "0.00",
    } as unknown as DeliveryPartyRow);
  }
  return extras.length > 0 ? [...list, ...extras] : list;
}

export function resolveInboundTenderPayloadFields(
  tender: InboundTenderSelection,
  hasPositiveNet = true,
) {
  if (!hasPositiveNet) return {};
  if (tender.mode === "SPLIT" && tender.payments?.length) {
    return { payments: tender.payments };
  }
  if (tender.mode === "CARD") {
    return {
      paymentMethod: "CARD" as const,
      ...(tender.reference ? { reference: tender.reference } : {}),
      ...(tender.externalPaymentAttemptId != null
        ? { externalPaymentAttemptId: tender.externalPaymentAttemptId }
        : {}),
      ...(tender.externalPaymentDeviceId
        ? { externalPaymentDeviceId: tender.externalPaymentDeviceId }
        : {}),
    };
  }
  return { paymentMethod: "CASH" as const };
}

export function buildStatementReceiptPrintLines(
  lines: ReadonlyArray<{ consignmentId: number; collectedAmount: string }>,
  selectedRows: ReadonlyArray<OpenConsignmentRow>,
  decisions: Readonly<Record<number, StatementDecision>> = {},
  partyDefaultFee?: string | number | null,
): CompanyStatementLinePrintRow[] {
  return lines.map((line) => {
    const matched = selectedRows.find((r) => r.id === line.consignmentId);
    const dec = decisions[line.consignmentId];
    const effCod = matched
      ? statementEffectiveLineCollected(
          matched as CompanyStatementQueueCandidate,
          line.collectedAmount,
          dec,
        ).toFixed(2)
      : line.collectedAmount;
    const effFeeD = matched
      ? effectiveStatementLineShopFee(
          matched as CompanyStatementQueueCandidate,
          line.collectedAmount,
          dec,
          partyDefaultFee,
        )
      : D(0);
    return {
      reference:
        (matched ? deliverySourceView(matched).reference : null) ||
        matched?.consignmentNumber ||
        `#${line.consignmentId}`,
      customerName: matched?.customerName ?? matched?.recipientName ?? null,
      codAmount: effCod,
      feeAmount: effFeeD.gt(0) ? effFeeD.toFixed(2) : null,
      isFreeDelivery:
        Boolean((matched as { deliveryFree?: boolean | null } | undefined)?.deliveryFree) ||
        dec?.shortfallResponsibility === "SHIPPING_FEE_ON_SHOP" ||
        (effFeeD.gt(0) &&
          D(effCod).isZero() &&
          matched?.feeCollection !== "COUNTER"),
    };
  });
}

export {
  buildEffectiveStatementPoolingRows,
  canWithholdFeeWithinCapacity,
  computeCompanyStatementSelectionTotals,
  poolBatchFeeWithholding,
  resolveConsignmentFeeQuote,
  type FeeWithholdingCandidate,
} from "@/components/delivery/companyStatementPooling";
