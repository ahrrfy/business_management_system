import { useEffect, useRef, useState } from "react";
import Decimal from "decimal.js";
import { HandCoins, Loader2, Truck } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { AppSelect } from "@/components/ui/AppSelect";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { MoneyInput } from "@/components/form/MoneyInput";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { SplitTenderButton } from "@/components/payments/SplitTenderButton";
import { useSplitTender } from "@/components/payments/useSplitTender";
import { D, fmt, moneyInput, round2 } from "@/lib/money";
import { deliveryFeeFor } from "@shared/governorates";
import { notify } from "@/lib/notify";
import { preopenDocumentWindow } from "@/lib/printing/print";
import { printInvoicePaymentReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { trpc } from "@/lib/trpc";
import { paymentMethodCompact } from "@shared/terms";
import { getDeviceCode } from "@/lib/offline/outbox";
import {
  POS_ENABLED_PAYMENT_METHODS,
  isPosPaymentMethodEnabled,
  posPaymentRejectionMessage,
  type PosEnabledPaymentMethod,
} from "@shared/posPaymentPolicy";
import { summarizeTenderLegs } from "@shared/tenderBreakdown";
import { operationDecision, type OperationUser } from "@shared/operationPermissions";
import { invoiceStatusLabel, isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { invoiceRemaining } from "@shared/predicates/invoiceRemaining";
import { resolvePrintedExtraChargesTotals, type InvoiceExtraChargesSummary } from "@shared/checkoutCharges";
import { financialIntentScopeKey, isDefinitiveIntentRejection, loadFinancialIntent, reserveFinancialIntent, resolveFinancialIntent, type FinancialIntent, type FinancialIntentScope } from "@/lib/persistedFinancialIntent";

type Method = PosEnabledPaymentMethod;
const METHODS: readonly Method[] = POS_ENABLED_PAYMENT_METHODS;
const IN_TRANSIT_CONSIGNMENT_STATUSES = new Set([
  "DISPATCHED",
  "ASSIGNED",
  "ACCEPTED",
  "PICKED_UP",
  "OUT_FOR_DELIVERY",
]);

type PaymentLegCommand = {
  amount: string;
  method: Method;
  reference?: string;
  externalPaymentAttemptId?: number;
  externalPaymentDeviceId?: string;
};

type PaymentCommand = {
  invoiceId: number;
  amount: string;
  method: Method;
  reference?: string;
  clientRequestId: string;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  payments?: PaymentLegCommand[];
  allowInTransitCounter?: boolean;
  includeDeliveryFeeAmount?: string;
  confirmDeliveryNow?: boolean;
};

type PaymentReceiptPayload = Parameters<typeof printInvoicePaymentReceipt>[0] & {
  payments?: Array<{ method: string; amount: string; reference?: string | null }>;
  heldDeliveryFee?: string | null;
};

type PaymentSnapshot = { command: PaymentCommand; receipt: PaymentReceiptPayload };

export interface QuickSalesPaymentDialogProps {
  open: boolean;
  onClose: () => void;
  invoiceId: number;
  invoiceNumber: string;
  customerName?: string | null;
  customerPhone?: string | null;
  remainingAmount: string;
  totalAmount?: string;
  paidAmount?: string;
  branchId: number;
  branchName?: string | null;
  stationChannel?: "SALES" | "RECEPTION";
  consignmentStatus?: string | null;
  consignmentParcelStatus?: string | null;
  courierFee?: string | null;
  courierFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  onSuccess?: () => void;
}

export function resolveInvoiceListPayState(row: {
  status: string;
  total: string | number;
  paidAmount: string | number;
  returnedTotal?: string | number | null;
  consignmentStatus?: string | null;
  consignmentCodAmount?: string | number | null;
  extraUnpaidAmount?: string | number | null;
  extraCharges?: { unpaidAmount?: string | number | null } | null;
}) {
  const isDead = isDeadInvoiceStatus(row.status);
  const codRem =
    !isDead &&
    row.status !== "PAID" &&
    row.consignmentStatus !== "CANCELLED" &&
    row.consignmentStatus !== "DELIVERED"
      ? D(row.consignmentCodAmount ?? "0").clamp(0, Infinity)
      : D(0);
  const goodsRem = isDead
    ? D(0)
    : D(row.total).minus(D(row.paidAmount)).minus(D(row.returnedTotal ?? "0")).clamp(0, Infinity);
  const extraUnpaid =
    row.status === "CANCELLED" || row.status === "SUPERSEDED"
      ? D(0)
      : D(row.extraCharges?.unpaidAmount ?? row.extraUnpaidAmount ?? "0").clamp(0, Infinity);
  const directRem = goodsRem.plus(extraUnpaid);
  const settled = (row.status === "PAID" && !codRem.gt(0) && !extraUnpaid.gt(0)) || (isDead && !extraUnpaid.gt(0));
  const remainingAmount = round2(directRem.gte(codRem) ? directRem : codRem).toFixed(2);
  return { settled, remainingAmount };
}

function resolveDialogInvoiceBalances(doc: {
  total: string | number;
  paidAmount: string | number;
  returnedTotal?: string | number | null;
  status?: string | null;
  paymentMode?: string | null;
  collectCreditOnDelivery?: boolean | null;
  extraCharges?: InvoiceExtraChargesSummary | null;
}) {
  const goodsDead = isDeadInvoiceStatus(doc.status);
  const extraUnpaidD =
    doc.status === "CANCELLED" || doc.status === "SUPERSEDED"
      ? D(0)
      : D(doc.extraCharges?.unpaidAmount ?? "0").clamp(0, Infinity);
  const dead =
    doc.status === "CANCELLED" ||
    doc.status === "SUPERSEDED" ||
    (goodsDead && !extraUnpaidD.gt(0));
  const goodsCurrentD = goodsDead
    ? D(0)
    : round2(D(doc.total).minus(D(doc.returnedTotal ?? "0")).clamp(0, Infinity));
  const goodsRemainingD = goodsDead ? D(0) : round2(invoiceRemaining(doc));
  const resolved = resolvePrintedExtraChargesTotals({
    goodsTotal: doc.total,
    goodsCurrentTotal: goodsCurrentD.toFixed(2),
    goodsPaid: doc.paidAmount,
    goodsRemaining: goodsRemainingD.toFixed(2),
    paymentMode: doc.paymentMode,
    collectCreditOnDelivery: doc.collectCreditOnDelivery,
    isDead: dead,
    extraCharges: doc.extraCharges,
  });
  return {
    total: resolved.hasExtraCharges ? D(resolved.combinedTotal) : D(doc.total),
    paid: resolved.hasExtraCharges ? D(resolved.combinedPaid ?? doc.paidAmount) : D(doc.paidAmount),
    remaining: dead ? D(0) : round2(D(resolved.combinedRemaining)),
  };
}

export function QuickSalesPaymentDialog({
  open,
  onClose,
  invoiceId,
  invoiceNumber,
  customerName,
  customerPhone,
  remainingAmount,
  totalAmount,
  paidAmount,
  branchId,
  branchName,
  stationChannel = "SALES",
  consignmentStatus,
  consignmentParcelStatus,
  courierFee,
  courierFeeCollection,
  onSuccess,
}: QuickSalesPaymentDialogProps) {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery(undefined, { enabled: open });
  const canReadSalesInvoice =
    !me.data?.role || operationDecision(me.data as OperationUser, "sales.get").allowed;
  const invoiceQuery = trpc.sales.get.useQuery(
    { invoiceId: invoiceId ?? 0 },
    { enabled: open && invoiceId > 0 && canReadSalesInvoice },
  );
  const inv = invoiceQuery.data;
  const balances = inv ? resolveDialogInvoiceBalances(inv) : null;
  const total = balances ? balances.total : D(totalAmount || "0");
  const paid = balances ? balances.paid : D(paidAmount || "0");
  const isInvoiceDead = isDeadInvoiceStatus(inv?.status);
  const liveRemaining = balances ? balances.remaining.toFixed(2) : "0.00";
  const effectiveRemaining = inv ? liveRemaining : remainingAmount;

  const invAny = inv as
    | (typeof inv & {
        consignmentStatus?: string | null;
        consignmentParcelStatus?: string | null;
        courierFee?: string | null;
        courierFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
        heldDeliveryFee?: string | null;
        deliveryFee?: string | null;
        deliveryFree?: boolean | null;
        hasDelivery?: boolean | null;
        plannedDeliveryFee?: string | null;
        deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
        deliveryGovernorate?: string | null;
        governorate?: string | null;
        contactPhone?: string | null;
        customerPhone?: string | null;
      })
    | undefined;
  const effConsignmentStatus = invAny?.consignmentStatus ?? consignmentStatus ?? null;
  const effConsignmentParcelStatus =
    invAny?.consignmentParcelStatus ?? consignmentParcelStatus ?? null;
  const isInTransitConsignment =
    !isInvoiceDead &&
    effConsignmentStatus !== "DELIVERED" &&
    effConsignmentParcelStatus !== "DELIVERED" &&
    (IN_TRANSIT_CONSIGNMENT_STATUSES.has(effConsignmentStatus ?? "") ||
      IN_TRANSIT_CONSIGNMENT_STATUSES.has(effConsignmentParcelStatus ?? ""));
  const hasAnyConsignment = Boolean(
    (effConsignmentStatus && !["CANCELLED", "RETURNED"].includes(effConsignmentStatus)) ||
      (effConsignmentParcelStatus && !["CANCELLED", "RETURNED"].includes(effConsignmentParcelStatus)),
  );
  const existingHeldFeeD = round2(D(invAny?.heldDeliveryFee ?? "0"));
  const headerBilledFeeD = round2(D(invAny?.deliveryFee ?? "0"));
  const plannedDeliveryFeeD = round2(D(invAny?.plannedDeliveryFee ?? "0"));
  const outstandingPlannedFeeD =
    Boolean(invAny?.hasDelivery) &&
    invAny?.deliveryFeeCollection === "COUNTER" &&
    plannedDeliveryFeeD.gt(existingHeldFeeD)
      ? round2(plannedDeliveryFeeD.minus(existingHeldFeeD))
      : D(0);
  const isInvFreeDelivery = Boolean(invAny?.deliveryFree);
  const canCollectPreDispatchFee =
    !isInvoiceDead &&
    !hasAnyConsignment &&
    !isInvFreeDelivery &&
    headerBilledFeeD.lte(0) &&
    (existingHeldFeeD.lte(0) || outstandingPlannedFeeD.gt(0));
  const isFeeOnlyCollection =
    D(effectiveRemaining).lte(0) &&
    canCollectPreDispatchFee &&
    outstandingPlannedFeeD.gt(0);
  const effCourierFeeCollection =
    invAny?.courierFeeCollection ?? courierFeeCollection ?? null;
  const effCourierFeeD = round2(D(invAny?.courierFee ?? courierFee ?? "0"));
  const canIncludeCourierFee =
    isInTransitConsignment &&
    effCourierFeeCollection === "COURIER" &&
    effCourierFeeD.gt(0);

  const [amount, setAmount] = useState(effectiveRemaining);
  const [method, setMethod] = useState<Method>("CASH");
  const [reference, setReference] = useState("");
  const [includeDeliveryFee, setIncludeDeliveryFee] = useState(false);
  const [preDispatchFeeInput, setPreDispatchFeeInput] = useState("");
  const [confirmDeliveryNow, setConfirmDeliveryNow] = useState(false);
  const [clientRequestId, setClientRequestId] = useState<string>(() => crypto.randomUUID());
  const intentScope: FinancialIntentScope | null = me.data?.id && branchId > 0 && invoiceId > 0
    ? { companyId: me.data.companyId ?? null, userId: me.data.id, branchId, operation: "SALES_PAYMENT", target: `invoice:${invoiceId}` }
    : null;
  const scopeKey = intentScope ? financialIntentScopeKey(intentScope) : "";
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const [pendingSlot, setPendingSlot] = useState<{ scopeKey: string; intent: FinancialIntent<PaymentSnapshot> } | null>(null);
  const pendingIntent = pendingSlot?.scopeKey === scopeKey ? pendingSlot.intent : null;
  const [loadedScope, setLoadedScope] = useState("");
  const [intentReadError, setIntentReadError] = useState("");
  const sendingRef = useRef(false);
  const activeIntentRef = useRef<{ scope: FinancialIntentScope; intent: FinancialIntent<PaymentSnapshot>; recovery: boolean } | null>(null);
  useEffect(() => {
    if (!open || !intentScope) return;
    let cancelled = false;
    setIntentReadError("");
    void loadFinancialIntent<PaymentSnapshot>(intentScope).then(saved => {
      if (cancelled) return;
      setPendingSlot(saved ? { scopeKey, intent: saved } : null);
      if (saved) {
        setAmount(saved.payload.command.amount);
        if (isPosPaymentMethodEnabled(saved.payload.command.method)) {
          setMethod(saved.payload.command.method);
        }
        setReference(saved.payload.command.reference ?? "");
        setIncludeDeliveryFee(Boolean(saved.payload.command.includeDeliveryFeeAmount));
        if (saved.payload.command.includeDeliveryFeeAmount) {
          setPreDispatchFeeInput(saved.payload.command.includeDeliveryFeeAmount);
        }
        setConfirmDeliveryNow(Boolean(saved.payload.command.confirmDeliveryNow));
        setClientRequestId(saved.id);
      }
      setLoadedScope(scopeKey);
    }).catch(() => {
      if (!cancelled) setIntentReadError("تعذّرت قراءة محاولة الدفع المحفوظة؛ أعد فتح الشاشة دون مسح التخزين المحلي.");
    });
    return () => { cancelled = true; };
  }, [open, scopeKey]);
  const [externalAttempt, setExternalAttempt] = useState<{
    attemptId?: number | null;
    requestId: string;
    deviceId: string;
    fingerprint: string;
    confirmed: boolean;
  } | null>(null);

  const preDispatchFeeD = round2(moneyInput(preDispatchFeeInput).clamp(0, Infinity));
  const addedCourierFeeD = includeDeliveryFee
    ? canIncludeCourierFee
      ? effCourierFeeD
      : canCollectPreDispatchFee
        ? preDispatchFeeD
        : D(0)
    : D(0);

  const canConfirmExternalForStation =
    !me.data?.role ||
    (stationChannel === "RECEPTION"
      ? operationDecision(me.data as OperationUser, "reception.initiateExternalPayment").allowed &&
        operationDecision(me.data as OperationUser, "reception.confirmExternalPayment").allowed
      : operationDecision(me.data as OperationUser, "sales.initiateExternalPayment").allowed &&
        operationDecision(me.data as OperationUser, "sales.confirmExternalPayment").allowed);

  const splitTender = useSplitTender({
    branchId,
    ownerId: me.data?.id,
    sessionKey: `quick-pay:${stationChannel}:${invoiceId}:${clientRequestId}`,
    channel: "SALES_COLLECTION",
    station: stationChannel === "RECEPTION" ? "RECEPTION" : "SALES",
    canConfirm: canConfirmExternalForStation,
    disabled: !open || isInvoiceDead || !!pendingIntent,
    additionalFirstNonCashAmount: addedCourierFeeD.toFixed(2),
  });

  const prevOpenRef = useRef(open);
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setAmount(effectiveRemaining);
      setMethod("CASH");
      setReference("");
      setIncludeDeliveryFee(false);
      setPreDispatchFeeInput("");
      setConfirmDeliveryNow(false);
      setClientRequestId(crypto.randomUUID());
      setExternalAttempt(null);
      splitTender.reset();
    }
    prevOpenRef.current = open;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, effectiveRemaining]);

  useEffect(() => {
    if (!open || pendingIntent || !outstandingPlannedFeeD.gt(0) || !canCollectPreDispatchFee) return;
    setIncludeDeliveryFee(true);
    setPreDispatchFeeInput(outstandingPlannedFeeD.toFixed(2));
  }, [open, pendingIntent, outstandingPlannedFeeD.toFixed(2), canCollectPreDispatchFee]); // eslint-disable-line react-hooks/exhaustive-deps

  const prevRemainingRef = useRef(effectiveRemaining);
  useEffect(() => {
    if (open && !externalAttempt && !pendingIntent && !splitTender.active) {
      if (amount === prevRemainingRef.current) {
        setAmount(effectiveRemaining);
      }
    }
    prevRemainingRef.current = effectiveRemaining;
  }, [open, effectiveRemaining, externalAttempt, amount, pendingIntent, splitTender.active]);

  const trpcAny = trpc as unknown as Record<string, any>;
  const receptionRouter =
    stationChannel === "RECEPTION" && trpcAny.reception ? trpcAny.reception : null;
  const externalRouter = receptionRouter ?? trpc.sales;
  const payMutationTarget = (
    receptionRouter
      ? (receptionRouter.collectInvoice ?? receptionRouter.collectOnInvoice)
      : trpc.sales.pay
  ) as typeof trpc.sales.pay;

  const initiateExternal = externalRouter.initiateExternalPayment.useMutation();
  const confirmExternal = externalRouter.confirmExternalPayment.useMutation();

  const parsedAmount = moneyInput(amount);
  const normalizedPayAmount = round2(parsedAmount).toFixed(2);
  const singleCardChargeAmount = round2(parsedAmount.plus(addedCourierFeeD)).toFixed(2);
  const externalNeeded = !splitTender.active && method !== "CASH" && parsedAmount.plus(addedCourierFeeD).gt(0);
  const externalFingerprint = `SALES_COLLECTION|${branchId}|${method}|${singleCardChargeAmount}|${reference.trim()}`;
  const externalConfirmed =
    !externalNeeded ||
    (externalAttempt?.confirmed === true &&
      externalAttempt.fingerprint === externalFingerprint);

  const remObligationD = round2(D(effectiveRemaining).clamp(0, Infinity));
  const splitTotals = splitTender.totals(remObligationD.toFixed(2));
  const splitSummary = summarizeTenderLegs(splitTender.parts);
  const appliedInvoiceNowD = splitTender.active
    ? splitTotals.applied
    : round2(Decimal.min(parsedAmount.clamp(0, Infinity), remObligationD));
  const invRemAfterD = round2(Decimal.max(0, remObligationD.minus(appliedInvoiceNowD)));
  const feeGoesToCash = splitTender.active ? !splitTender.hasNonCash : method === "CASH";
  const cashIntoDrawerD = splitTender.active
    ? round2(
        Decimal.max(0, D(splitSummary.cashTotal).minus(splitTotals.change)).plus(
          feeGoesToCash ? addedCourierFeeD : D(0),
        ),
      )
    : method === "CASH"
      ? round2(parsedAmount.clamp(0, Infinity).plus(addedCourierFeeD))
      : D(0);
  const cardRecordedD = splitTender.active
    ? round2(D(splitSummary.cardTotal).plus(feeGoesToCash ? D(0) : addedCourierFeeD))
    : method === "CARD"
      ? round2(parsedAmount.clamp(0, Infinity).plus(addedCourierFeeD))
      : D(0);
  const remainingCourierOrInvoiceD = isInTransitConsignment
    ? round2(invRemAfterD.plus(canIncludeCourierFee && !includeDeliveryFee ? effCourierFeeD : D(0)))
    : invRemAfterD;
  const canConfirmDeliveryCheckbox = isInTransitConsignment && invRemAfterD.isZero();

  useEffect(() => {
    if (confirmDeliveryNow && !canConfirmDeliveryCheckbox) {
      setConfirmDeliveryNow(false);
    }
  }, [confirmDeliveryNow, canConfirmDeliveryCheckbox]);

  const payWinRef = useRef<Window | null>(null);
  function closePayWin() {
    try { payWinRef.current?.close(); } catch { /* noop */ }
    payWinRef.current = null;
  }
  function clearDisplayedIntent(scope: FinancialIntentScope, id: string) {
    const key = financialIntentScopeKey(scope);
    setPendingSlot(slot => slot?.scopeKey === key && slot.intent.id === id ? null : slot);
  }
  const pay = payMutationTarget.useMutation({
    onSuccess: async (r: { status?: string; collectedIntoShiftId?: number | null; notice?: string | null }) => {
      const active = activeIntentRef.current;
      const win = payWinRef.current;
      payWinRef.current = null;
      if (!active) { sendingRef.current = false; return; }
      try {
        if (await resolveFinancialIntent(active.scope, active.intent.id)) clearDisplayedIntent(active.scope, active.intent.id);
      } catch {
        notify.err("تم تسجيل الدفعة", "تعذّر إغلاق سجل الاسترداد المحلي؛ احتفظ بالمحاولة الأصلية دون إنشاء دفعة بديلة.");
      }
      if (financialIntentScopeKey(active.scope) !== scopeRef.current) {
        try { win?.close(); } catch { /* noop */ }
        sendingRef.current = false;
        activeIntentRef.current = null;
        return;
      }
      splitTender.reset(true);
      const statusSubtitle = r?.notice
        ? r.notice
        : r?.status
          ? `الحالة الحالية: ${invoiceStatusLabel(r.status)}`
          : undefined;
      notify.ok("تم تسجيل الدفعة بنجاح", statusSubtitle);
      void printInvoicePaymentReceipt(
        active.intent.payload.receipt,
        win ? { into: win } : undefined,
      ).catch(() => notify.err("الدفعة مسجلة", "تعذّرت طباعة الإيصال؛ أعد طباعته من الفاتورة دون دفع جديد."));
      const anyUtils = utils as unknown as Record<string, any>;
      const invalidations: Promise<unknown>[] = [
        utils.sales.get.invalidate({ invoiceId }),
        utils.sales.list.invalidate(),
        utils.sales.listPage.invalidate(),
        utils.sales.listSummary.invalidate(),
      ];
      if (anyUtils.reception?.invoiceQueue?.invalidate) {
        invalidations.push(anyUtils.reception.invoiceQueue.invalidate());
      }
      if (anyUtils.delivery?.invalidate) {
        invalidations.push(anyUtils.delivery.invalidate());
      }
      const refreshed = await Promise.allSettled(invalidations);
      if (refreshed.some(result => result.status === "rejected")) notify.err("الدفعة مسجلة", "تعذّر تحديث بعض القوائم؛ حدّث الصفحة دون إعادة الدفع.");
      sendingRef.current = false;
      activeIntentRef.current = null;
      try { await onSuccess?.(); } catch { /* The payment has already succeeded. */ }
      onClose();
    },
    onError: async (e) => {
      closePayWin();
      const active = activeIntentRef.current;
      // A rejection of a recovery attempt cannot disprove the original commit.
      if (active && !active.recovery && isDefinitiveIntentRejection(e)) {
        try {
          if (await resolveFinancialIntent(active.scope, active.intent.id)) {
            clearDisplayedIntent(active.scope, active.intent.id);
            if (financialIntentScopeKey(active.scope) === scopeRef.current) setClientRequestId(crypto.randomUUID());
          }
        } catch { /* Preserve the unresolved envelope. */ }
      }
      sendingRef.current = false;
      activeIntentRef.current = null;
      notify.err("تعذّر تسجيل الدفعة", e.message);
    },
  });

  const isInvoiceRefreshing = canReadSalesInvoice && (invoiceQuery.isLoading || invoiceQuery.isFetching);
  const isBusy =
    pay.isPending ||
    initiateExternal.isPending ||
    confirmExternal.isPending ||
    splitTender.pendingId != null;
  const hasInFlightAttempt = externalAttempt != null || splitTender.parts.some(p => p.proof != null);
  const cannotClose = isBusy || (hasInFlightAttempt && !pay.isSuccess && !pendingIntent);

  async function submitPaymentCommand(command: PaymentCommand, recovery?: FinancialIntent<PaymentSnapshot>) {
    if (sendingRef.current || !intentScope || loadedScope !== scopeKey || intentReadError) return;
    sendingRef.current = true;
    const capturedScope = intentScope;
    try {
      const remaining = D(effectiveRemaining).minus(D(command.amount));
      const legsForReceipt =
        command.payments && command.payments.length > 0
          ? command.payments.map((leg) => ({
              method: leg.method,
              amount: leg.amount,
              reference: leg.reference ?? null,
            }))
          : [
              {
                method: command.method,
                amount: command.amount,
                reference: command.reference ?? null,
              },
            ];
      const legsSummary = summarizeTenderLegs(legsForReceipt);
      const proposed: FinancialIntent<PaymentSnapshot> = recovery ?? {
        id: command.clientRequestId, createdAt: new Date().toISOString(),
        payload: { command, receipt: {
          invoiceNumber,
          customerName: inv?.customerName ?? customerName ?? null,
          customerPhone: invAny?.customerPhone ?? invAny?.contactPhone ?? customerPhone ?? null,
          invoiceTotal: total.toFixed(2),
          paidBefore: paid.toFixed(2),
          amountPaid: command.amount,
          remainingAfter: (remaining.gt(0) ? remaining : D(0)).toFixed(2),
          paymentMethod: legsSummary.isSplit ? "MIXED" : command.method,
          reference: legsSummary.isSplit
            ? (legsSummary.cardReferences.join("، ") || null)
            : (command.reference ?? null),
          branchName: branchName ?? null,
          cashierName: me.data?.name ?? null,
          payments: legsForReceipt,
          ...(command.includeDeliveryFeeAmount
            ? { heldDeliveryFee: command.includeDeliveryFeeAmount }
            : {}),
        } },
      };
      const saved = await reserveFinancialIntent(capturedScope, proposed);
      if (financialIntentScopeKey(capturedScope) !== scopeRef.current) throw new Error("تغيّرت هوية الجلسة؛ أعد فتح الشاشة بحساب صاحب المحاولة.");
      setPendingSlot({ scopeKey, intent: saved });
      if (saved.id !== proposed.id) {
        closePayWin();
        sendingRef.current = false;
        notify.err("توجد محاولة محفوظة", "استرد نتيجة المحاولة السابقة قبل إنشاء دفعة جديدة.");
        return;
      }
      activeIntentRef.current = { scope: capturedScope, intent: saved, recovery: !!recovery };
      pay.mutate(saved.payload.command as Parameters<typeof pay.mutate>[0]);
    } catch {
      closePayWin();
      sendingRef.current = false;
      notify.err("لم تُرسل دفعة جديدة", "تعذّر حفظ هوية محاولة الدفع؛ تحقق من التخزين المحلي ثم أعد المحاولة.");
    }
  }

  function buildInTransitExtras(remAfterD: ReturnType<typeof D>) {
    return {
      ...(isInTransitConsignment ? { allowInTransitCounter: true } : {}),
      ...(addedCourierFeeD.gt(0)
        ? { includeDeliveryFeeAmount: addedCourierFeeD.toFixed(2) }
        : {}),
      ...(isInTransitConsignment && confirmDeliveryNow && remAfterD.isZero()
        ? { confirmDeliveryNow: true }
        : {}),
    };
  }

  async function confirmExternalPayment() {
    if (!payWinRef.current) payWinRef.current = preopenDocumentWindow();
    let currentLiveRemaining = D(effectiveRemaining);
    if (isInvoiceRefreshing || (canReadSalesInvoice && !inv)) {
      closePayWin();
      notify.err("تحديث الفاتورة", "يرجى الانتظار حتى اكتمال تحميل أحدث بيانات الفاتورة.");
      return;
    }
    if (isInvoiceDead) {
      closePayWin();
      notify.err("فاتورة مقفلة", "لا يمكن تسجيل دفعة على فاتورة ملغاة أو مرتجعة أو مستبدلة.");
      return;
    }
    const trimmedRef = reference.trim();
    if (!trimmedRef) {
      closePayWin();
      notify.err("مرجع العملية مطلوب", "أدخل رقم إشعار جهاز الدفع أو الحوالة أولاً.");
      return;
    }
    if (includeDeliveryFee && canCollectPreDispatchFee && preDispatchFeeD.lte(0)) {
      closePayWin();
      notify.err("أدخل أجرة التوصيل", "أدخل مبلغ أجرة التوصيل المراد قبضها مع الدفعة أو ألغ تحديد الخيار.");
      return;
    }
    if (!parsedAmount.gt(0) && !addedCourierFeeD.gt(0)) {
      closePayWin();
      notify.err("المبلغ مطلوب", "أدخل مبلغ الدفعة قبل تأكيد العملية الخارجية.");
      return;
    }
    if (canReadSalesInvoice) {
      try {
        const fresh = await utils.sales.get.fetch({ invoiceId });
        if (fresh) {
          if (isDeadInvoiceStatus(fresh.status)) {
            closePayWin();
            notify.err("فاتورة مقفلة", "لا يمكن تسجيل دفعة على فاتورة ملغاة أو مرتجعة أو مستبدلة.");
            return;
          }
          currentLiveRemaining = resolveDialogInvoiceBalances(fresh).remaining;
        }
      } catch {
        // الاعتماد على الحالة المحلية إذا تعذّر الاستعلام
      }
    }
    if (currentLiveRemaining.lte(0) && !addedCourierFeeD.gt(0)) {
      closePayWin();
      notify.err("الفاتورة مسددة", "تم سداد كامل رصيد الفاتورة بالفعل.");
      return;
    }
    if (parsedAmount.gt(currentLiveRemaining)) {
      closePayWin();
      notify.err("تجاوز الرصيد المحدث", `الرصيد المتبقي الفعلي هو ${fmt(currentLiveRemaining.toFixed(2))} د.ع.`);
      return;
    }
    try {
      const prior =
        externalAttempt?.fingerprint === externalFingerprint ? externalAttempt : null;
      const deviceId = prior?.deviceId ?? (await getDeviceCode());
      const reqId = prior?.requestId ?? crypto.randomUUID();
      let attemptId = prior?.attemptId ?? null;
      if (attemptId == null) {
        setExternalAttempt({
          attemptId: null,
          requestId: reqId,
          deviceId,
          fingerprint: externalFingerprint,
          confirmed: false,
        });
        const initiated = await (initiateExternal.mutateAsync as (input: {
          branchId: number;
          channel: "SALES_COLLECTION";
          method: "CARD";
          amount: string;
          reference: string;
          requestId: string;
          deviceId: string;
        }) => Promise<{ attemptId: number }>)({
          branchId: Number(branchId),
          channel: "SALES_COLLECTION",
          method: "CARD",
          amount: singleCardChargeAmount,
          reference: trimmedRef,
          requestId: reqId,
          deviceId,
        });
        attemptId = initiated.attemptId;
        setExternalAttempt({
          attemptId,
          requestId: reqId,
          deviceId,
          fingerprint: externalFingerprint,
          confirmed: false,
        });
      }
      await (confirmExternal.mutateAsync as (input: {
        branchId: number;
        channel: "SALES_COLLECTION";
        attemptId: number;
        deviceId: string;
      }) => Promise<unknown>)({
        branchId: Number(branchId),
        channel: "SALES_COLLECTION",
        attemptId,
        deviceId,
      });
      setExternalAttempt({
        attemptId,
        requestId: reqId,
        deviceId,
        fingerprint: externalFingerprint,
        confirmed: true,
      });
      notify.ok("تأكّد الدفع الخارجي", `ثُبّت المرجع ${trimmedRef} وجاري ترحيل الدفعة...`);
      if (!payWinRef.current) payWinRef.current = preopenDocumentWindow();
      const remAfter = round2(Decimal.max(0, currentLiveRemaining.minus(parsedAmount)));
      await submitPaymentCommand({
        invoiceId,
        amount: normalizedPayAmount,
        method,
        reference: trimmedRef,
        clientRequestId,
        externalPaymentAttemptId: attemptId,
        externalPaymentDeviceId: deviceId,
        payments: [
          {
            amount: normalizedPayAmount,
            method,
            reference: trimmedRef,
            externalPaymentAttemptId: attemptId,
            externalPaymentDeviceId: deviceId,
          },
        ],
        ...buildInTransitExtras(remAfter),
      });
    } catch (err) {
      closePayWin();
      notify.err(err instanceof Error ? err.message : "تعذّر تأكيد الدفع الخارجي");
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (sendingRef.current || !intentScope || loadedScope !== scopeKey || intentReadError) return;
    if (pendingIntent) {
      payWinRef.current = preopenDocumentWindow();
      await submitPaymentCommand(pendingIntent.payload.command, pendingIntent);
      return;
    }
    if (isInvoiceRefreshing || (canReadSalesInvoice && !inv)) {
      notify.err("تحديث الفاتورة", "يرجى الانتظار حتى اكتمال تحميل أحدث بيانات الفاتورة.");
      return;
    }
    if (isInvoiceDead) {
      notify.err("فاتورة مقفلة", "لا يمكن تسجيل دفعة على فاتورة ملغاة أو مرتجعة أو مستبدلة.");
      return;
    }
    if (includeDeliveryFee && canCollectPreDispatchFee && preDispatchFeeD.lte(0)) {
      notify.err("أدخل أجرة التوصيل", "أدخل مبلغ أجرة التوصيل المراد قبضها مع الدفعة أو ألغ تحديد الخيار.");
      return;
    }
    if (splitTender.active) {
      const rawLegs = splitTender.paymentsWithReference(remObligationD.toFixed(2));
      if (!rawLegs) {
        notify.err("راجع تقسيم الدفع", splitTender.problem(remObligationD.toFixed(2)) ?? "أكمل تأكيد الدفعات المقسّمة أولاً.");
        return;
      }
      if (!splitTotals.applied.gt(0) && !addedCourierFeeD.gt(0)) {
        notify.err("مبلغ غير صالح", "يجب أن يكون مجموع الدفعات أكبر من صفر.");
        return;
      }
      let remainingChangeToDeduct = splitTotals.change;
      const adjustedLegs: PaymentLegCommand[] = [];
      for (const leg of rawLegs) {
        if (leg.method === "CASH" && remainingChangeToDeduct.gt(0)) {
          const legD = D(leg.amount);
          const deduct = Decimal.min(legD, remainingChangeToDeduct);
          remainingChangeToDeduct = round2(remainingChangeToDeduct.minus(deduct));
          const netCash = round2(legD.minus(deduct));
          if (netCash.gt(0)) {
            adjustedLegs.push({ method: "CASH", amount: netCash.toFixed(2) });
          }
        } else {
          adjustedLegs.push({
            method: leg.method as Method,
            amount: leg.amount,
            ...(leg.reference ? { reference: leg.reference } : {}),
            ...(leg.externalPaymentAttemptId != null
              ? { externalPaymentAttemptId: leg.externalPaymentAttemptId }
              : {}),
            ...(leg.externalPaymentDeviceId
              ? { externalPaymentDeviceId: leg.externalPaymentDeviceId }
              : {}),
          });
        }
      }
      const appliedStr = round2(splitTotals.applied).toFixed(2);
      const remAfter = round2(Decimal.max(0, remObligationD.minus(splitTotals.applied)));
      payWinRef.current = preopenDocumentWindow();
      await submitPaymentCommand({
        invoiceId,
        amount: appliedStr,
        method: adjustedLegs.length === 1 ? adjustedLegs[0]!.method : "CASH",
        clientRequestId,
        payments: adjustedLegs,
        ...buildInTransitExtras(remAfter),
      });
      return;
    }
    if (!isPosPaymentMethodEnabled(method)) {
      notify.err("طريقة دفع معطلة", posPaymentRejectionMessage(method));
      return;
    }
    let amt: ReturnType<typeof D>;
    try {
      amt = D(amount.trim());
    } catch {
      notify.err("مبلغ غير صالح", "أدخل مبلغاً عددياً صالحاً.");
      return;
    }
    if (!amt.gt(0) && !addedCourierFeeD.gt(0)) {
      notify.err("مبلغ غير صالح", "يجب أن يكون مبلغ الدفعة أكبر من صفر.");
      return;
    }
    if (amt.gt(D(effectiveRemaining))) {
      notify.err("تجاوز الرصيد", "مبلغ الدفعة أكبر من الرصيد المتبقي على الفاتورة.");
      return;
    }
    if (isInTransitConsignment && addedCourierFeeD.gt(0) && method === "CASH") {
      notify.err("أجرة التوصيل بالبطاقة", "شمول أجرة التوصيل لصالح المندوب والطرد بالطريق يتطلب الدفع بالبطاقة أو تقسيم الدفع.");
      return;
    }
    if (method !== "CASH") {
      if (!reference.trim()) {
        notify.err("مرجع مفقود", "مرجع عملية الدفع مطلوب للدفع ببطاقة الجهاز.");
        return;
      }
      if (!externalConfirmed) {
        payWinRef.current = preopenDocumentWindow();
        await confirmExternalPayment();
        return;
      }
    }

    const remAfter = round2(Decimal.max(0, remObligationD.minus(parsedAmount)));
    payWinRef.current = preopenDocumentWindow();
    await submitPaymentCommand({
      invoiceId,
      amount: normalizedPayAmount,
      method,
      reference: reference.trim() || undefined,
      clientRequestId,
      externalPaymentAttemptId: method === "CASH" ? null : (externalAttempt?.attemptId ?? null),
      externalPaymentDeviceId: method === "CASH" ? null : (externalAttempt?.deviceId ?? null),
      payments: [
        method === "CASH"
          ? { amount: normalizedPayAmount, method: "CASH" }
          : {
              amount: normalizedPayAmount,
              method,
              ...(reference.trim() ? { reference: reference.trim() } : {}),
              ...(externalAttempt?.attemptId != null
                ? { externalPaymentAttemptId: externalAttempt.attemptId }
                : {}),
              ...(externalAttempt?.deviceId
                ? { externalPaymentDeviceId: externalAttempt.deviceId }
                : {}),
            },
      ],
      ...buildInTransitExtras(remAfter),
    });
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v && !cannotClose) onClose(); }}>
      <DialogContent
        className="sm:max-w-md"
        dir="rtl"
        showCloseButton={!cannotClose}
        onEscapeKeyDown={(e) => { if (cannotClose) e.preventDefault(); }}
        onPointerDownOutside={(e) => { if (cannotClose) e.preventDefault(); }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <HandCoins aria-hidden className="size-5 text-primary" />
            <span>تسديد دفعة مبيعات — {invoiceNumber}</span>
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            تسجيل دفعة قبض سريعة على الفاتورة دون مغادرة الشاشة.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3 py-1">
          <div className="grid grid-cols-2 gap-2 rounded-md border bg-muted/20 p-2.5 text-xs">
            <div>
              <span className="text-muted-foreground block">العميل:</span>
              <span className="font-semibold">{inv?.customerName || customerName || "عميل نقدي"}</span>
            </div>
            <div>
              <span className="text-muted-foreground block">الرصيد المتبقي:</span>
              <span className="font-bold text-money-negative tabular-nums flex items-center gap-1">
                {isInvoiceRefreshing ? <Loader2 className="size-3.5 animate-spin" /> : null}
                <span>{fmt(effectiveRemaining)} د.ع</span>
              </span>
            </div>
            {totalAmount || inv ? (
              <div>
                <span className="text-muted-foreground block">إجمالي الفاتورة:</span>
                <span className="tabular-nums">{fmt(total.toString())} د.ع</span>
              </div>
            ) : null}
            {paidAmount || inv ? (
              <div>
                <span className="text-muted-foreground block">المدفوع سابقاً:</span>
                <span className="text-money-positive tabular-nums">{fmt(paid.toString())} د.ع</span>
              </div>
            ) : null}
          </div>

          {isInvoiceDead && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-sm text-destructive">
            حالة الفاتورة: {invoiceStatusLabel(inv?.status)}. لا يمكن تسجيل دفعة على هذا المستند.
          </p>}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="sales-pay-method" className="text-xs">طريقة القبض</Label>
              <AppSelect
                id="sales-pay-method"
                value={method}
                disabled={cannotClose || isInvoiceDead || !!pendingIntent || splitTender.active}
                onValueChange={(v) => {
                  if (cannotClose) return;
                  const nextMethod = v as Method;
                  setMethod(nextMethod);
                  if (nextMethod === "CASH") setIncludeDeliveryFee(false);
                  setReference("");
                  setExternalAttempt(null);
                }}
              >
                {METHODS.map((m) => (
                  <option key={m} value={m}>
                    {paymentMethodCompact(m)}
                  </option>
                ))}
              </AppSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="sales-pay-amount" className="text-xs">المبلغ المقبوض</Label>
              <MoneyInput
                id="sales-pay-amount"
                value={splitTender.active ? splitTotals.applied.toFixed(2) : amount}
                onChange={setAmount}
                disabled={cannotClose || isInvoiceDead || !!pendingIntent || splitTender.active}
                placeholder="0.00"
                ariaLabel="المبلغ المقبوض"
                className="font-mono text-sm"
              />
            </div>
          </div>

          {!isInvoiceDead && !pendingIntent ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SplitTenderButton
                draft={splitTender}
                due={remObligationD.toFixed(2)}
                disabled={cannotClose || isInvoiceDead || remObligationD.lte(0)}
              />
              {splitTender.active ? (
                <span className="text-xs font-semibold text-muted-foreground">
                  {splitSummary.compactSummaryAr}
                </span>
              ) : null}
            </div>
          ) : null}

          {isInTransitConsignment && !isInvoiceDead && !pendingIntent ? (
            <div
              data-testid="in-transit-delivery-options"
              className="space-y-2 rounded-md border border-primary/25 bg-primary/5 p-2.5 text-xs"
            >
              <div className="flex items-center gap-1.5 font-bold text-primary">
                <Truck aria-hidden className="size-3.5 shrink-0" />
                <span>الطرد قيد التوصيل مع المندوب — يتحدث المطلوب عند الباب فوراً</span>
              </div>
              {canIncludeCourierFee ? (
                <label className="flex cursor-pointer items-center gap-2 font-medium">
                  <input
                    type="checkbox"
                    checked={includeDeliveryFee}
                    disabled={cannotClose}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setIncludeDeliveryFee(next);
                      setExternalAttempt(null);
                      if (next && !splitTender.active && method === "CASH") {
                        setMethod("CARD");
                      }
                    }}
                    className="size-4 rounded-[5px] border-input accent-primary focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
                  />
                  <span>
                    شمل أجرة التوصيل بالبطاقة لصالح المندوب ({fmt(effCourierFeeD.toFixed(2))} د.ع)
                  </span>
                </label>
              ) : null}
              <label
                className={`flex items-center gap-2 font-medium ${
                  canConfirmDeliveryCheckbox ? "cursor-pointer" : "opacity-60"
                }`}
              >
                <input
                  type="checkbox"
                  checked={confirmDeliveryNow && canConfirmDeliveryCheckbox}
                  disabled={cannotClose || !canConfirmDeliveryCheckbox}
                  onChange={(e) => setConfirmDeliveryNow(e.target.checked)}
                  className="size-4 rounded-[5px] border-input accent-primary focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
                />
                <span>
                  تأكيد تسليم الطرد الآن
                  {!canConfirmDeliveryCheckbox ? " (عند سداد الرصيد كاملاً)" : ""}
                </span>
              </label>
            </div>
          ) : canCollectPreDispatchFee && !pendingIntent ? (
            <div
              data-testid="pre-dispatch-delivery-options"
              className="space-y-2 rounded-md border border-primary/25 bg-primary/5 p-2.5 text-xs"
            >
              <label className="flex cursor-pointer items-center gap-2 font-bold text-primary">
                <input
                  type="checkbox"
                  checked={includeDeliveryFee}
                  disabled={cannotClose}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setIncludeDeliveryFee(next);
                    setExternalAttempt(null);
                    if (next && !preDispatchFeeInput.trim()) {
                      if (outstandingPlannedFeeD.gt(0)) {
                        setPreDispatchFeeInput(outstandingPlannedFeeD.toFixed(2));
                      } else if (invAny?.deliveryGovernorate || invAny?.governorate) {
                        const q = deliveryFeeFor((invAny.deliveryGovernorate ?? invAny.governorate)!);
                        if (q > 0) setPreDispatchFeeInput(D(q).toFixed(2));
                      }
                    }
                  }}
                  className="size-4 rounded-[5px] border-input accent-primary focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
                />
                <Truck aria-hidden className="size-3.5 shrink-0" />
                <span>قبض اجرة التوصيل الان مع الدفعة (امانة للمندوب عند الاسناد)</span>
              </label>
              {includeDeliveryFee ? (
                <div className="space-y-1">
                  <MoneyInput
                    value={preDispatchFeeInput}
                    disabled={cannotClose}
                    onChange={(val) => {
                      setPreDispatchFeeInput(val);
                      setExternalAttempt(null);
                    }}
                    placeholder="مثال: 5000"
                    ariaLabel="مبلغ اجرة التوصيل"
                  />
                  <p className="text-xs text-muted-foreground">
                    تقبض الان مع الدفعة وتتعرف عليها نافذة الاسناد تلقائيا بلا مطالبة الزبون مرة ثانية.
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}

          {!splitTender.active && method !== "CASH" && !isInvoiceDead && !pendingIntent ? (
            <div className="rounded-md border bg-card p-2.5 space-y-1.5">
              {addedCourierFeeD.gt(0) ? (
                <p className="text-xs font-bold text-primary">
                  إجمالي السحب على جهاز البطاقة (الفاتورة + أجرة المندوب):{" "}
                  <span dir="ltr" className="tabular-nums">{fmt(singleCardChargeAmount)} د.ع</span>
                </p>
              ) : null}
              <PaymentReferenceField
                value={reference}
                onChange={(val) => {
                  if (cannotClose) return;
                  setReference(val);
                  setExternalAttempt(null);
                }}
                method={method}
                confirmed={externalConfirmed}
                confirming={initiateExternal.isPending || confirmExternal.isPending || isInvoiceRefreshing}
                onConfirm={confirmExternalPayment}
                inputId="sales-quick-pay-reference"
                colors={{
                  border: "var(--border)",
                  muted: "var(--muted)",
                  mutedFg: "var(--muted-foreground)",
                  fg: "var(--foreground)",
                  amber: "var(--sem-warn)",
                  success: "var(--sem-pos)",
                }}
              />
            </div>
          ) : null}

          {!isInvoiceDead ? (
            <p
              data-testid="live-payment-impact-bar"
              className="rounded-md border bg-muted/30 px-2.5 py-2 text-xs font-semibold leading-relaxed tabular-nums"
            >
              يدخل درجك النقدي: <span dir="ltr">{fmt(cashIntoDrawerD.toFixed(2))}</span> د.ع · يُسجَّل على البطاقة:{" "}
              <span dir="ltr">{fmt(cardRecordedD.toFixed(2))}</span> د.ع ·{" "}
              {isInTransitConsignment ? "المتبقي يقبضه المندوب" : "المتبقي على الفاتورة"}:{" "}
              <span dir="ltr">{fmt(remainingCourierOrInvoiceD.toFixed(2))}</span> د.ع
            </p>
          ) : null}

          {intentReadError && <p role="alert" className="text-sm text-destructive">{intentReadError}</p>}
          {pendingIntent && <p role="status" className="text-sm text-muted-foreground">توجد محاولة دفع محفوظة. استرد نتيجتها بالمبلغ والمفتاح الأصليين قبل تسجيل دفعة أخرى.</p>}
          <DialogFooter className="gap-2 sm:gap-0 pt-2 border-t">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onClose}
              disabled={cannotClose}
            >
              إلغاء
            </Button>
            <SubmitButton
              pending={pay.isPending}
              size="sm"
              disabled={
                isBusy ||
                !intentScope ||
                loadedScope !== scopeKey ||
                !!intentReadError ||
                (!pendingIntent &&
                  (isInvoiceRefreshing ||
                    isInvoiceDead ||
                    (canReadSalesInvoice && inv != null && D(liveRemaining).lte(0) && !addedCourierFeeD.gt(0) && !isFeeOnlyCollection) ||
                    (splitTender.active
                      ? splitTender.problem(remObligationD.toFixed(2)) != null || (!splitTotals.applied.gt(0) && !addedCourierFeeD.gt(0))
                      : (!parsedAmount.gt(0) && !addedCourierFeeD.gt(0)) ||
                        (method !== "CASH" && !externalConfirmed))))
              }
            >
              {pendingIntent ? "استرداد محاولة الدفعة السابقة" : "تسجيل وترحيل الدفعة"}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
