import { PageHeader } from "@/components/PageHeader";
import { ErrorState } from "@/components/PageState";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { replaceDocumentNotes, splitDocumentNotes } from "@/components/invoice";
import { AutoPrintOnce } from "@/components/AutoPrintOnce";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { AppSelect } from "@/components/ui/AppSelect";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { BarcodeDisplay } from "@/components/BarcodeDisplay";
import { DocumentWhatsAppDialog } from "@/components/DocumentWhatsAppDialog";
import { CopyInline } from "@/components/CopyButton";
import { CopyAsMenu } from "@/lib/copy/CopyAsMenu";
import { formatInvoiceAsWhatsApp } from "@/lib/copy/formatters";
import { buildInvoiceMessage } from "@/lib/whatsapp";
import { fmtDate } from "@/lib/date";
import { confirm } from "@/lib/confirm";
import { printInvoiceA4 } from "@/lib/printing/printTemplates";
import { printWarehouseSlipV2 } from "@/lib/printing/printTemplatesV2";
import { printReceipt } from "@/lib/printing/print";
import { reservePrintWindow, releaseReservedPrintWindow, preopenDocumentWindow } from "@/lib/printing/brand";
import { printInvoicePaymentReceipt, printOrderCancellationReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { useWorkflowDocumentPrinter } from "@/hooks/useWorkflowDocumentPrinter";
import { useInvoiceActionPermissions } from "@/hooks/useInvoiceActionPermissions";
import { beginInvoicePrintAttempt, completeInvoicePrintAttempt, hasPendingFirstInvoicePrint, type InvoicePrintPurpose } from "@/lib/printing/invoicePrintAttempt";
import { invoiceToReceipt } from "@/lib/printing/invoiceReceipt";
import { invoiceToShippingLabel } from "@/lib/printing/invoiceShippingLabel";
import { preopenShippingLabelWindow, printShippingLabel } from "@/lib/printing/shippingLabel";
import { invoiceDetailPrintData } from "@/lib/printing/invoiceDetailPrintData";
import { fetchDigitalReceiptDetails, formatActiveDigitalWhatsAppSuffix, hasAnyDigitalInvoiceLine, isPureDigitalInvoice, mapSaleDetailsToDigitalReceiptDetails, withCreditFallbackOnReceiptSource, withInvoiceDateOnDigitalDetails, type DigitalReceiptDetail } from "@/lib/printing/digitalReceiptLines";
import { D, fmt, round2 } from "@/lib/money";
import { InvoiceCancelCashSourcePicker, InvoiceCancelProvenanceBanner, resolveDefaultCancelMethod, useInvoiceCancelCashSource } from "@/components/invoice/QuickCancelInvoiceDialog";
import { resolvePrintedExtraChargesTotals, type InvoiceExtraChargesSummary } from "@shared/checkoutCharges";
import { isDeadInvoice } from "@shared/predicates";
import { DataTable } from "@/components/data-table/DataTable";
import { trpc } from "@/lib/trpc";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateFinancialQueries } from "@/lib/realtime/financialQueries";
import { variantDisplayName } from "@shared/variantDisplay";
import { InvoiceDigitalCards } from "@/components/digitalCards/InvoiceDigitalCards";
import {
  canSwitchInvoiceDelivery,
  InvoiceDeliveryDialogs,
  InvoiceDeliveryPlanCard,
} from "@/components/delivery/InvoiceDeliverySwitchDialog";
import { FulfillmentSourceActions } from "@/components/fulfillment/FulfillmentSourceActions";
import { CancelDeliveryAssignmentDialog } from "@/components/delivery/CancelDeliveryAssignmentDialog";
import ReverseDeliveryRequestDialog from "@/components/workOrders/ReverseDeliveryRequestDialog";
import { InvoiceCrossLinksBar, canUserReadModule } from "@/components/invoice/InvoiceCrossLinksBar";
import { InvoiceWorkOrderSection, resolveInvoiceDisplayItems } from "@/components/invoice/InvoiceWorkOrderSection";
import { InvoiceMaterialsPanel } from "@/components/invoice/InvoiceMaterialsPanel";
import { InvoiceCostProfitCard } from "@/components/invoice/InvoiceCostProfitCard";
import { InvoicePaymentRailMeta } from "@/components/invoice/InvoicePaymentRailMeta";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useParams, useSearch } from "wouter";
import { ArrowLeftRight, ChevronDown, CreditCard, Download, FileText, FileWarning, Package, Pencil, Printer, RotateCcw, Truck } from "lucide-react";
import { SalesReturnDrawer } from "@/components/invoice/SalesReturnDrawer";
import { downloadOfficialPdf } from "@/lib/exportPdf";
import { notify, notifyPrintFailure } from "@/lib/notify";
import { getDeviceCode } from "@/lib/offline/outbox";
import { ACTION_LABELS } from "@shared/actionLabels";
import { POS_METHODS as METHODS, paymentMethodLabel } from "@/lib/paymentMethod";
import { isPosPaymentMethodEnabled, posPaymentRejectionMessage } from "@shared/posPaymentPolicy";
import { summarizeTenderLegs, type TenderBreakdownLeg } from "@shared/tenderBreakdown";
import { SplitTenderButton } from "@/components/payments/SplitTenderButton";
import { useSplitTender } from "@/components/payments/useSplitTender";
import { NextActionChip } from "@/components/nextAction/NextActionChip";
import { invoiceStatusLabel } from "@shared/invoiceStatus";
import { InvoiceHeaderCard } from "@/components/invoice/InvoiceHeaderCard";
import { InvoiceCorrectionHistoryCard } from "@/components/invoice/InvoiceCorrectionHistoryCard";
import {
  invoiceItemColumns,
  invoicePaymentColumns,
  invoiceReturnColumns,
  type InvoiceItemRow,
  type InvoicePaymentRow,
  type InvoiceReturnRow,
} from "@/components/invoice/InvoiceDetailComponents";

const ENABLED_COLLECTION_METHODS = METHODS.filter((method) => isPosPaymentMethodEnabled(method.v),
);

export default function InvoiceDetail() {
  const params = useParams();
  const search = useSearch();
  const [, navigate] = useLocation();
  const invoiceId = Number(params.id);
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const requestPrint = trpc.invoicePrinting.requestPrint.useMutation();
  const requestReprint = trpc.invoicePrinting.requestReprint.useMutation();
  const inv = trpc.sales.get.useQuery(
    { invoiceId },
    { enabled: Number.isFinite(invoiceId) },
  );
  // الرقم الضريبي للشركة (إعدادات النظام) — يُطبع على الفاتورة بجانب رقم العميل الضريبي إن وُجد.
  const taxSettings = trpc.system.getTaxSettings.useQuery();

  const [payAmount, setPayAmount] = useState("");
  const [payReference, setPayReference] = useState("");
  const [payMethod, setPayMethod] =
    useState<(typeof METHODS)[number]["v"]>("CASH");
  const [externalAttempt, setExternalAttempt] = useState<{
    attemptId: number | null;
    requestId: string;
    deviceId: string;
    fingerprint: string;
    confirmed: boolean;
  } | null>(null);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [confirmInTransitCounter, setConfirmInTransitCounter] = useState(false);
  const [printingReceipt, setPrintingReceipt] = useState(false);
  const [printingShippingLabel, setPrintingShippingLabel] = useState(false);
  const [printingDocument, setPrintingDocument] = useState(false);
  // idempotency: مفتاح ثابت لكل دفعة (يتجدّد بعد النجاح) ⇒ نقرة مزدوجة لا تُسجّل دفعتين.
  const [clientRequestId, setClientRequestId] = useState(() =>
    crypto.randomUUID(),
  );

  // حوار الإلغاء (قرار مالك ١٢/٨): جهة الصرف إلزاميّة + سبب اختياريّ + تأكيد بكتابة رقم الفاتورة.
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelMethod, setCancelMethod] = useState<(typeof METHODS)[number]["v"] | "MIXED">("CASH");
  const [cancelReason, setCancelReason] = useState("تراجع الزبون");
  const [cancelRequestId, setCancelRequestId] = useState(() => crypto.randomUUID());
  const workflowPrinter = useWorkflowDocumentPrinter(inv.data?.branchId);
  const actionPrintWinRef = useRef<Window | null>(null);
  const lastPaySnapRef = useRef<{ amount: string; method: string; reference?: string; payments?: TenderBreakdownLeg[]; invoiceTotal: string; paidBefore: string; remainingAfter: string } | null>(null);

  function resolveInvoiceObligation(doc: {
    total: string | number;
    paidAmount: string | number;
    returnedTotal?: string | number | null;
    status?: string | null;
    paymentMode?: string | null;
    collectCreditOnDelivery?: boolean | null;
    extraCharges?: InvoiceExtraChargesSummary | null;
    hasRemainingExtraCharges?: boolean | null;
  }) {
    const dead =
      doc.status === "CANCELLED" ||
      doc.status === "SUPERSEDED" ||
      (isDeadInvoice(doc.status) && !doc.hasRemainingExtraCharges);
    const goodsDead = isDeadInvoice(doc.status);
    const goodsCurrent = goodsDead ? D(0) : round2(D(doc.total).minus(D(doc.returnedTotal ?? "0")).clamp(0, Infinity));
    const goodsRemaining = goodsDead ? D(0) : round2(goodsCurrent.minus(D(doc.paidAmount)).clamp(0, Infinity));
    const extra = resolvePrintedExtraChargesTotals({
      goodsTotal: doc.total,
      goodsCurrentTotal: goodsCurrent.toFixed(2),
      goodsPaid: doc.paidAmount,
      goodsRemaining: goodsRemaining.toFixed(2),
      paymentMode: doc.paymentMode,
      collectCreditOnDelivery: doc.collectCreditOnDelivery,
      isDead: dead,
      extraCharges: doc.extraCharges,
    });
    return {
      goodsRemaining,
      remaining: dead ? D(0) : round2(D(extra.combinedRemaining)),
      combinedTotal: extra.combinedTotal,
      combinedPaid: extra.combinedPaid ?? String(doc.paidAmount),
      hasExtraCharges: extra.hasExtraCharges,
    };
  }

  // Default the payment amount to remaining balance once data loads.
  useEffect(() => {
    if (!inv.data) return;
    const { remaining } = resolveInvoiceObligation(inv.data);
    setPayAmount(remaining.gt(0) ? remaining.toFixed(2) : "");
    setCancelMethod(
      resolveDefaultCancelMethod(
        inv.data.paymentMethod,
        (inv.data as { refundableByMethod?: Record<string, string> }).refundableByMethod,
      ),
    );
  }, [inv.data]);

  const pay = trpc.sales.pay.useMutation({
    onSuccess: async (r) => {
      const win = actionPrintWinRef.current; actionPrintWinRef.current = null; const snap = lastPaySnapRef.current; lastPaySnapRef.current = null;
      splitTender.reset(true);
      if (inv.data && snap) void printInvoicePaymentReceipt({ receiptNumber: (r as { receiptNumber?: string | null }).receiptNumber ?? null, invoiceNumber: inv.data.invoiceNumber, customerName: inv.data.customerName, customerPhone: inv.data.customerPhone, invoiceTotal: snap.invoiceTotal, paidBefore: snap.paidBefore, amountPaid: snap.amount, remainingAfter: snap.remainingAfter, paymentMethod: snap.method, reference: snap.reference, payments: snap.payments, cashierName: me.data?.name ?? null }, { into: win }).catch(notifyPrintFailure);
      else { try { win?.close(); } catch { /* noop */ } }
      setDone(`تم تسجيل الدفعة. الحالة: ${invoiceStatusLabel(r.status)}. ${"notice" in r ? r.notice : ""}`); setError("");
      await Promise.all([utils.sales.get.invalidate({ invoiceId }), utils.sales.list.invalidate()]);
      setClientRequestId(crypto.randomUUID()); setExternalAttempt(null); setPayReference("");
    },
    onError: (e) => { try { actionPrintWinRef.current?.close(); } catch { /* noop */ } actionPrintWinRef.current = null; lastPaySnapRef.current = null; setError(e.message); setDone(""); },
  });

  const initiateExternal = trpc.sales.initiateExternalPayment.useMutation();
  const confirmExternal = trpc.sales.confirmExternalPayment.useMutation();

  const cancel = trpc.sales.cancel.useMutation({
    onSuccess: async (r) => {
      setDone(
        r.mode === "EXECUTED"
          ? Number(r.pendingRefundAmount ?? 0) > 0
            ? `تم إلغاء الفاتورة وإنشاء طلب صرف ${Number(r.pendingRefundAmount).toLocaleString("ar-IQ-u-nu-latn")} د.ع${r.refundVoucherNumber ? ` برقم ${r.refundVoucherNumber}` : ""}.`
            : Number(r.refundAmount ?? 0) > 0
              ? `تم إلغاء الفاتورة ورد ${Number(r.refundAmount).toLocaleString("ar-IQ-u-nu-latn")} د.ع ضمن صلاحية الوردية.`
              : "تم إلغاء الفاتورة وتسوية آثارها بلا صرف نقد."
          : `أُرسل طلب الإلغاء #${r.requestId} للاعتماد — لم يتغير المخزون أو المال بعد.`,
      );
      const win = actionPrintWinRef.current; actionPrintWinRef.current = null;
      if (r.mode === "EXECUTED" && inv.data) {
        const origTotal = round2(D(inv.data.total ?? "0").plus(D(inv.data.extraCharges?.total ?? "0"))).toFixed(2);
        void printOrderCancellationReceipt({ documentNumber: inv.data.invoiceNumber, orderKind: "INVOICE", customerName: inv.data.customerName, customerPhone: inv.data.customerPhone, originalTotal: origTotal, refundedAmount: r.refundAmount ?? "0", pendingRefundAmount: r.pendingRefundAmount ?? "0", pendingRefundRef: r.refundVoucherNumber ?? null, refundMethod: cancelMethod, refundCashBucket: (r as { refundCashBucket?: string | null }).refundCashBucket ?? null, refundShiftId: (r as { refundShiftId?: number | null }).refundShiftId ?? null, refundShiftUserName: (r as { refundShiftUserName?: string | null }).refundShiftUserName ?? null, reason: cancelReason, cashierName: me.data?.name ?? null }, { into: win }).catch(notifyPrintFailure);
      }
      else { try { win?.close(); } catch { /* noop */ } }
      setError(""); setCancelOpen(false); setCancelReason("");
      await Promise.all(
        r.mode === "EXECUTED"
          ? [
              utils.sales.get.invalidate({ invoiceId }),
              invalidateFinancialQueries(queryClient, inv.data?.branchId),
            ]
          : [utils.salesControl.list.invalidate()],
      );
      setCancelRequestId(crypto.randomUUID());
    },
    onError: (e) => { try { actionPrintWinRef.current?.close(); } catch { /* noop */ } actionPrintWinRef.current = null; setError(e.message); setDone(""); },
  });

  const cancelUnpaidCod = trpc.sales.cancelUnpaidCod.useMutation({
    onSuccess: async () => {
      const win = actionPrintWinRef.current; actionPrintWinRef.current = null;
      if (inv.data) {
        const origTotal = round2(D(inv.data.total ?? "0").plus(D(inv.data.extraCharges?.total ?? "0"))).toFixed(2);
        void printOrderCancellationReceipt({ documentNumber: inv.data.invoiceNumber, orderKind: "INVOICE", customerName: inv.data.customerName, customerPhone: inv.data.customerPhone, originalTotal: origTotal, refundedAmount: "0", reason: cancelReason, cashierName: me.data?.name ?? null }, { into: win }).catch(notifyPrintFailure);
      }
      setDone("تم إلغاء فاتورة الدفع عند الاستلام وتسوية آثارها بلا صرف نقدي.");
      setError(""); setCancelOpen(false); setCancelReason("");
      await Promise.all([utils.sales.get.invalidate({ invoiceId }), invalidateFinancialQueries(queryClient, inv.data?.branchId)]);
      setCancelRequestId(crypto.randomUUID());
    },
    onError: (e) => { try { actionPrintWinRef.current?.close(); } catch { /* noop */ } actionPrintWinRef.current = null; setError(e.message); setDone(""); },
  });

  // #28 (تدقيق التثبيت): تسجيل الدفعة = salesCashierProcedure(["cashier","manager"],"sales","FULL").
  // نُخفي لوحة «تسديد دفعة» عمّن يرفضه الخادم (محاسب/مدقّق/مندوب: sales=READ) بدل عرض نموذج يفشل
  // بـ403 — بنفس دالة الخادم moduleAccessAllowed (لا قائمة أدوار حرفية) ⇒ لا تباعُد.
  const me = trpc.auth.me.useQuery();
  const { canFirstPrint, canReprint, canOpenStatement, canOpenVouchers, canCorrectInvoice, canReadCorrectionHistory, canLookupFullCorrection, canFullReissue, canRecordPayment, canInitiatePayment, canConfirmPayment, canReadDigital, canReadDigitalSaleDetails, canCancelInvoice, canCancelUnpaidCodInvoice, canDispatch, canCancelAssignment, canReverseWorkOrder, canRequestDueDateChange, canReturnInvoice, canDownloadPdf } = useInvoiceActionPermissions(me.data);
  const splitTender = useSplitTender({ branchId: inv.data?.branchId, ownerId: me.data?.id, sessionKey: `invoice-detail:${invoiceId}:${clientRequestId}`, channel: "SALES_COLLECTION", canConfirm: Boolean(canInitiatePayment && canConfirmPayment), disabled: !inv.data?.branchId || !canRecordPayment });
  const cancelData = inv.data;
  const cancelByMethod = (cancelData as { refundableByMethod?: Record<string, string> } | undefined)?.refundableByMethod ?? {};
  const cancelPaidRefundable = round2(D(cancelData?.refundablePaidAmount ?? "0"));
  const involvesCashCancel = cancelPaidRefundable.gt(0) && (cancelMethod === "CASH" || (cancelMethod === "MIXED" && D(cancelByMethod.CASH ?? "0").gt(0)));
  const cancelCash = useInvoiceCancelCashSource({
    open: cancelOpen,
    invoiceId: Number.isFinite(invoiceId) ? invoiceId : null,
    userId: me.data?.id,
    userRole: me.data?.role,
    isOwner: me.data?.isOwner,
    involvesCash: involvesCashCancel,
    useLimitedCancellation: Boolean(!canCancelInvoice && canCancelUnpaidCodInvoice && cancelData?.unpaidCodCancellationEligible),
  });
  const [returnDrawerMode, setReturnDrawerMode] = useState<"FULL" | "PARTIAL" | null>(null);
  const canRetryA4 = canReprint || (canFirstPrint && hasPendingFirstInvoicePrint(me.data?.id, invoiceId, "A4"));
  const canRetryThermal = canReprint || (canFirstPrint && hasPendingFirstInvoicePrint(me.data?.id, invoiceId, "THERMAL"));
  async function authorizePrintAttempt(purpose: InvoicePrintPurpose, reprint = true) {
    if (!me.data) throw new Error("تعذّر التحقق من حساب الطباعة؛ أعد تسجيل الدخول.");
    const attempt = beginInvoicePrintAttempt(me.data.id, invoiceId, purpose, reprint, canFirstPrint);
    await (attempt.mode === "PRINT" ? requestPrint : requestReprint).mutateAsync({ invoiceId, requestId: attempt.requestId, purpose });
    return attempt;
  }
  const printBusy = printingReceipt || printingShippingLabel || printingDocument;
  // ٢٤/٨ (Codex P2 على PR #744): بوّابتان للروابط المُضافة حديثاً — كلاهما لأدوارٍ فعلاً تستطيع فتح الوجهة.
  const corrections = trpc.sales.correctionHistory.useQuery(
    { invoiceId },
    { enabled: Number.isFinite(invoiceId) && canReadCorrectionHistory, retry: false },
  );
  const fullCorrectionEligibility = trpc.sales.lookupForCorrection.useQuery(
    { invoiceNumber: inv.data?.invoiceNumber ?? "" },
    {
      enabled: canLookupFullCorrection && Boolean(inv.data?.invoiceNumber),
      retry: false,
    },
  );
  const [correctionOpen, setCorrectionOpen] = useState(false);
  const [correctionNotes, setCorrectionNotes] = useState("");
  const [correctionDueDate, setCorrectionDueDate] = useState("");
  const [correctionReason, setCorrectionReason] = useState("");
  const [correctionRequestKey, setCorrectionRequestKey] = useState(() => crypto.randomUUID());
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [cancelDeliveryOpen, setCancelDeliveryOpen] = useState(false);
  const correctInvoice = trpc.sales.correct.useMutation();
  const requestDueDateChange = trpc.salesControl.requestDueDateChange.useMutation();

  // ش١٠: لقطات الكروت الرقمية للفاتورة — بدونها تفقد **إعادة** الطباعة مراجع الكروت وبيانات
  // الطالب التي طُبعت أوّل مرّة (الإيصال الأصلي يأخذها من ردّ `finalize`). محجوبة خلف صلاحية
  // الوحدة بنفس دالة الخادم فلا يُطلق مَن لا يملكها نداءً يعود بـ403.
  const digitalCardsSectionRef = useRef<HTMLDivElement | null>(null);
  const digitalPrint = trpc.digitalCards.sales.printDetails.useQuery({ invoiceId }, { enabled: Number.isFinite(invoiceId) && canReadDigital, retry: false });
  const digitalSaleFallback = trpc.digitalCards.sales.saleDetails.useQuery({ invoiceId }, { enabled: Number.isFinite(invoiceId) && !canReadDigital && canReadDigitalSaleDetails, retry: false });

  useEffect(() => {
    if (!inv.data || typeof window === "undefined" || window.location.hash !== "#invoice-digital-cards-section") return;
    const timer = setTimeout(() => digitalCardsSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
    return () => clearTimeout(timer);
  }, [inv.data, digitalPrint.data, digitalSaleFallback.data]);

  if (inv.isLoading) return <div className="p-10 text-center text-muted-foreground">{ACTION_LABELS.loading}</div>;
  if (inv.isError) return <ErrorState message={`تعذّر تحميل الفاتورة: ${inv.error.message}`} onRetry={() => void inv.refetch()} />;
  if (!inv.data) return <div className="p-10 text-center text-muted-foreground">الفاتورة غير موجودة.</div>;
  const data = inv.data;
  const currentDigitalPrintDetails = digitalPrint.data
    ? withInvoiceDateOnDigitalDetails(digitalPrint.data, data.invoiceDate)
    : mapSaleDetailsToDigitalReceiptDetails(digitalSaleFallback.data, data.invoiceDate);
  const allLinesDigital = isPureDigitalInvoice(data, currentDigitalPrintDetails);
  const hasDigitalLines = hasAnyDigitalInvoiceLine(data, currentDigitalPrintDetails);
  const canPrintShippingLabel = !allLinesDigital && !["CANCELLED", "RETURNED", "SUPERSEDED"].includes(data.status) && !["DELIVERED", "CANCELLED"].includes(data.onlineOrderStatus ?? "");
  const { goodsRemaining, remaining, combinedTotal, combinedPaid, hasExtraCharges } = resolveInvoiceObligation(data);
  const normalizedPayAmount = round2(D(payAmount || "0")).toFixed(2);
  const externalNeeded = payMethod !== "CASH" && D(payAmount || "0").gt(0);
  const externalFingerprint = `SALES_COLLECTION|${data.branchId}|${payMethod}|${normalizedPayAmount}|${payReference.trim()}`;
  const externalConfirmed =
    !externalNeeded ||
    (externalAttempt?.confirmed === true &&
      externalAttempt.fingerprint === externalFingerprint);
  const canPay = (!isDeadInvoice(data.status) || (data.status === "RETURNED" && D(data.extraCharges?.unpaidAmount ?? "0").gt(0))) && remaining.gt(0);
  // الإلغاء صار طلباً صفري الأثر؛ موظف sales=FULL يطلب، ومديرٌ مستقل يعتمد وينفّذ.
  const canDispatchInvoice =
    !allLinesDigital &&
    canDispatch &&
    (!data.consignmentNumber ||
      data.consignmentStatus === "CANCELLED" ||
      data.consignmentStatus === "RETURNED") &&
    data.status !== "CANCELLED" &&
    data.status !== "RETURNED" &&
    data.status !== "SUPERSEDED" &&
    data.sourceType !== "ONLINE";
  const canSwitchDelivery = !allLinesDigital && canSwitchInvoiceDelivery(me.data, data);
  const canCancelDelivery =
    canCancelAssignment &&
    data.consignmentId != null &&
    (data.consignmentParcelStatus === "ASSIGNED" ||
      data.consignmentParcelStatus === "ACCEPTED" ||
      data.consignmentParcelStatus === "OUT_FOR_DELIVERY" ||
      data.consignmentParcelStatus === "FAILED");
  const isInTransitConsignment =
    data.consignmentId != null &&
    ["ASSIGNED", "ACCEPTED", "DISPATCHED", "OUT_FOR_DELIVERY", "FAILED"].includes(
      String(data.consignmentParcelStatus ?? data.consignmentStatus ?? ""),
    );
  // Active COD is reconciled by the same cancellation transaction. Terminal
  // write-offs/returned parcels keep their dedicated delivery workflow.
  const deliveryCancellationBlockReason = data.consignmentId == null ? null
    : data.consignmentStatus === "DELIVERED" || data.consignmentStatus === "PARTIAL" || data.consignmentParcelStatus === "DELIVERED"
      ? "الطرد مُسلّم؛ سجّل عودته من مسار المرتجعات قبل إعادة البضاعة إلى المخزون."
      : data.consignmentStatus === "WRITTEN_OFF" || data.consignmentStatus === "RETURNED"
        ? "للإرسالية عكس أو شطب سابق؛ راجع مستند التوصيل قبل إلغاء الفاتورة." : null;
  const hasRemainingExtraCharges = Boolean((data as { hasRemainingExtraCharges?: boolean }).hasRemainingExtraCharges);
  // Backend `cancelSaleInTx` (`server/services/sale/cancel.ts`) guards `goodsAlreadyFullyReturned`:
  // on a `RETURNED` invoice with unreturned extra charges, it skips merchandise reversal and cancels/refunds ONLY the remaining extra charges.
  const isCancellable =
    !hasDigitalLines &&
    data.status !== "CANCELLED" &&
    (data.status !== "RETURNED" || hasRemainingExtraCharges) &&
    data.status !== "SUPERSEDED" &&
    data.sourceType !== "WORKORDER" &&
    deliveryCancellationBlockReason == null;
  /** فاتورة أمر الشغل الحيّة لا تمرّ بإلغاء البيع أو مرتجعه العام؛ مخرجها طلب عكس محكوم. */
  /** مُعرّف أمر الشغل مشتقٌّ من `sourceId` (`WO-{id}` القديم أو النسخة `WO-{id}:R{n}`). */
  const linkedWorkOrderId = (() => {
    const m = /^WO-(\d+)(?::R\d+)?$/.exec(String(data.sourceId ?? ""));
    return m ? Number(m[1]) : null;
  })();
  const canReverseWorkOrderInvoice =
    data.sourceType === "WORKORDER" &&
    data.status !== "CANCELLED" &&
    data.status !== "RETURNED" &&
    data.status !== "SUPERSEDED" &&
    canReverseWorkOrder;
  const paidAmountForRefund = round2(D(data.refundablePaidAmount ?? "0"));
  const useLimitedCancellation = !canCancelInvoice && canCancelUnpaidCodInvoice && data.unpaidCodCancellationEligible;
  const canCancelCurrentInvoice = canCancelInvoice || useLimitedCancellation;
  const cancellationPending = cancel.isPending || cancelUnpaidCod.isPending;
  const refundableByMethod = cancelByMethod;
  const isMixedRefundable =
    data.paymentMethod === "MIXED" || Object.keys(refundableByMethod).filter((k) => D(refundableByMethod[k] ?? "0").gt(0)).length > 1;
  // مرجع جهاز الدفع إلزاميّ لِـCARD وحدها (تفرضه الخدمة) — ومقصورٌ على حالة وجود استردادٍ فعليّ
  // كي لا يحجب فاتورةً بلا استرداد بسبب طريقةٍ متبقّية من فتحةٍ سابقة للحوار.
  const needsCardReference =
    paidAmountForRefund.gt(0) &&
    (cancelMethod === "CARD" ||
      (cancelMethod === "MIXED" && D(refundableByMethod.CARD ?? "0").gt(0)));
  const hasDiscount = D(data.discountAmount ?? "0").gt(0);
  const hasTax = D(data.taxAmount ?? "0").gt(0);
  // «تصحيح كامل» (عكس وإعادة إصدار، 0168) — أضيق من «تعديل البيانات»: يُقصَر على فاتورة بيعٍ
  // حيّة بلا مرتجعات ولا توصيلٍ نشط ولا أمر شغل (الخادم يرفض البقية برسالةٍ واضحة؛ هذا فلترٌ
  // بصريّ يمنع رحلةً تنتهي برفض). المُصحَّحة سابقاً (SUPERSEDED) والملغاة مستبعَدتان.
  // ⭐ قرار المالك (١٧/٨/٢٦): رُفع شرط `paidAmount == 0`. كان مرآةً لحظر الخادم، وأثرُه أنّ
  //    **كل فاتورة استقبالٍ عليها عربون لا يظهر لها زرّ تصحيحٍ إطلاقاً** — وهو جوهر الشكوى.
  //    الآن المقبوض يُنقل للمصحّحة كما هو، والفرق الزائد يُردّ نقداً أو يُرصَّد (correct.ts خطوة ⑨).
  const canFullCorrect = !hasDigitalLines && canFullReissue && fullCorrectionEligibility.data?.canCorrect === true;

  function openCorrection() {
    setCorrectionNotes(splitDocumentNotes(data.notes).notes);
    setCorrectionDueDate(data.dueDate ? String(data.dueDate).slice(0, 10) : "");
    setCorrectionReason("");
    setCorrectionRequestKey(crypto.randomUUID());
    setCorrectionOpen(true);
  }

  async function submitCorrection() {
    const recomposedNotes = replaceDocumentNotes(data.notes, correctionNotes);
    const nextNotes = recomposedNotes || null;
    const currentNotes = (data.notes ?? "").trim() || null;
    const nextDueDate = correctionDueDate || null;
    const currentDueDate = data.dueDate ? String(data.dueDate).slice(0, 10) : null;
    const notesChanged = nextNotes !== currentNotes;
    const dueDateChanged = nextDueDate !== currentDueDate;
    if (!notesChanged && !dueDateChanged) {
      notify.err("لا يوجد تغيير", "عدّل الملاحظات أو تاريخ الاستحقاق أولاً.");
      return;
    }

    let notesSaved = false;
    try {
      // الملاحظات غير مالية وتُحفظ مباشرة أولاً، كي تلتقط بصمة طلب التاريخ
      // الرأس النهائي ولا يصبح الطلب STALE بسبب هذا التعديل نفسه.
      if (notesChanged) {
        await correctInvoice.mutateAsync({
          invoiceId,
          notes: recomposedNotes,
          reason: correctionReason,
        });
        notesSaved = true;
      }
      let dueDateRequestId: number | null = null;
      if (dueDateChanged) {
        const requested = await requestDueDateChange.mutateAsync({
          requestKey: correctionRequestKey,
          invoiceId,
          dueDate: nextDueDate,
          reason: correctionReason,
        });
        dueDateRequestId = Number(requested.id);
      }
      setCorrectionOpen(false);
      setCorrectionReason("");
      setCorrectionRequestKey(crypto.randomUUID());
      if (dueDateRequestId != null) {
        notify.ok(
          notesSaved ? "حُفظت الملاحظات وأُرسل الطلب" : "أُرسل طلب تغيير الاستحقاق",
          `الطلب #${dueDateRequestId} صفري الأثر؛ يتغير التاريخ بعد اعتماد مدير مستقل فقط.`,
        );
      } else {
        notify.ok("حُفظت الملاحظات", "سُجل التعديل غير المالي باسمك.");
      }
      await Promise.all([
        utils.sales.get.invalidate({ invoiceId }),
        utils.sales.list.invalidate(),
        utils.sales.listPage.invalidate(),
        utils.sales.listSummary.invalidate(),
        utils.sales.correctionHistory.invalidate({ invoiceId }),
        utils.salesControl.list.invalidate(),
      ]);
    } catch (error) {
      if (notesSaved) {
        const detail = error instanceof Error ? error.message : "تعذّر إرسال طلب تاريخ الاستحقاق";
        notify.err("حُفظت الملاحظات فقط", `${detail}. أعد إرسال طلب التاريخ؛ لم يتغير تاريخ الاستحقاق.`);
      } else {
        notify.err(error);
      }
    }
  }

  const resolveDigitalDetailsForPrint = async (): Promise<DigitalReceiptDetail[]> =>
    currentDigitalPrintDetails.length > 0
      ? currentDigitalPrintDetails
      : fetchDigitalReceiptDetails(utils.digitalCards.sales, { invoiceId, invoiceDate: data.invoiceDate, canReadDigital, canReadDigitalSaleDetails });

  async function reprintThermal() {
    if (printBusy || !canRetryThermal) return;
    reservePrintWindow();
    setPrintingReceipt(true);
    try {
      const attempt = await authorizePrintAttempt("THERMAL");
      const digitalForPrint = await resolveDigitalDetailsForPrint();
      const result = await printReceipt({ ...invoiceToReceipt(withCreditFallbackOnReceiptSource(data)), digitalDetails: digitalForPrint.length ? digitalForPrint : null }, { openDrawer: false });
      if (result.ok) completeInvoicePrintAttempt(attempt);
      if (!result.ok) notify.err("تعذّرت الطباعة", "حجب المتصفح نافذة الطباعة البديلة؛ اسمح بالنوافذ المنبثقة ثم أعد المحاولة");
      else if (result.via === "server") notify.ok("تمت إعادة الطباعة", `أُرسلت الفاتورة ${data.invoiceNumber} إلى طابعة الكاشير`);
      else if (result.via === "thermal") notify.ok("تمت إعادة الطباعة الحرارية", `أُرسلت الفاتورة ${data.invoiceNumber} إلى الطابعة المربوطة`);
      else notify.warn("الطابعة المباشرة غير متاحة", "افتُتحت نافذة الطباعة الحرارية البديلة");
    } catch (e) {
      notify.err(e);
    } finally {
      releaseReservedPrintWindow();
      setPrintingReceipt(false);
    }
  }

  function printInvoiceShippingLabel() {
    if (printBusy || !canReprint) return;
    if (!canPrintShippingLabel) {
      notify.warn("لا يمكن طباعة ليبل شحن لهذه الفاتورة", "اطبع الليبل من الفاتورة البديلة الفعّالة.");
      return;
    }
    const labelWindow = preopenShippingLabelWindow();
    if (!labelWindow) {
      notify.warn("تعذّر فتح ليبل الشحن", "اسمح بالنوافذ المنبثقة ثم أعد المحاولة.");
      return;
    }
    if (data.consignmentId != null && data.consignmentStatus !== "CANCELLED") { setPrintingShippingLabel(true); void workflowPrinter.printLabel(data.consignmentId, labelWindow).finally(() => setPrintingShippingLabel(false)); return; }
    setPrintingShippingLabel(true);
    void authorizePrintAttempt("SHIPPING_LABEL")
      .then(async (attempt) => {
        const result = await printShippingLabel(invoiceToShippingLabel(data), { into: labelWindow });
        if (result.ok) completeInvoicePrintAttempt(attempt);
        if (!result.ok) notify.warn("تعذّرت طباعة ليبل الشحن", "أعد المحاولة بعد السماح بالنوافذ المنبثقة.");
      })
      .catch((cause) => {
        try { labelWindow.close(); } catch { /* النافذة مغلقة سلفاً */ }
        notify.err(cause instanceof Error ? cause.message : "تعذّرت طباعة ليبل الشحن");
      })
      .finally(() => setPrintingShippingLabel(false));
  }

  async function confirmInvoiceExternalPayment() {
    if (!canInitiatePayment || !canConfirmPayment) return setError("صلاحية تأكيد الدفع الخارجي غير ممنوحة لحسابك.");
    const reference = payReference.trim();
    if (!reference) return setError("أدخل مرجع العملية أولاً.");
    if (!D(payAmount || "0").gt(0))
      return setError("أدخل مبلغ الدفعة قبل تأكيد العملية الخارجية.");
    setError("");
    try {
      const prior =
        externalAttempt?.fingerprint === externalFingerprint
          ? externalAttempt
          : null;
      const deviceId = prior?.deviceId ?? (await getDeviceCode());
      const requestId = prior?.requestId ?? crypto.randomUUID();
      let attemptId = prior?.attemptId ?? null;
      if (attemptId == null) {
        const initiated = await initiateExternal.mutateAsync({
          branchId: Number(data.branchId),
          channel: "SALES_COLLECTION",
          method: payMethod as "CARD" | "TRANSFER" | "WALLET",
          amount: normalizedPayAmount,
          reference,
          requestId,
          deviceId,
        });
        attemptId = initiated.attemptId;
        setExternalAttempt({
          attemptId,
          requestId,
          deviceId,
          fingerprint: externalFingerprint,
          confirmed: false,
        });
      }
      await confirmExternal.mutateAsync({
        branchId: Number(data.branchId),
        channel: "SALES_COLLECTION",
        attemptId,
        deviceId,
      });
      setExternalAttempt({
        attemptId,
        requestId,
        deviceId,
        fingerprint: externalFingerprint,
        confirmed: true,
      });
      notify.ok(
        "تأكّد الدفع الخارجي",
        `ثُبّت المرجع ${reference} وأصبح جاهزاً للاستهلاك مرة واحدة.`,
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "تعذّر تأكيد الدفع الخارجي",
      );
    }
  }

  async function submit() {
    setError("");
    setDone("");
    if (isInTransitConsignment && !confirmInTransitCounter) {
      return setError("أكّد مربع التحصيل بالفرع لطرد التوصيل النشط أولاً لمنع ازدواج القبض مع المندوب.");
    }
    if (splitTender.active) {
      const splitRes = splitTender.appliedPayments(remaining.toFixed(2));
      if (!splitRes || !D(splitRes.appliedAmount).gt(0)) return setError(splitTender.problem(remaining.toFixed(2)) ?? "أكمل تأكيد الدفعات المقسّمة أولاً.");
      const amt = D(splitRes.appliedAmount);
      if (amt.gt(remaining)) return setError(`المبلغ يتجاوز المتبقّي (${fmt(remaining.toFixed(2))}).`);
      const sumSummary = summarizeTenderLegs(splitRes.legs);
      if (!(await confirm({ variant: "info", title: "تسجيل دفعة مقسّمة على الفاتورة؟", description: `سيُسجَّل دفع مبلغ ${fmt(amt.toFixed(2))} (${sumSummary.compactSummaryAr}) على الفاتورة ${data.invoiceNumber}. المتبقّي بعدها: ${fmt(round2(remaining.minus(amt)).toFixed(2))}.`, confirmText: "تسجيل الدفعة" }))) return;
      lastPaySnapRef.current = { amount: amt.toFixed(2), method: sumSummary.isSplit ? "MIXED" : sumSummary.effectiveMethod, reference: sumSummary.cardReferences.join("، ") || undefined, payments: splitRes.legs, invoiceTotal: hasExtraCharges ? combinedTotal : data.total, paidBefore: hasExtraCharges ? combinedPaid : data.paidAmount, remainingAfter: round2(remaining.minus(amt)).toFixed(2) };
      actionPrintWinRef.current = preopenDocumentWindow();
      pay.mutate({ invoiceId, amount: amt.toFixed(2), payments: splitRes.legs, ...(isInTransitConsignment ? { allowInTransitCounter: true } : {}), clientRequestId } as Parameters<typeof pay.mutate>[0]);
      return;
    }
    if (!isPosPaymentMethodEnabled(payMethod)) return setError(posPaymentRejectionMessage(payMethod));
    const amt = D(payAmount || "0");
    if (payMethod !== "CASH" && !payReference.trim()) {
      return setError("مرجع عملية البطاقة/التحويل مطلوب — لا يُسجَّل قبضٌ بلا أثرٍ قابلٍ للمطابقة.",
      );
    }
    if (
      payMethod !== "CASH" &&
      (!externalConfirmed || externalAttempt?.attemptId == null)
    ) {
      return setError("ثبّت تأكيد الدفع غير النقدي قبل تسجيل الدفعة.");
    }
    if (amt.lte(0)) return setError("أدخل مبلغاً موجباً.");
    if (amt.gt(remaining))
      return setError(`المبلغ يتجاوز المتبقّي (${fmt(remaining.toFixed(2))}).`);
    const methodLabel = paymentMethodLabel(payMethod);
    if (
      !(await confirm({
        variant: "info",
        title: "تسجيل دفعة على الفاتورة؟",
        description: `سيُسجَّل دفع مبلغ ${fmt(amt.toFixed(2))} (${methodLabel}) على الفاتورة ${data.invoiceNumber}. المتبقّي بعدها: ${fmt(round2(remaining.minus(amt)).toFixed(2))}.`,
        confirmText: "تسجيل الدفعة",
      }))
    )
      return;
    lastPaySnapRef.current = { amount: amt.toFixed(2), method: payMethod, reference: payMethod === "CASH" ? undefined : payReference.trim(), invoiceTotal: hasExtraCharges ? combinedTotal : data.total, paidBefore: hasExtraCharges ? combinedPaid : data.paidAmount, remainingAfter: round2(remaining.minus(amt)).toFixed(2) }; actionPrintWinRef.current = preopenDocumentWindow();
    pay.mutate({ invoiceId,
      amount: amt.toFixed(2),
      method: payMethod,
      reference: payMethod === "CASH" ? undefined : payReference.trim(),
      ...(payMethod === "CASH"
        ? {}
        : {
            externalPaymentAttemptId: externalAttempt!.attemptId!,
            externalPaymentDeviceId: externalAttempt!.deviceId,
          }),
      ...(isInTransitConsignment ? { allowInTransitCounter: true } : {}),
      clientRequestId,
    });
  }

  async function printApprovedA4(firstPrint = false) {
    if (printBusy || (!firstPrint && !canRetryA4)) return;
    if (!firstPrint) reservePrintWindow();
    setPrintingDocument(true);
    try {
      const attempt = await authorizePrintAttempt("A4", !firstPrint);
      const digitalForPrint = await resolveDigitalDetailsForPrint();
      const opened = await printInvoiceA4(invoiceDetailPrintData(data, taxSettings.data?.taxRegistrationNumber ?? null, digitalForPrint));
      if (opened) completeInvoicePrintAttempt(attempt);
    } catch (cause) {
      notify.err(cause);
    } finally {
      releaseReservedPrintWindow();
      setPrintingDocument(false);
    }
  }

  async function printWarehouseSlip() {
    if (printBusy || !canReprint) return;
    reservePrintWindow();
    setPrintingDocument(true);
    try {
    const attempt = await authorizePrintAttempt("WAREHOUSE");
    const opened = printWarehouseSlipV2({
      invoiceNumber: data.invoiceNumber,
      invoiceDate: data.invoiceDate,
      customerName: data.customerName,
      customerPhone: data.customerPhone,
      salesRep: data.salespersonName,
      items: data.items.map((it) => ({
        productName: variantDisplayName({
          productName: it.productName ?? "",
          variantName: it.variantName,
          color: it.color,
          size: it.size,
          variantKind: it.variantKind,
          sku: it.sku,
        }),
        unitName: it.unitName,
        quantity: it.quantity,
      })),
      notes: data.notes,
    });
    if (opened) completeInvoicePrintAttempt(attempt);
    } catch (cause) {
      notify.err(cause);
    } finally {
      releaseReservedPrintWindow();
      setPrintingDocument(false);
    }
  }

  function downloadOfficialDocument() {
    downloadOfficialPdf({
      kind: "INVOICE",
      documentId: invoiceId,
      documentNumber: data.invoiceNumber,
      fetcher: (params) => utils.client.documentDelivery.downloadPdf.mutate(params),
    });
  }

  const displayProductName = (it: (typeof data.items)[number]) =>
    variantDisplayName({ productName: it.productName ?? "", variantName: it.variantName, color: it.color, size: it.size, variantKind: it.variantKind, sku: it.sku });

  return (
    <div className="space-y-4 max-w-6xl">
      {new URLSearchParams(search).get("print") === "1" && <AutoPrintOnce onPrint={() => void printApprovedA4(true)} />}
      <PageHeader
        title={<span>تفاصيل الفاتورة <span dir="ltr" className="font-mono text-primary">#{data.invoiceNumber}</span></span>}
        backHref="/invoices"
        backLabel="رجوع للمبيعات"
        actionsClassName="sm:w-full sm:shrink flex flex-wrap items-center gap-1.5"
        actions={<>
          <FulfillmentSourceActions invoiceId={invoiceId} branchId={data.branchId} prepare={!allLinesDigital && !["CANCELLED", "RETURNED", "SUPERSEDED"].includes(data.status)} aftercare={!allLinesDigital && !["CANCELLED", "RETURNED", "SUPERSEDED"].includes(data.status)} />
          {allLinesDigital && (
            <Button variant="outline" size="sm" onClick={() => digitalCardsSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}>
              <CreditCard aria-hidden className="size-4" /> قسم الكروت والبطاقات والاشتراكات
            </Button>
          )}
          <DocumentWhatsAppDialog
            kind="INVOICE" documentId={invoiceId} documentNumber={data.invoiceNumber} customerName={data.customerName} defaultPhone={data.customerPhone}
            autoOpen={new URLSearchParams(search).get("share") === "1"}
            fallbackMessage={buildInvoiceMessage({
              invoiceNumber: data.invoiceNumber, invoiceDate: String(data.invoiceDate), customerName: data.customerName,
              items: data.items.map((it) => ({ productName: `${displayProductName(it)}${formatActiveDigitalWhatsAppSuffix(it.id, currentDigitalPrintDetails, data.invoiceDate)}`, quantity: it.quantity, unitName: it.unitName, total: it.total })),
              total: hasExtraCharges ? combinedTotal : data.total, paidAmount: hasExtraCharges ? combinedPaid : data.paidAmount, returnedTotal: data.returnedTotal, remaining: remaining.toFixed(2), status: data.status,
            })}
          />
          <CopyAsMenu
            label="نسخ الفاتورة" plain={data.invoiceNumber}
            whatsapp={formatInvoiceAsWhatsApp({
              number: data.invoiceNumber, date: data.invoiceDate, customer: data.customerName,
              items: data.items.map((it) => ({ name: `${displayProductName(it)}${formatActiveDigitalWhatsAppSuffix(it.id, currentDigitalPrintDetails, data.invoiceDate)}`, qty: it.quantity, unit: it.unitName, price: it.unitPrice, total: it.total })),
              subtotal: data.subtotal, discount: data.discountAmount, tax: data.taxAmount, total: hasExtraCharges ? combinedTotal : data.total, paid: hasExtraCharges ? combinedPaid : data.paidAmount, remaining: remaining.toFixed(2),
            })}
          />
          {canFullCorrect && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(`/invoices/${invoiceId}/correct`)}
            >
              <FileWarning aria-hidden className="size-4" />
              تصحيح كامل
            </Button>
          )}
          {canSwitchDelivery && (
            <Button variant="outline" size="sm" onClick={() => setSwitchOpen(true)}>
              <ArrowLeftRight aria-hidden className="size-4" />
              تحويل / تعديل التوصيل
            </Button>
          )}
          {canDispatchInvoice && (
            <Button variant="outline" size="sm" onClick={() => setDispatchOpen(true)}>
              <Truck aria-hidden className="size-4" />
              إسناد للتوصيل
            </Button>
          )}
          {canCancelDelivery && (
            <Button variant="destructive" size="sm" onClick={() => setCancelDeliveryOpen(true)}>
              <Truck aria-hidden className="size-4" />
              إلغاء إسناد التوصيل
            </Button>
          )}
          {(canCorrectInvoice || canRequestDueDateChange) && (
            <Button variant="outline" size="sm" onClick={openCorrection}>
              <Pencil aria-hidden className="size-4" />
              تعديل البيانات
            </Button>
          )}
          <Button
            size="sm"
            disabled={printBusy || !canRetryThermal}
            onClick={() => void reprintThermal()}
          >
            <Printer aria-hidden className="size-4" />
            {printingReceipt ? "جارٍ إعادة الطباعة…" : "إعادة طباعة حرارية"}
          </Button>
          {canPrintShippingLabel && (
            <Button
              variant="outline"
              size="sm"
              disabled={printBusy || !canReprint}
              onClick={printInvoiceShippingLabel}
            >
              <Package aria-hidden className="size-4" />
              {printingShippingLabel ? "جارٍ تجهيز الليبل…" : "ليبل الشحن"}
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                <Printer aria-hidden className="size-4" />
                طباعة A4
                <ChevronDown aria-hidden className="size-3 ms-1 opacity-60" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={printBusy || !canRetryA4} onClick={() => void printApprovedA4()}>
                <FileText aria-hidden className="size-4" />
                فاتورة الزبون
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!canDownloadPdf} onClick={() => downloadOfficialDocument()}>
                <Download aria-hidden className="size-4" />
                تحميل / حفظ PDF
              </DropdownMenuItem>
              {!allLinesDigital && (
                <DropdownMenuItem disabled={printBusy || !canReprint} onClick={() => void printWarehouseSlip()}>
                  <Package aria-hidden className="size-4" />
                  سند تجهيز مخزني
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {!allLinesDigital &&
            canReturnInvoice &&
            data.status !== "CANCELLED" &&
            (data.status !== "RETURNED" || hasRemainingExtraCharges) &&
            data.status !== "SUPERSEDED" &&
            data.sourceType !== "WORKORDER" && (
              <Button variant="outline" size="sm" onClick={() => setReturnDrawerMode("FULL")}>
                <RotateCcw aria-hidden className="size-4" />
                مرتجع
              </Button>
            )}
          {canCancelCurrentInvoice && isCancellable && (
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                setCancelMethod(resolveDefaultCancelMethod(data.paymentMethod, refundableByMethod));
                setCancelReason("تراجع الزبون");
                setError("");
                setCancelOpen(true);
              }}
            >
              <FileWarning aria-hidden className="size-4" />
              {useLimitedCancellation ? "إلغاء الدفع عند الاستلام دون قبض" : "إلغاء الفاتورة"}
            </Button>
          )}
          {/* كل فواتير أمر الشغل، ذات البنود والصفرية، تمرّ من طلب تحكم واحد صفري الأثر.
              لا عكس مباشر ولا تحويل إلى مرتجع بيع عام؛ الاعتماد المستقل هو من ينفّذ العملية. */}
          {canReverseWorkOrderInvoice && linkedWorkOrderId != null && (
              <ReverseDeliveryRequestDialog
                workOrderId={linkedWorkOrderId}
                orderNumber={String(data.sourceId ?? linkedWorkOrderId)}
                title={`فاتورة ${data.invoiceNumber}`}
                buttonLabel="طلب عكس التسليم"
                size="sm"
                onRequested={(message) => {
                  setDone(message);
                  setError("");
                }}
              />
            )}
          </>
        }
      />

      {/* م٢ ق١١ — «الخطوة التالية» على المستند. الحقلُ اختياريّ في العقد فيعرض null بأمان. */}
      <NextActionChip
        nextAction={data.nextAction ?? null}
        terminalReason={data.nextActionReason ?? null}
      />

      {canCancelCurrentInvoice && deliveryCancellationBlockReason && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-sm text-[var(--sem-warn)]"
        >
          <span className="inline-flex items-center gap-2 font-medium">
            <Truck aria-hidden className="size-4 shrink-0" />
            {deliveryCancellationBlockReason}
          </span>
          <Link
            href={`/delivery?tab=parties&detail=${data.deliveryPartyId ?? ""}`}
            className="font-bold underline underline-offset-2"
          >
            فتح مركز التوصيل
          </Link>
        </div>
      )}

      {/* بطاقة الترويسة: بيانات وصفية + لوحة ملخّص مالي */}
      <InvoiceHeaderCard
        data={data}
        remaining={goodsRemaining}
        canOpenStatement={canOpenStatement}
        canReadWorkOrders={canUserReadModule(me.data, "workorders")}
        canReadTreasury={canUserReadModule(me.data, "treasury")}
      />

      <InvoiceCrossLinksBar inv={data} user={me.data} />
      <InvoiceDeliveryPlanCard inv={data} />
      <div className="grid gap-4 lg:grid-cols-12 items-start">
      <div className="lg:col-span-8 space-y-4">
      <InvoiceWorkOrderSection inv={data} user={me.data} />

      {(data.returns ?? []).length > 0 && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">سجل المرتجعات ومنفّذها</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            {/* مُضمَّن: العنوان في رأس البطاقة، والسجلّ يُقرأ كاملاً بلا بحثٍ ولا ترقيم. */}
            <DataTable<InvoiceReturnRow>
              embedded
              searchable={false}
              bounded={false}
              pageSize={Infinity}
              columns={invoiceReturnColumns}
              data={data.returns ?? []}
              emptyText="لا مرتجعات على هذه الفاتورة."
            />
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">البنود</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {/* بنود المستند: مُضمَّنة وبلا ترقيم — الفاتورة تُقرأ كاملةً.
              صفّ «مجموع البنود» صار `footer` فيقع تحت عمود إجمالي السطر مباشرةً. */}
          <DataTable<InvoiceItemRow>
            embedded
            searchable={false}
            bounded={false}
            pageSize={Infinity}
            columns={invoiceItemColumns(data.subtotal)}
            data={resolveInvoiceDisplayItems(data)}
            emptyText="لا بنود في هذه الفاتورة."
          />
        </CardContent>
      </Card>

      <InvoiceMaterialsPanel inv={data} user={me.data} />
      <InvoiceCostProfitCard inv={data} user={me.data} />

      {/* ش١٢: الكروت الرقمية ومسار عكسها — لا تُعرض إن لم تكن الفاتورة تحوي كروتاً. */}
      <div id="invoice-digital-cards-section" ref={digitalCardsSectionRef} className="scroll-mt-4">
        <InvoiceDigitalCards invoiceId={invoiceId} invoiceItems={data.items} />
      </div>

      <Card>
        <CardHeader className="pb-3 flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">سجل الدفعات</CardTitle>
          {(data.payments ?? []).length > 0 && (() => {
            const paySummary = summarizeTenderLegs((data.payments ?? []).map((p) => ({ method: p.paymentMethod ?? "CASH", amount: p.amount ?? "0", reference: p.referenceNumber ?? null })));
            return <span className="text-xs font-semibold text-muted-foreground">{paySummary.compactSummaryAr}</span>;
          })()}
        </CardHeader>
        <CardContent className="p-0">
          {/* مُضمَّن: العنوان في رأس البطاقة، وسجلّ الدفعات يُقرأ كاملاً بلا بحثٍ ولا ترقيم. */}
          <DataTable<InvoicePaymentRow>
            embedded
            searchable={false}
            bounded={false}
            pageSize={Infinity}
            columns={invoicePaymentColumns(canOpenVouchers)}
            data={data.payments ?? []}
            emptyText="لا دفعات بعد."
          />
        </CardContent>
      </Card>

      {canReadCorrectionHistory && <InvoiceCorrectionHistoryCard isLoading={corrections.isLoading} history={corrections.data} />}
      </div>
      <div className="lg:col-span-4 lg:sticky lg:top-4 space-y-4">
      {canPay && remaining.gt(0) && canRecordPayment && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">تسديد دفعة</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-3 items-end">
            <div className="space-y-1">
              <Label>
                المبلغ (المتبقّي:{" "}
                <CopyInline
                  value={remaining.toFixed(2)}
                  display={fmt(remaining.toFixed(2))}
                  mono={false}
                />
                )
              </Label>
              <MoneyInput
                value={splitTender.active ? splitTender.tendered : payAmount}
                onChange={setPayAmount}
                disabled={splitTender.active}
                ariaLabel="مبلغ الدفعة"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="invoice-pay-method">طريقة الدفع</Label>
              <AppSelect
                id="invoice-pay-method"
                value={payMethod}
                disabled={splitTender.active}
                onValueChange={(value) => {
                  setPayMethod(value as typeof payMethod);
                  setPayReference("");
                  setExternalAttempt(null);
                }}
              >
                {ENABLED_COLLECTION_METHODS.map((m) => (
                  <option key={m.v} value={m.v}>
                    {m.label}
                  </option>
                ))}
              </AppSelect>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SplitTenderButton draft={splitTender} due={remaining.toFixed(2)} disabled={pay.isPending} />
              {splitTender.active && <span className="text-xs font-bold text-primary">{summarizeTenderLegs(splitTender.parts).compactSummaryAr}</span>}
            </div>
            <InvoicePaymentRailMeta
              isSplit={splitTender.active}
              splitSummaryAr={splitTender.active ? summarizeTenderLegs(splitTender.parts).compactSummaryAr : null}
              payMethod={payMethod}
              isInTransitConsignment={isInTransitConsignment}
              consignmentNumber={(data as { consignmentNumber?: string | null }).consignmentNumber ?? null}
              confirmInTransitCounter={confirmInTransitCounter}
              onToggleInTransitCounter={setConfirmInTransitCounter}
            />
            {!splitTender.active && payMethod !== "CASH" && canInitiatePayment && canConfirmPayment && (
              <div className="rounded-xl border bg-card p-3">
                <PaymentReferenceField
                  value={payReference} onChange={(value) => { setPayReference(value); setExternalAttempt(null); }} method={payMethod} confirmed={externalConfirmed} confirming={initiateExternal.isPending || confirmExternal.isPending} onConfirm={confirmInvoiceExternalPayment} inputId="invoice-pay-reference"
                  colors={{ border: "var(--border)", muted: "var(--muted)", mutedFg: "var(--muted-foreground)", fg: "var(--foreground)", amber: "var(--sem-warn)", success: "var(--sem-pos)" }}
                />
              </div>
            )}
            <Button onClick={submit} disabled={pay.isPending || (isInTransitConsignment && !confirmInTransitCounter)}>{pay.isPending ? "جارٍ…" : "تسجيل الدفعة"}</Button>
          </CardContent>
        </Card>
      )}

      {/* باركود + QR الفاتورة */}
      {data.qrPayload && (
        <Card>
          <CardHeader className="pb-3"><CardTitle className="text-base">باركود الفاتورة</CardTitle></CardHeader>
          <CardContent className="flex justify-center py-4">
            <BarcodeDisplay barcodeSet={{ barcode128: data.invoiceNumber, qrPayload: data.qrPayload, displayLabel: `فاتورة: ${data.invoiceNumber}\n${fmtDate(data.invoiceDate)} — ${fmt(data.total)} د.ع` }} size="md" />
          </CardContent>
        </Card>
      )}
      </div>
      </div>

      <Dialog open={correctionOpen} onOpenChange={setCorrectionOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>تعديل بيانات الفاتورة</DialogTitle>
            <DialogDescription>تُحفظ الملاحظات غير المالية مباشرة. أمّا تاريخ الاستحقاق فيُرسل للمراجعة ولا يتغير إلا بعد موافقة المدير. لتغيير البنود أو الأسعار استعمل «تصحيح الفاتورة».</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="invoice-correction-notes">ملاحظات الفاتورة</Label>
              <Textarea id="invoice-correction-notes" disabled={!canCorrectInvoice} value={correctionNotes} onChange={(event) => setCorrectionNotes(event.target.value)} rows={3} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="invoice-correction-due-date">تاريخ الاستحقاق</Label>
              <Input id="invoice-correction-due-date" disabled={!canRequestDueDateChange} type="date" value={correctionDueDate} onChange={(event) => setCorrectionDueDate(event.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="invoice-correction-reason">سبب التعديل *</Label>
              <Textarea id="invoice-correction-reason" value={correctionReason} onChange={(event) => setCorrectionReason(event.target.value)} placeholder="مثال: تصحيح ملاحظة العميل أو تاريخ الاستحقاق" rows={2} />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setCorrectionOpen(false)}
              disabled={correctInvoice.isPending || requestDueDateChange.isPending}
            >
              إلغاء
            </Button>
            <Button
              onClick={submitCorrection}
              disabled={
                correctInvoice.isPending || requestDueDateChange.isPending || correctionReason.trim().length < 3
              }
            >
              {/* الطلبان يتعاقبان لا يتزامنان (submitCorrection: حفظ الملاحظات ثمّ إرسال طلب التاريخ)
                  ⇒ لكلّ طورٍ نصُّه الدقيق من القاموس بدل نصٍّ مركّب واحد. */}
              {correctInvoice.isPending
                ? ACTION_LABELS.saving
                : requestDueDateChange.isPending
                  ? ACTION_LABELS.sending
                  : "حفظ الملاحظات / إرسال طلب التاريخ"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {error && <p className="text-sm text-destructive">{error}</p>}
      {done && <p className="text-sm text-[var(--sem-pos)]">{done}</p>}

      {/* حوار الإلغاء (قرار مالك ١٢/٨): جهة صرفٍ إلزاميّة + سبب اختياريّ + تأكيد كتابيٌّ لرقم الفاتورة. */}
      <Dialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <FileWarning aria-hidden className="size-5" />
              إلغاء الفاتورة {data.invoiceNumber}
            </DialogTitle>
            <DialogDescription asChild className="space-y-2 pt-2 text-start">
              <div>
              {useLimitedCancellation ? <div>
                إلغاء مباشر لفاتورة الدفع عند الاستلام غير المقبوضة: يعكس المتبقي من المخزون والذمم دون صرف نقدي أو طلب اعتماد. إذا ظهر قبض أو عهدة تحصيل يرفض النظام هذا المسار.
              </div> : <div>
                هذا إجراء إلغاء فعلي. إذا استوفت الفاتورة حدود صلاحيتك فسينفذ النظام الإلغاء فور التأكيد، ويعكس القيد المحاسبيّ ويعيد كامل البضاعة إلى المخزون
                {paidAmountForRefund.gt(0) && (
                  <>
                    {" "}
                    ويُصدر <strong>سند صرفٍ</strong> باستردادِ {" "}
                    {fmt(paidAmountForRefund.toFixed(2))}</>
                )}. وإذا تجاوزت العملية السقف أو شروط الوردية فسيُنشأ طلب اعتماد بلا أثر مالي أو مخزني حتى اعتماده.
              </div>}
              {data.status !== "PENDING" && (
                <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2 text-xs text-[var(--sem-warn)]">
                  حالة الفاتورة حالياً:{" "}
                  <strong>{invoiceStatusLabel(data.status)}</strong> — يُلغى ما تبقّى غير مُرتجَع.
                </div>
              )}
              </div>
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <InvoiceCancelProvenanceBanner preflight={cancelCash.preflight} />
            {paidAmountForRefund.gt(0) && (
              <div className="space-y-2.5 rounded-lg border bg-muted/30 p-3">
                <div className="space-y-1">
                  <Label htmlFor="cancel-method">جهة الاسترداد (إلزامية)</Label>
                  <AppSelect
                    id="cancel-method"
                    className="h-9"
                    value={cancelMethod}
                    onValueChange={(value) => setCancelMethod(value as typeof cancelMethod)}
                  >
                    {isMixedRefundable && (
                      <option value="MIXED">دفع مختلط (عكس تلقائي حسب طرق القبض الأصلية)</option>
                    )}
                    {METHODS.map((m) => (
                      <option key={m.v} value={m.v}>{m.label}</option>))}
                  </AppSelect>
                </div>
                {involvesCashCancel ? (
                  <InvoiceCancelCashSourcePicker state={cancelCash} disabled={cancellationPending} selectId="detail-cancel-shift" />
                ) : null}
              </div>
            )}
            {needsCardReference && (
              <p className="rounded-md border bg-muted/30 p-2 text-xs text-muted-foreground">
                سيُنشأ طلب اعتماد أولاً. بعد قبوله ينفذ المراجع المستقل رد البطاقة على الجهاز ويثبت مرجعه؛ لا تنفذ الرد من هذه الشاشة.
              </p>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="cancel-reason">سبب الإلغاء</Label>
              <div className="flex flex-wrap gap-1.5">
                {["تراجع الزبون", "خطأ في الإدخال", "تغيير الطلب", "طلب مكرر"].map((preset) => (
                  <Button key={preset} type="button" size="sm" variant={cancelReason.trim() === preset ? "default" : "outline"} className="h-7 px-2.5 text-xs" onClick={() => setCancelReason(preset)}>{preset}</Button>
                ))}
              </div>
              <Input id="cancel-reason" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} maxLength={500} placeholder="سبب الإلغاء..." />
            </div>
          </div>

          <DialogFooter className="gap-2 sm:justify-between">
            <Button variant="outline" onClick={() => setCancelOpen(false)}>رجوع</Button>
            <Button variant="destructive"
              disabled={cancellationPending || cancelReason.trim().length < 3 || cancelCash.blockReason != null}
              onClick={() => {
                actionPrintWinRef.current = preopenDocumentWindow();
                if (useLimitedCancellation) {
                  cancelUnpaidCod.mutate({ invoiceId, reason: cancelReason.trim(), clientRequestId: cancelRequestId });
                  return;
                }
                cancel.mutate({
                  invoiceId, refundPaymentMethod: paidAmountForRefund.isZero() ? "CASH" : cancelMethod,
                  ...cancelCash.mutationRouting,
                  reason: cancelReason.trim(), clientRequestId: cancelRequestId,
                });
              }}
            >
              {cancellationPending ? ACTION_LABELS.processing : "تأكيد الإلغاء"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <InvoiceDeliveryDialogs
        dispatchInvoice={dispatchOpen ? data : null}
        onDispatchOpenChange={setDispatchOpen}
        switchInvoice={switchOpen ? data : null}
        onSwitchOpenChange={setSwitchOpen}
        onCompleted={() => void inv.refetch()}
      />
      <CancelDeliveryAssignmentDialog
        open={cancelDeliveryOpen}
        onOpenChange={setCancelDeliveryOpen}
        consignment={data.consignmentId ? {
          id: data.consignmentId,
          number: data.consignmentNumber ?? `#${data.consignmentId}`,
        } : null}
      />
      <SalesReturnDrawer
        invoiceId={returnDrawerMode ? invoiceId : null}
        initialMode={returnDrawerMode ?? undefined}
        onClose={() => setReturnDrawerMode(null)}
        onSuccess={() => {
          setReturnDrawerMode(null);
          void inv.refetch();
          void utils.sales.list.invalidate();
          void utils.sales.listPage.invalidate();
          void utils.sales.listSummary.invalidate();
        }}
      />
    </div>
  );
}
