import { useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { RouterInputs } from "@/lib/trpc";
import { fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import {
  printInvoicePaymentReceipt,
  type InvoicePaymentReceiptData,
} from "@/lib/printing/cashierLifecycleReceipts";
import { hasUnresolvedWorkflowError } from "@/components/delivery/workflow/workflowScanReset";
import type { StatementDecision } from "@/components/delivery/companyStatementQueue";
import type { SelectedCourierShipment } from "@/lib/deliveryOperations";
import {
  runPrintSavedCompanyStatement,
  runPrintSavedRemittance,
  type DeliveryPartyRow,
  type FinancialRetry,
  type PartyObligation,
  type SavedCompanyStatementPrint,
  type SavedRemittancePrint,
} from "./collectTypesAndHelpers";

export interface UseCollectMutationsParams {
  branchId: number;
  shiftId: number | undefined;
  selectedParty: PartyObligation | undefined;
  partyInfo: DeliveryPartyRow | undefined;
  acceptedGroups: MutableRefObject<Set<string>>;
  remittanceRetry: MutableRefObject<FinancialRetry | null>;
  statementRetry: MutableRefObject<FinancialRetry | null>;
  setConfirmationUnresolved: Dispatch<SetStateAction<boolean>>;
  setSelectedCourierShipments: Dispatch<SetStateAction<SelectedCourierShipment[]>>;
  setPendingRemittance: Dispatch<SetStateAction<RouterInputs["delivery"]["recordRemittance"] | null>>;
  setPendingStatement: Dispatch<SetStateAction<RouterInputs["delivery"]["recordCompanyStatement"] | null>>;
  setStatementNumber: Dispatch<SetStateAction<string>>;
  setAppendToStatement: Dispatch<SetStateAction<boolean>>;
  setStatementDeductions: Dispatch<SetStateAction<string>>;
  setStatementNotes: Dispatch<SetStateAction<string>>;
  setSelectedStatementLines: Dispatch<SetStateAction<Record<number, boolean>>>;
  setStatementAmounts: Dispatch<SetStateAction<Record<number, string>>>;
  setClaimSnapshots: Dispatch<SetStateAction<Record<number, string>>>;
  setStatementDecisions: Dispatch<SetStateAction<Record<number, StatementDecision>>>;
  setPendingCompanySelection: Dispatch<
    SetStateAction<{ partyId: number; ids: number[]; groupKey: string } | null>
  >;
  setStatementQueueIds: Dispatch<SetStateAction<number[]>>;
  onRemittanceCommitted?: () => void;
  onCompanyStatementCommitted?: () => void;
  refetchAll: () => void;
}

export function useCollectMutations(p: UseCollectMutationsParams) {
  const utils = trpc.useUtils();
  const staffConfirmPrintContext = useRef<{ data: InvoicePaymentReceiptData; window: Window | null } | null>(null);
  const workflowConfirmPrintContext = useRef<{ data: InvoicePaymentReceiptData; window: Window | null } | null>(null);
  const remittancePrintContext = useRef<{
    partyName: string;
    branchId: number;
    shiftId: number;
    window: Window | null;
  } | null>(null);
  const statementPrintContext = useRef<{
    branchId: number;
    window: Window | null;
    companyName: string;
    deductionsTotal: string;
    notes?: string;
    statementConsignmentCount: number;
  } | null>(null);

  const [lastRemittance, setLastRemittance] = useState<SavedRemittancePrint | null>(null);
  const [printingRemittance, setPrintingRemittance] = useState(false);
  const [remittancePrintMessage, setRemittancePrintMessage] = useState("");
  const [lastCompanyStatement, setLastCompanyStatement] = useState<SavedCompanyStatementPrint | null>(null);
  const [printingCompanyStatement, setPrintingCompanyStatement] = useState(false);
  const [companyPrintMessage, setCompanyPrintMessage] = useState("");

  const printSavedRemittance = (saved: SavedRemittancePrint, into: Window | null, reprint: boolean) =>
    runPrintSavedRemittance({ saved, into, reprint, setPrintingRemittance, setRemittancePrintMessage });
  const printSavedCompanyStatement = (saved: SavedCompanyStatementPrint, into: Window | null, reprint: boolean) =>
    runPrintSavedCompanyStatement({ saved, into, reprint, setPrintingCompanyStatement, setCompanyPrintMessage });

  const reconcileLegacyMut = trpc.delivery.reconcileLegacyCodCharges.useMutation({
    onSuccess: () => {
      notify.ok("تمت إعادة تصنيف الأجور الإضافية وإدراجها في مبلغ التحصيل (COD)");
      p.refetchAll();
      void utils.delivery.invalidate();
    },
    onError: (err: unknown) => {
      notify.err(err, "تعذّرت تسوية الأجور الإضافية السابقة");
    },
  });

  const staffConfirmMut = trpc.delivery.staffConfirm.useMutation({
    onSuccess: () => {
      const ctx = staffConfirmPrintContext.current;
      staffConfirmPrintContext.current = null;
      notify.ok("تم إثبات تسليم الطرد للزبون", "أصبح المبلغ بعهدة المندوب وجاهزاً للتوريد للدرج.");
      if (ctx) {
        void printInvoicePaymentReceipt(ctx.data, { into: ctx.window }).catch(() => {
          try { if (ctx.window && !ctx.window.closed) ctx.window.close(); } catch { /* noop */ }
        });
      }
      p.refetchAll();
      void utils.delivery.invalidate();
    },
    onError: (e) => {
      const win = staffConfirmPrintContext.current?.window;
      staffConfirmPrintContext.current = null;
      try { if (win && !win.closed) win.close(); } catch { /* noop */ }
      notify.err(e, "تعذّر تأكيد التسليم");
    },
  });

  const workflowConfirmMut = trpc.delivery.workflow.confirmDelivery.useMutation({
    onSuccess: () => {
      p.setConfirmationUnresolved(false);
      const ctx = workflowConfirmPrintContext.current;
      workflowConfirmPrintContext.current = null;
      notify.ok("ثبت تسليم الشحنة ومطالبتها الحالية؛ توريد النقد إجراء مستقل");
      if (ctx) {
        void printInvoicePaymentReceipt(ctx.data, { into: ctx.window }).catch(() => {
          try { if (ctx.window && !ctx.window.closed) ctx.window.close(); } catch { /* noop */ }
        });
      }
      p.refetchAll();
      void utils.delivery.invalidate?.();
    },
    onError: (error) => {
      if (hasUnresolvedWorkflowError(error)) p.setConfirmationUnresolved(true);
      const win = workflowConfirmPrintContext.current?.window;
      workflowConfirmPrintContext.current = null;
      try { if (win && !win.closed) win.close(); } catch { /* noop */ }
      p.acceptedGroups.current.clear();
      notify.err(error, "تعذر إثبات التسليم؛ أعد المحاولة بنفس المسح");
    },
  });

  const remitMut = trpc.delivery.recordRemittance.useMutation({
    onSuccess: (r) => {
      const context = remittancePrintContext.current;
      remittancePrintContext.current = null;
      const saved = {
        partyName: context?.partyName ?? p.selectedParty?.name ?? "جهة التوصيل",
        branchId: context?.branchId ?? p.branchId,
        receipt: { ...r, branchId: context?.branchId ?? p.branchId, shiftId: context?.shiftId ?? p.shiftId },
      };
      setLastRemittance(saved);
      notify.ok("تم توريد نقد جهة التوصيل إلى الدرج — " + r.remittanceNumber, "صاف " + fmt(r.netRemitted) + " د.ع");
      void printSavedRemittance(saved, context?.window ?? null, r.idempotentReplay);
      p.setSelectedCourierShipments([]);
      p.setPendingRemittance(null);
      p.acceptedGroups.current.clear();
      p.remittanceRetry.current = null;
      p.onRemittanceCommitted?.();
      p.refetchAll();
      void utils.delivery.invalidate();
    },
    onError: (e) => {
      const win = remittancePrintContext.current?.window;
      remittancePrintContext.current = null;
      try { if (win && !win.closed) win.close(); } catch { /* noop */ }
      const status = e.data?.httpStatus;
      if (status != null && status >= 400 && status < 500 && status !== 408 && status !== 499) p.setPendingRemittance(null);
      notify.err(e, "تحقق من النتيجة؛ عند انقطاع الاتصال أعد إرسال الطلب المحفوظ نفسه");
    },
  });

  const companyStatementMut = trpc.delivery.recordCompanyStatement.useMutation({
    onSuccess: (r) => {
      const context = statementPrintContext.current;
      statementPrintContext.current = null;
      const saved: SavedCompanyStatementPrint = {
        branchId: context?.branchId ?? p.branchId,
        receipt: {
          companyName: context?.companyName ?? p.partyInfo?.name ?? p.selectedParty?.name ?? "شركة التوصيل",
          statementNumber: r.statementNumber,
          remittanceNumber: r.remittanceNumber,
          deliveriesConfirmed: r.deliveriesConfirmed,
          collectedTotal: r.collectedTotal,
          feesTotal: r.feesTotal,
          deductionsTotal: r.feesTotal ?? context?.deductionsTotal,
          netRemitted: r.netRemitted,
          cashRemitted: r.cashRemitted,
          cardRemitted: r.cardRemitted,
          paymentMethod: r.paymentMethod,
          statementConsignmentCount: context?.statementConsignmentCount,
          notes: context?.notes,
        },
      };
      setLastCompanyStatement(saved);
      notify.ok(
        `سُجِّل كشف الشركة ${r.statementNumber}`,
        r.remittanceNumber == null ? "كشف إثبات دون توريد نقدي" : `سند التوريد ${r.remittanceNumber} — صافٍ ${fmt(r.netRemitted)} د.ع`,
      );
      void printSavedCompanyStatement(saved, context?.window ?? null, r.idempotentReplay === true);
      p.acceptedGroups.current.clear();
      p.setStatementNumber("");
      p.setAppendToStatement(false);
      p.setStatementDeductions("");
      p.setStatementNotes("");
      p.setSelectedStatementLines({});
      p.setStatementAmounts({});
      p.setClaimSnapshots({});
      p.setStatementDecisions({});
      p.setPendingCompanySelection(null);
      p.setStatementQueueIds([]);
      p.setPendingStatement(null);
      p.statementRetry.current = null;
      p.onCompanyStatementCommitted?.();
      p.refetchAll();
      void utils.delivery.invalidate();
    },
    onError: (e) => {
      const win = statementPrintContext.current?.window;
      statementPrintContext.current = null;
      try { if (win && !win.closed) win.close(); } catch { /* noop */ }
      const status = e.data?.httpStatus;
      if (status != null && status >= 400 && status < 500 && status !== 408 && status !== 499) p.setPendingStatement(null);
      notify.err(e, "تحقق من نتيجة الكشف؛ عند انقطاع الاتصال أعد إرسال الطلب المحفوظ نفسه");
    },
  });

  return {
    staffConfirmPrintContext, workflowConfirmPrintContext, remittancePrintContext, statementPrintContext,
    lastRemittance, printingRemittance, remittancePrintMessage, printSavedRemittance,
    lastCompanyStatement, printingCompanyStatement, companyPrintMessage, printSavedCompanyStatement,
    reconcileLegacyMut, staffConfirmMut, workflowConfirmMut, remitMut, companyStatementMut,
  };
}
