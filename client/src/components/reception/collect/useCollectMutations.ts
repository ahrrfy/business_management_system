import Decimal from "decimal.js";
import { useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { RouterInputs } from "@/lib/trpc";
import { D, fmt, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import type { CompanyStatementLinePrintRow } from "@/lib/printing/printCompanyStatementReceipt";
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
    declaredDeductions: string;
    computedFees: string;
    payoutFees: string;
    lines: CompanyStatementLinePrintRow[];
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
      notify.ok("تمت إعادة تصنيف الأجور الإضافية وإدراجها في مبلغ الدفع عند الاستلام");
      p.refetchAll();
      void utils.delivery.invalidate();
    },
    onError: (err: unknown) => {
      notify.err(err, "تعذّرت تسوية الأجور الإضافية السابقة");
    },
  });

  const staffConfirmMut = trpc.delivery.staffConfirm.useMutation({
    onSuccess: () => {
      const win = staffConfirmPrintContext.current?.window;
      staffConfirmPrintContext.current = null;
      try { if (win && !win.closed) win.close(); } catch { /* noop */ }
      notify.ok("تم إثبات تسليم الطرد للزبون", "أصبح المبلغ بعهدة المندوب وجاهزاً لتسليمه للدرج عند التصفية (لم يدخل الدرج نقد الآن).");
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
      const win = workflowConfirmPrintContext.current?.window;
      workflowConfirmPrintContext.current = null;
      try { if (win && !win.closed) win.close(); } catch { /* noop */ }
      notify.ok("ثبت تسليم الشحنة بعهدة المندوب؛ يُطبع وصل القبض الفعلي عند استلام النقد في الدرج");
      p.refetchAll();
      void utils.delivery.invalidate?.();
    },
    onError: (error) => {
      if (hasUnresolvedWorkflowError(error)) p.setConfirmationUnresolved(true);
      const win = workflowConfirmPrintContext.current?.window;
      workflowConfirmPrintContext.current = null;
      try { if (win && !win.closed) win.close(); } catch { /* noop */ }
      p.acceptedGroups.current.clear();
      const errCode = (error as { data?: { code?: string } } | null)?.data?.code;
      if (errCode === "CONFLICT") {
        p.refetchAll();
      }
      notify.err(error, "تعذر إثبات التسليم؛ أعد المسح للحصول على أحدث حالة للشحنة");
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
      const netD = round2(D(r.netRemitted ?? 0));
      const cashD = r.cashRemitted != null ? round2(D(r.cashRemitted)) : r.paymentMethod === "CARD" ? D(0) : netD;
      const cardD = r.cardRemitted != null ? round2(D(r.cardRemitted)) : r.paymentMethod === "CARD" ? netD : D(0);
      const effectiveShiftId = context?.shiftId ?? p.shiftId;
      const isCardOnly = r.paymentMethod === "CARD" || (cardD.gt(0) && !cashD.gt(0));
      const isSplit = r.paymentMethod === "MIXED" || (cashD.gt(0) && cardD.gt(0));
      if (!netD.gt(0)) {
        notify.ok("تم تسجيل سند التوريد — " + r.remittanceNumber, "بلا قبض نقدي (صافي التسوية 0 د.ع)");
      } else if (isCardOnly) {
        notify.ok("تم تسجيل التوريد والتحصيل بالبطاقة — " + r.remittanceNumber, "بطاقة مصرفية " + fmt(netD.toFixed(2)) + " د.ع");
      } else if (isSplit) {
        const cashDest = effectiveShiftId != null ? "دخل الدرج" : "أودع في الخزينة";
        notify.ok("تم تسجيل التوريد المقسّم — " + r.remittanceNumber, `${cashDest} ${fmt(cashD.toFixed(2))} د.ع + بطاقة ${fmt(cardD.toFixed(2))} د.ع`);
      } else if (effectiveShiftId == null) {
        notify.ok("تم تسجيل التوريد إلى الخزينة — " + r.remittanceNumber, "أودع في الخزينة " + fmt(netD.toFixed(2)) + " د.ع");
      } else {
        notify.ok("تم توريد نقد جهة التوصيل إلى الدرج — " + r.remittanceNumber, "صاف " + fmt(r.netRemitted) + " د.ع");
      }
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
      const collectedD = round2(D(r.collectedTotal ?? 0));
      const realFeesD = round2(D(r.feesTotal ?? 0));
      const netD = round2(D(r.netRemitted ?? 0));
      const computedD = context
        ? round2(D(context.computedFees || 0))
        : realFeesD;
      const extraDeductionsD =
        r.deductionsTotal != null
          ? round2(Decimal.max(0, D(r.deductionsTotal)))
          : round2(Decimal.max(0, collectedD.minus(realFeesD).minus(netD)));
      const remainingFeeDueD =
        r.unpaidFeesRemaining != null
          ? round2(Decimal.max(0, D(r.unpaidFeesRemaining)))
          : r.remittanceId == null && r.earnedFeesTotal != null
            ? round2(Decimal.max(0, D(r.earnedFeesTotal)))
            : round2(
                Decimal.max(
                  D(context?.payoutFees ?? 0),
                  Decimal.max(0, computedD.minus(realFeesD)),
                ),
              );
      const saved: SavedCompanyStatementPrint = {
        branchId: context?.branchId ?? p.branchId,
        receipt: {
          companyName: context?.companyName ?? p.partyInfo?.name ?? p.selectedParty?.name ?? "شركة التوصيل",
          statementNumber: r.statementNumber,
          remittanceNumber: r.remittanceNumber,
          deliveriesConfirmed: r.deliveriesConfirmed,
          collectedTotal: r.collectedTotal,
          feesTotal: r.feesTotal,
          extraDeductionsTotal: extraDeductionsD.toFixed(2),
          deductionsTotal: round2(realFeesD.plus(extraDeductionsD)).toFixed(2),
          ...(remainingFeeDueD.gt(0)
            ? { remainingFeeDueToCompany: remainingFeeDueD.toFixed(2) }
            : {}),
          ...((r as { feeTopupPaid?: string | null }).feeTopupPaid &&
          D((r as { feeTopupPaid?: string | null }).feeTopupPaid ?? 0).gt(0)
            ? { feeTopupPaid: round2(D((r as { feeTopupPaid?: string | null }).feeTopupPaid!)).toFixed(2) }
            : {}),
          ...(context?.lines?.length ? { lines: context.lines } : {}),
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
