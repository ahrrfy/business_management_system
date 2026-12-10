import { Printer, ScanLine } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { fmt } from "@/lib/money";
import { preopenDocumentWindow } from "@/lib/printing/print";
import { WorkflowResetButton } from "@/components/delivery/workflow/workflowScanReset";
import {
  PredictiveConsignmentSearchInput,
  type PredictiveItem,
} from "@/components/delivery/PredictiveConsignmentSearchInput";
import type {
  OpenConsignmentRow,
  SavedCompanyStatementPrint,
  SavedRemittancePrint,
} from "./collectTypesAndHelpers";

export interface CollectScanAndSavedCardsProps {
  branchId: number;
  selectedPartyId: number | null;
  searchReset: number;
  openRows: OpenConsignmentRow[];
  draftBusy: boolean;
  searchDisabled: boolean;
  lastCompanyStatement: SavedCompanyStatementPrint | null;
  printingCompanyStatement: boolean;
  companyPrintMessage: string;
  printSavedCompanyStatement: (
    saved: SavedCompanyStatementPrint,
    into: Window | null,
    reprint: boolean,
  ) => Promise<void>;
  lastRemittance: SavedRemittancePrint | null;
  printingRemittance: boolean;
  remittancePrintMessage: string;
  printSavedRemittance: (
    saved: SavedRemittancePrint,
    into: Window | null,
    reprint: boolean,
  ) => Promise<void>;
  resetLookup: () => void;
  handleSelectPredictiveParcel: (item: PredictiveItem) => Promise<void>;
  handleCollectBarcode: (raw: string) => Promise<void>;
}

export function CollectScanAndSavedCards({
  branchId,
  selectedPartyId,
  searchReset,
  openRows,
  draftBusy,
  searchDisabled,
  lastCompanyStatement,
  printingCompanyStatement,
  companyPrintMessage,
  printSavedCompanyStatement,
  lastRemittance,
  printingRemittance,
  remittancePrintMessage,
  printSavedRemittance,
  resetLookup,
  handleSelectPredictiveParcel,
  handleCollectBarcode,
}: CollectScanAndSavedCardsProps) {
  return (
    <>
      {lastCompanyStatement?.branchId === branchId && (
        <Card className="p-3 space-y-2" role="status">
          <p className="font-medium">
            كشف مثبت: {lastCompanyStatement.receipt.statementNumber} —{" "}
            {lastCompanyStatement.receipt.companyName}
          </p>
          <p className="text-sm">
            {lastCompanyStatement.receipt.remittanceNumber == null
              ? "كشف إثبات دون توريد نقدي."
              : `صافي التوريد ${fmt(lastCompanyStatement.receipt.netRemitted)} د.ع.`}{" "}
            إعادة الطباعة لا تسجل كشفاً أو توريداً جديداً.
          </p>
          <Button
            type="button"
            variant="outline"
            disabled={printingCompanyStatement}
            onClick={() => {
              const into = preopenDocumentWindow("width=380,height=700");
              void printSavedCompanyStatement(lastCompanyStatement, into, true);
            }}
          >
            <Printer className="size-4 me-1" aria-hidden /> إعادة طباعة كشف
            الشركة المثبت
          </Button>
          {companyPrintMessage && (
            <p className="text-sm whitespace-pre-wrap">{companyPrintMessage}</p>
          )}
        </Card>
      )}

      {lastRemittance?.branchId === branchId && (
        <Card className="p-3 space-y-2" role="status">
          <p className="font-medium">
            توريد مثبت: {lastRemittance.receipt.remittanceNumber} —{" "}
            {lastRemittance.partyName}
          </p>
          <p className="text-sm">
            صافي التوريد {fmt(lastRemittance.receipt.netRemitted)} د.ع. إعادة
            الطباعة لا تسجل قبضاً أو توريداً جديداً.
          </p>
          <Button
            type="button"
            variant="outline"
            disabled={printingRemittance}
            onClick={() => {
              const into = preopenDocumentWindow("width=380,height=700");
              void printSavedRemittance(lastRemittance, into, true);
            }}
          >
            <Printer className="size-4 me-1" aria-hidden /> إعادة طباعة سند
            التوريد
          </Button>
          {remittancePrintMessage && (
            <p className="text-sm whitespace-pre-wrap">{remittancePrintMessage}</p>
          )}
        </Card>
      )}

      <div className="rounded-2xl border-2 border-dashed border-primary/40 bg-primary/5 p-4 space-y-3">
        <WorkflowResetButton onReset={resetLookup} disabled={draftBusy} />
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ScanLine className="size-5 text-primary shrink-0" />
            <span className="text-sm font-extrabold text-primary">
              البحث ومسح الباركود لتحصيل العميل أو توريد الجهة
            </span>
          </div>
          <span className="text-xs text-muted-foreground font-mono bg-background/80 px-2 py-0.5 rounded border">
            F2 للتركيز
          </span>
        </div>
        <PredictiveConsignmentSearchInput
          key={searchReset}
          autoFocus
          onClear={resetLookup}
          disabled={searchDisabled}
          onSelect={handleSelectPredictiveParcel}
          onBarcodeEnter={(raw) => void handleCollectBarcode(raw)}
          partyId={selectedPartyId}
          branchId={branchId}
          localCandidates={openRows}
          placeholder="بحث برقم الهاتف، اسم الزبون، رقم الفاتورة أو الإرسالية…"
          className="w-full"
          inputClassName="h-11 text-sm bg-background shadow-xs font-bold"
        />
      </div>
    </>
  );
}
