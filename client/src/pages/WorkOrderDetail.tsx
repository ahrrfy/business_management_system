import { WorkOrderFlowStepper } from "@/components/workOrders/WorkOrderFlowStepper";
import { deriveWorkOrderFlowSteps } from "@shared/workOrderFlowSteps";
import { PageHeader } from "@/components/PageHeader";
import CancelWorkOrderDialog from "@/components/workOrders/CancelWorkOrderDialog";
import { DispatchDialog } from "@/components/delivery/DispatchDialog";
import { printDeliverySlip, printReadyOrderLabel } from "@/lib/printing/deliveryDocs";
import { preopenShippingLabelWindow, printShippingLabel } from "@/lib/printing/shippingLabel";
import { preopenDocumentWindow } from "@/lib/printing/brand";
import { printDeliveryFeeRefundReceipt, printInvoicePaymentReceipt, printOrderCancellationReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import DesignFileCard from "@/components/workOrders/DesignFileCard";
import ReverseDeliveryRequestDialog from "@/components/workOrders/ReverseDeliveryRequestDialog";
import { workOrderStatusBadgeCls, workOrderStatusLabel } from "@shared/workOrderStatus";
import { ChannelBadge } from "@/components/ChannelBadge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Label } from "@/components/ui/label";
import { AppSelect } from "@/components/ui/AppSelect";
import { BarcodeDisplay } from "@/components/BarcodeDisplay";
import { confirm } from "@/lib/confirm";
import { D, fmtAr, formatQuantity, positiveDiff } from "@/lib/money";
import { fmtDateTime } from "@/lib/date";
import { cn } from "@/lib/utils";
import { variantDescriptor, variantDisplayName } from "@shared/variantDisplay";
import { trpc, type RouterInputs } from "@/lib/trpc";
import { computeWorkOrderRemainingDue, effectiveWoDeposit, effectiveWoTotal, printWoFromCard, printWoThermalFromCard } from "@/components/workOrders/workOrderTypes";
import { notify, notifyPrintFailure } from "@/lib/notify";
import { openWhatsApp, buildWorkOrderStatusMessage } from "@/lib/whatsapp";
import { Printer, MessageCircle, Truck, CheckCircle2, Clock } from "lucide-react";
import { WorkOrderBlockedBanner, WorkOrderDeliveryPaymentCard, type WoPaymentMethod } from "@/components/workOrders/WorkOrderDeliveryPaymentCard";
import { getDeviceCode } from "@/lib/offline/outbox";
import { computeOrderLifecycleTiming } from "@shared/workOrderTimer";
import { CopyInline } from "@/components/CopyButton";
import { WorkOrderMaterialsEditor } from "@/components/workOrders/WorkOrderMaterialsEditor";
import { workOrderMaterialValue } from "@shared/workOrderMaterialCost";
import { WorkOrderTimelineCard } from "@/components/workOrders/WorkOrderTimelineCard";
import { ReclassifyDeliveryDialog } from "@/components/workOrders/ReclassifyDeliveryDialog";
import { ManagerApprovalDialog, type ManagerApprovalInput } from "@/components/reception/ManagerApprovalDialog";
import { WorkOrderDeliverySection } from "@/components/delivery/WorkOrderDeliverySection";
import { FulfillmentSourceActions } from "@/components/fulfillment/FulfillmentSourceActions";
import { workOrderStatusHue } from "@shared/workOrderStatus";
import { CopyAsMenu } from "@/lib/copy/CopyAsMenu";
import { deriveWorkOrderCopyRemaining, formatWorkOrderAsWhatsApp } from "@/lib/copy/formatters";
import { workOrderDetailOperationAccess, workOrderDirectCancellationAllowed } from "@/lib/workOrderDetailOperationAccess";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { Link, useParams, useSearch } from "wouter";
import { isPosPaymentMethodEnabled, posPaymentRejectionMessage } from "@shared/posPaymentPolicy";
import { isPartialDispatchRejection } from "@shared/partialDispatch";
import { newClientRequestId } from "@/lib/countQueue";
import { cancellationRefundNotice, durableRefundStatusNotice } from "@/lib/workOrderRefundPolicy";
import { ErrorState, LoadingState } from "@/components/PageState";
import { NextActionChip } from "@/components/nextAction/NextActionChip";
import { serverAnsweredDeterministically } from "@/lib/refundDrawer";
import { WORK_PRIORITY_LABELS } from "@shared/terms";


/** إثراء سياق بطاقة الأمر (كان فقيراً — قناة/أولوية/منفّذ غائبة رغم توفّرها من الخادم). */
const PRIORITY_LABEL: Record<string, string> = WORK_PRIORITY_LABELS;


type CancelInput = RouterInputs["workOrders"]["cancel"];
type CancelControlInput = Extract<RouterInputs["workOrders"]["requestControl"], { requestType: "CANCEL" }>;
type PendingCancelAttempt = { kind: "DIRECT"; input: CancelInput } | { kind: "CONTROL_REQUEST"; input: CancelControlInput };

/** حقل وصفي: عنوان صغير + قيمة (محمي ضد الاقتطاع غير المقصود). */
function Field({ label, children, truncate = false }: { label: string; children: ReactNode; truncate?: boolean }) {
  return (
    <div className="space-y-0.5 min-w-0">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("font-medium", truncate ? "truncate" : "break-words")}>{children}</div>
    </div>
  );
}

/** سطر في لوحة الملخّص المالي: تسمية يميناً + مبلغ يساراً (LTR، محمي ضد الاقتطاع). */
function SummaryRow({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3 min-w-0 py-0.5">
      <span className={cn("text-muted-foreground shrink-0", strong && "font-semibold text-foreground")}>{label}</span>
      <span dir="ltr" className={cn("tabular-nums shrink-0 whitespace-nowrap text-end", strong ? "text-base sm:text-lg font-bold" : "text-sm font-medium")}>
        {fmtAr(value)}
      </span>
    </div>
  );
}

export default function WorkOrderDetail() {
  const params = useParams();
  const workOrderId = Number(params.id);
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const wo = trpc.workOrders.get.useQuery({ workOrderId }, { enabled: Number.isFinite(workOrderId) });
  const cancellationRefundStatus = trpc.workOrders.cancellationRefundStatus.useQuery(
    { workOrderId },
    { enabled: Number.isFinite(workOrderId) },
  );
  const qs = useSearch();
  const {
    showCost, role, permissions, canClaimWorkOrder, canReleaseWorkOrder, canStartWorkOrder,
    canMarkReady, canDeliverWorkOrder, canSetDesign, canSetDeliveryMethod, canSetMaterials,
    canReadControlPreflight, canRequestCancel, canDispatchDelivery, canRequestCommercialControl,
    canCancelDirectly, canOpenCancellation,
  } = workOrderDetailOperationAccess(me.data);
  const controlPreflight = trpc.workOrders.controlPreflight.useQuery(
    { workOrderId },
    { enabled: Number.isFinite(workOrderId) && canReadControlPreflight && (canOpenCancellation || canRequestCommercialControl) },
  );

  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [awaitingOwnerRefund, setAwaitingOwnerRefund] = useState(false);
  const [cancelOutcomeUncertain, setCancelOutcomeUncertain] = useState(false);
  // تحرير بنود الأمر (١٧/٨/٢٦) — الفجوة التي اشتكاها المالك: لا مسار لإضافة/حذف منتج.
  const [editingMaterials, setEditingMaterials] = useState(false);

  const [payAmount, setPayAmount] = useState("");
  const [payMethod, setPayMethod] = useState<WoPaymentMethod>("CASH");
  const [payReference, setPayReference] = useState("");
  const [woExtProof, setWoExtProof] = useState<{ attemptId: number; deviceId: string; fingerprint: string } | null>(null);
  const [woExtError, setWoExtError] = useState<string | null>(null);
  const initiateExtM = trpc.reception.initiateExternalPayment.useMutation();
  const confirmExtM = trpc.reception.confirmExternalPayment.useMutation();
  const unblockKanban = trpc.workOrders.setKanbanState.useMutation({
    onSuccess: async () => { setDone("تم رفع الايقاف عن امر الشغل ويمكن متابعة التنفيذ."); setError(""); await refresh(); },
    onError: (e) => setError(e.message),
  });
  const [showDeliveryMgrApproval, setShowDeliveryMgrApproval] = useState(false);
  const [deliveryMgrApproval, setDeliveryMgrApproval] = useState<ManagerApprovalInput | null>(null);
  const [deliveryAddToDebt, setDeliveryAddToDebt] = useState(false);
  const [partialDispatchMessage, setPartialDispatchMessage] = useState("");
  const deliverRequestIdRef = useRef<string | null>(null);
  const deliverWinRef = useRef<Window | null>(null);
  const setDeliveryWinRef = useRef<Window | null>(null);
  const cancelWinRef = useRef<Window | null>(null);
  const closeWin = (ref: { current: Window | null }) => { try { ref.current?.close(); } catch { /* noop */ } ref.current = null; };
  const cancelAttemptRef = useRef<PendingCancelAttempt | null>(null);
  const cancelAttemptStorageKey = `work-order-cancel-attempt:${workOrderId}`;
  const rememberCancelAttempt = (attempt: PendingCancelAttempt) => {
    cancelAttemptRef.current = attempt;
    if (typeof window !== "undefined") {
      window.sessionStorage.setItem(cancelAttemptStorageKey, JSON.stringify(attempt));
    }
  };
  const forgetCancelAttempt = () => {
    cancelAttemptRef.current = null;
    if (typeof window !== "undefined") window.sessionStorage.removeItem(cancelAttemptStorageKey);
  };
  const recoverCancelAttempt = (): PendingCancelAttempt | null => {
    if (cancelAttemptRef.current) return cancelAttemptRef.current;
    if (typeof window === "undefined") return null;
    const raw = window.sessionStorage.getItem(cancelAttemptStorageKey);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as PendingCancelAttempt;
      if ((parsed.kind !== "DIRECT" && parsed.kind !== "CONTROL_REQUEST") || parsed.input.workOrderId !== workOrderId) return null;
      cancelAttemptRef.current = parsed;
      return parsed;
    } catch {
      return null;
    }
  };

  useEffect(() => {
    if (!isPosPaymentMethodEnabled(payMethod)) {
      setPayMethod("CASH");
      setPayReference("");
    }
  }, [payMethod]);

  // ?print=1 من شاشة «حفظ وطباعة»: نطبع التذكرة الحرارية تلقائياً مرة واحدة بعد تحميل البيانات.
  const autoPrintedRef = useRef(false);
  useEffect(() => {
    if (autoPrintedRef.current) return;
    const wantPrint = new URLSearchParams(qs || "").get("print") === "1";
    if (!wantPrint || !wo.data) return;
    autoPrintedRef.current = true;
    printWoThermalFromCard(wo.data);
  }, [qs, wo.data]);

  // تعبئة المتبقّي تلقائياً عند الجهوزية = سعر البيع − العربون المقبوض (لا طرح يدويّ، decimal.js
  // عبر positiveDiff — لا Number() على المال، §٥).
  useEffect(() => {
    const d = wo.data;
    if (d && d.status === "READY") {
      const due = computeWorkOrderRemainingDue(d);
      setPayAmount(due.gt(0) ? due.toFixed(2) : "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wo.data?.status, wo.data?.salePrice, wo.data?.deposit, wo.data?.invoicePaidAmount, wo.data?.invoiceTotal, wo.data?.invoiceReturnedTotal, wo.data?.invoiceStatus]);

  const refresh = async () => {
    await Promise.all([
      utils.workOrders.get.invalidate({ workOrderId }),
      utils.workOrders.controlPreflight.invalidate({ workOrderId }),
      utils.workOrders.list.invalidate(),
      utils.workOrders.pendingCancellationRefunds.invalidate(),
      utils.workOrders.cancellationRefundStatus.invalidate({ workOrderId }),
      utils.inventory.movements.invalidate(),
      utils.delivery.readyForDispatch.invalidate(),
      // Codex #853 P2: بعد أيّ mutation دورة حياة (start/markReady/deliver/cancel/reverse) نُبطل
      // كاش الخطّ الزمنيّ صراحةً؛ التطبيق يعطّل refetchOnFocus/Reconnect عالميّاً فيبقى العرض
      // على تاريخٍ ما قبل الحدث حتى إعادة تحميل الصفحة يدوياً — والحدث الجديد كُتب فعلاً.
      utils.workOrders.timeline.invalidate({ workOrderId }),
    ]);
  };

  const claim = trpc.workOrders.claim.useMutation({
    onSuccess: async () => { setDone("تم سحب الأمر وإسناده إليك."); setAwaitingOwnerRefund(false); setError(""); await refresh(); },
    onError: (e) => setError(e.message),
  });
  const release = trpc.workOrders.release.useMutation({
    onSuccess: async () => { setDone("أعيد الأمر إلى الطابور العام."); setAwaitingOwnerRefund(false); setError(""); await refresh(); },
    onError: (e) => setError(e.message),
  });
  const start = trpc.workOrders.start.useMutation({
    onSuccess: async () => { setDone("بدأ التنفيذ — تم خصم المواد من المخزون."); setAwaitingOwnerRefund(false); setError(""); await refresh(); },
    onError: (e) => setError(e.message),
  });
  const markReady = trpc.workOrders.markReady.useMutation({
    onSuccess: async () => { setDone("الأمر جاهز للتسليم."); setAwaitingOwnerRefund(false); setError(""); await refresh(); },
    onError: (e) => setError(e.message),
  });
  const deliver = trpc.workOrders.deliver.useMutation({
    onSuccess: async (r) => {
      const win = deliverWinRef.current; deliverWinRef.current = null; const paidBefore = D(wo.data ? (effectiveWoDeposit(wo.data) ?? 0) : 0); const paidNow = payAmount && D(payAmount).gt(0) ? D(payAmount) : D(0); const remAfter = D(wo.data ? effectiveWoTotal(wo.data) : 0).minus(paidBefore).minus(paidNow);
      setDone(`تم التسليم. فاتورة ${r.invoiceNumber} (${r.status}).`);
      void printInvoicePaymentReceipt({ invoiceNumber: r.invoiceNumber, customerName: wo.data?.customerName, customerPhone: wo.data?.customerPhone, invoiceTotal: wo.data?.salePrice, paidBefore: paidBefore.toFixed(2), amountPaid: paidNow.toFixed(2), remainingAfter: (remAfter.gt(0) ? remAfter : D(0)).toFixed(2), paymentMethod: paidNow.gt(0) ? payMethod : null, reference: paidNow.gt(0) && payMethod !== "CASH" ? (payReference.trim() || null) : null, cashierName: me.data?.name }, win ? { into: win } : undefined).catch((err) => { try { win?.close(); } catch { /* noop */ } notifyPrintFailure(err); });
      setPartialDispatchMessage(""); deliverRequestIdRef.current = null; setAwaitingOwnerRefund(false); setError("");
      await refresh();
    },
    onError: (e) => {
      closeWin(deliverWinRef);
      // حارس الطلب الجامع: لا يتحول الرفض إلى طريق مسدود؛ الإقرار الجزئي إجراءٌ منفصل وصريح.
      if (isPartialDispatchRejection(e)) { setPartialDispatchMessage(e.message); setError(""); return; }
      setError(e.message);
    },
  });
  const [cancelOpen, setCancelOpen] = useState(false);
  /**
   * **إسنادُ المندوب من شاشة الأمر** — الاستعلام يُفعَّل عند فتح الحوار فقط: قائمةُ الجهات
   * ليست من شأن كلّ زائرٍ لصفحة أمرٍ ليس فيها توصيل.
   */
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const dispatchRequestIdRef = useRef<string | null>(null);
  const dispatchParties = trpc.delivery.listParties.useQuery(
    { activeOnly: true },
    { enabled: dispatchOpen },
  );
  const dispatchMut = trpc.delivery.dispatch.useMutation({
    onSuccess: async (r) => {
      setDispatchOpen(false);
      dispatchRequestIdRef.current = null;
      setError("");
      setDone(`أُسنِد الطلب للمندوب — إرسالية ${r.consignmentNumber} (تحصيل ${fmtAr(r.codAmount)} د.ع)`);
      await Promise.all([
        utils.workOrders.get.invalidate({ workOrderId }),
        utils.workOrders.list.invalidate(),
      ]);
    },
    onError: (e) => {
      // مفتاحُ الطلب يُستهلَك مع الحمولة الناجحة وحدها؛ الفشلُ يُبقيه ليكون التكرارُ آمناً.
      setError(e.message);
    },
  });
  const cancelDeepLinkOpenedRef = useRef(false);
  useEffect(() => {
    if (cancelDeepLinkOpenedRef.current || !wo.data || !canOpenCancellation) return;
    if (new URLSearchParams(qs || "").get("cancel") !== "1") return;
    cancelDeepLinkOpenedRef.current = true;
    setCancelOpen(true);
  }, [canOpenCancellation, qs, wo.data]);
  // Slice C (٢٩/٨/٢٦) — الإسناد المتأخّر: زرّ «تغيير طريقة التسليم» يظهر قبل التسليم/الإرسال ⇒
  // موظّف الاستقبال يقلب استلاماً⇄توصيلاً من هذه الشاشة نفسها بلا العودة للطابور (بلاغ المالك:
  // «الإسناد يحتوي على مشكلة، يسند الطلب منذ البداية ولا نعلم هل الشركة أم المندوب»). المكوّن
  // نفسه المُستعمَل في ReceptionOrderQueue (حارس أمانة الأجرة موحَّد بين الشاشتَين).
  const [reclassifyOpen, setReclassifyOpen] = useState(false);
  const setDeliveryMethodMut = trpc.workOrders.setDeliveryMethod.useMutation({
    onSuccess: async (r) => {
      const win = setDeliveryWinRef.current; setDeliveryWinRef.current = null;
      notify.ok("حُدِّثت طريقة التسليم", Number(r.refundedFee) > 0 ? `رُدّت أمانة الأجرة ${fmtAr(r.refundedFee)} د.ع نقداً للزبون` : undefined);
      if (D(r.refundedFee ?? 0).gt(0)) void printDeliveryFeeRefundReceipt({ sourceRef: wo.data?.orderNumber ?? `#${workOrderId}`, customerName: wo.data?.customerName, customerPhone: wo.data?.customerPhone, amount: r.refundedFee, paymentMethod: "CASH", cashierName: me.data?.name, reason: "تحويل أمر الشغل إلى استلام مباشر" }, win ? { into: win } : undefined).catch((err) => { try { win?.close(); } catch { /* noop */ } notifyPrintFailure(err); });
      else { try { win?.close(); } catch { /* noop */ } }
      setReclassifyOpen(false);
      await refresh();
    },
    onError: (e) => { closeWin(setDeliveryWinRef); notify.err(e); },
  });
  const cancel = trpc.workOrders.cancel.useMutation({
    onSuccess: async (result, vars) => {
      const win = cancelWinRef.current; cancelWinRef.current = null;
      const notice = cancellationRefundNotice(result.pendingRefundReceiptIds, result.replayed);
      void printOrderCancellationReceipt({ documentNumber: wo.data?.orderNumber ?? `#${workOrderId}`, orderKind: "WORK_ORDER", customerName: wo.data?.customerName, customerPhone: wo.data?.customerPhone, originalTotal: wo.data?.salePrice, refundedAmount: result.refundedAmount ?? "0", pendingRefundAmount: result.pendingRefundAmount ?? "0", pendingRefundRef: notice.awaitingOwner && result.pendingRefundReceiptIds?.length ? `#${result.pendingRefundReceiptIds.join(", #")}` : null, refundMethod: result.refundMethod ?? vars.refundRail ?? "CASH", reason: vars.reason, cashierName: me.data?.name }, win ? { into: win } : undefined).catch((err) => { try { win?.close(); } catch { /* noop */ } notifyPrintFailure(err); });
      setDone(`${notice.title} — ${notice.description}`); setAwaitingOwnerRefund(notice.awaitingOwner);
      setCancelOutcomeUncertain(false); setError(""); forgetCancelAttempt();
      await refresh();
    },
    onError: async (mutationError) => {
      closeWin(cancelWinRef);
      const [refundCheck, orderCheck] = await Promise.all([
        cancellationRefundStatus.refetch(),
        wo.refetch(),
      ]);
      const durable = refundCheck.data
        ? durableRefundStatusNotice(refundCheck.data.status, fmtAr(refundCheck.data.amount))
        : null;
      if (durable) {
        setDone(`${durable.title} — ${durable.description}`);
        setAwaitingOwnerRefund(durable.awaitingOwner);
        setCancelOutcomeUncertain(false);
        setError("");
        forgetCancelAttempt();
        return;
      }
      if (orderCheck.data?.status === "CANCELLED") {
        setDone("تحققنا من الخادم: الأمر ملغى ولا يوجد رد غير نقدي معلّق.");
        setAwaitingOwnerRefund(false);
        setCancelOutcomeUncertain(false);
        setError("");
        forgetCancelAttempt();
        return;
      }
      /**
       * ⚠️ «مجهولٌ» ليست مرادفَ «فشل». الرفضُ بكودٍ صريح (`PRECONDITION_FAILED` مثلاً:
       * «حدّد درج الاسترداد») يقع **قبل أيّ كتابة** داخل `withTx` ⇒ لم يحدث شيء يقيناً.
       * وسمُه «لم يثبت الخادم التنفيذ؛ أعد المحاولة بالمعرّف نفسه» كان يدفع الموظّف لتكرار
       * محاولةٍ تفشل بنفس الطريقة أبداً بدل معالجة السبب المذكور. نفسُ الإصلاح جرى في
       * [`Reception.tsx`](./Reception.tsx) على بلاغٍ حيّ (١٩/٨) ولم يُكنَس إلى هنا.
       */
      const deterministic = serverAnsweredDeterministically(mutationError);
      setCancelOutcomeUncertain(!deterministic);
      setError(deterministic
        ? mutationError.message
        : `${mutationError.message} — لم يثبت الخادم تنفيذ الإلغاء. يمكنك إعادة التحقق والمحاولة الآمنة بالمعرّف نفسه.`);
    },
  });
  const requestControl = trpc.workOrders.requestControl.useMutation({
    onSuccess: async (result) => {
      setCancelOpen(false);
      setCancelOutcomeUncertain(false);
      setAwaitingOwnerRefund(false);
      setError("");
      setDone(result.replayed
        ? "أُعيد تحميل طلب الإلغاء السابق؛ ما زال القرار بانتظار مراجعٍ مستقل."
        : "أُرسل طلب الإلغاء بلا أي أثر مالي أو مخزني؛ ينتظر اعتماد مديرٍ مستقل.");
      forgetCancelAttempt();
      await Promise.all([
        controlPreflight.refetch(),
        utils.workOrders.pendingControlRequests.invalidate(),
        utils.workOrders.eventTimeline.invalidate({ workOrderId }),
      ]);
    },
    onError: (mutationError) => {
      setCancelOutcomeUncertain(true);
      setError(`${mutationError.message} — أعد إرسال الطلب بالحمولة والمعرّف نفسيهما للتحقق الآمن.`);
    },
  });

  if (wo.isLoading) return <LoadingState message="جارٍ تحميل طلب الخدمة…" />;
  if (wo.isError) {
    const code = wo.error.data?.code;
    return (
      <ErrorState
        message={code === "NOT_FOUND"
          ? "طلب الخدمة غير موجود."
          : code === "FORBIDDEN"
            ? "لا تملك صلاحية قراءة طلب الخدمة أو أنه يتبع فرعاً آخر."
            : "تعذّر تحميل طلب الخدمة؛ لم يُفترض أنه غير موجود."}
        onRetry={() => void wo.refetch()}
      />
    );
  }
  if (!wo.data) return <ErrorState message="لم يُرجع الخادم بيانات طلب الخدمة." onRetry={() => void wo.refetch()} />;
  const data = wo.data;
  /**
   * **الحدُّ الفاصل صار المالَ لا الدور** (قرار المالك ١/٩/٢٦): يُشتقّ من تمهيد الخادم نفسه
   * (`controlPreflight`) عبر القاموس المشترك، فما تراه الشاشةُ هو ما سينفّذه `cancelWorkOrderInTx`
   * حرفياً. الدورُ وحده كان يكذب في الاتجاهين: يَعِد المديرَ بإلغاءٍ مباشر لأمرٍ فيه عربون،
   * ويحجب عن الفنّي إلغاءً لا أثرَ له إطلاقاً.
   */
  const cancelDirectAllowed = workOrderDirectCancellationAllowed(me.data, controlPreflight.data, canCancelDirectly);
  const cancellationRequiresApproval = !cancelDirectAllowed;
  /**
   * مسارُ الاعتماد يُركّب تمهيدَه من `controlPreflight` (المتاح لفاعل الطلب)؛ والمسارُ المباشر
   * يترك الحوارَ يسأل `workOrders.refundPreflight` — وهي البوّابةُ التي تتبع فعلَ الإلغاء
   * نفسه، فتصل الفنّيَّ والكاشيرَ كما تصل المدير، بأرقامٍ حيّة لا لقطةِ عمود.
   */
  const approvalRefundPreflight = cancellationRequiresApproval
    ? controlPreflight.data == null
      ? null
      : {
          needsCashDrawer: controlPreflight.data.cashRefundRequired,
          cardRefundAllowed: controlPreflight.data.cardRefundAllowed,
          estimatedCashOut: controlPreflight.data.expectedCashRefund,
          branchId: controlPreflight.data.branchId,
          /**
           * `controlPreflight` صار يحسب النقدَ حيّاً (`computeDrawerCashBalance`) لا من عمود
           * `shifts.expectedCash` اللقطيّ، ويُبلّغ الكفايةَ لكلّ درجٍ والخزينة — فنُمرّرها كما
           * هي (الرقمُ الحسّاس محجوبٌ خادمياً عمّن لا يملك الخزينة، فيصل `null`).
           */
          drawers: controlPreflight.data.openReceptionShifts.map((shift) => ({
            shiftId: shift.id,
            userId: shift.userId,
            userName: shift.userName ?? `#${shift.userId}`,
            shiftType: "RECEPTION",
            ...(shift.expectedCash == null ? {} : { expectedCash: shift.expectedCash }),
            sufficient: shift.sufficient,
          })),
          treasuryCash: controlPreflight.data.treasuryCash,
          treasurySufficient: controlPreflight.data.treasurySufficient,
        }
    : undefined;
  /**
   * **المسارُ يُشتقّ مرّةً واحدة** من نفس المعطيات التي تحكم الأزرار — فما يقوله الشريطُ هو
   * ما سيفعله الزرّ. اشتقاقان منفصلان كانا سيتباعدان في أوّل تعديل.
   */
  const flowSteps = deriveWorkOrderFlowSteps({
    status: String(data.status),
    hasDelivery: data.hasDelivery === true,
    consignmentId: data.consignmentId == null ? null : Number(data.consignmentId),
    courierDeliveredAt: (data as { courierDeliveredAt?: unknown }).courierDeliveredAt ?? null,
    kanbanState: (data as { kanbanState?: string | null }).kanbanState ?? null,
    blockedReason: (data as { blockedReason?: string | null }).blockedReason ?? null,
  });
  const displayStatus = data.status === "DELIVERED" && data.consignmentId
    ? (data.courierDeliveredAt ? "وصل للعميل" : "مُرسل للتوصيل")
    : workOrderStatusLabel(data.status);

  const fmt = fmtAr;
  // الرصيد المستحق = سعر البيع − العربون المقبوض، عبر decimal.js (لا Number() على المال، §٥) —
  // يُستعمَل في رسالة واتساب/ملصق الشحن/بطاقة الدفعة عند التسليم بدل تكرار Math.max(0, Number(a)-Number(b)).
  const remainingDue = computeWorkOrderRemainingDue(data);
  const copyRemainingDue = deriveWorkOrderCopyRemaining({
    status: data.status,
    invoiceId: data.invoiceId,
    salePrice: data.salePrice,
    deposit: data.deposit,
    invoiceTotal: data.invoiceTotal,
    invoicePaidAmount: data.invoicePaidAmount,
    invoiceReturnedTotal: data.invoiceReturnedTotal,
  });
  const workOrderCopyPayload = {
    number: data.orderNumber,
    date: data.createdAt,
    customer: data.customerName,
    description: data.customizationText,
    status: workOrderStatusLabel(data.status),
    items: [{ name: data.title, qty: data.quantity, unit: "نُسخة" }],
    total: data.salePrice,
    deposit: data.deposit,
    remaining: copyRemainingDue,
    deliveryDate: data.dueDate,
  };
  const durableRefundNotice = cancellationRefundStatus.data
    ? durableRefundStatusNotice(cancellationRefundStatus.data.status, fmt(cancellationRefundStatus.data.amount))
    : null;

  /* أعمدة جدول المواد — تُشتقّ من عقد `workOrders.get` نفسه (لا نوعٌ يدويّ ينجرف عن الخادم).
     تُبنى هنا لا في `useMemo` لأنّ الشاشة ترجع مبكّراً قبل هذه النقطة (تحميل/خطأ)، وخطّافٌ
     بعد رجوعٍ مشروط ممنوع. أعمدة الكلفة مشروطةٌ بـ`showCost` كما كانت في الجدول الخامّ. */
  type MaterialRow = (typeof data)["materials"][number];
  const materialCost = (material: MaterialRow): string | null => {
    try { return workOrderMaterialValue(material).toFixed(2); }
    catch { return null; } // A fractional snapshot without its saved value is not a zero-cost material.
  };
  // مشروطٌ بـ`showCost` كما كان `<tfoot>` الأصليّ: لا حسابَ كلفةٍ لمن حُجبت عنه (قد تصل
  // `unitCost` محجوبةً فيرمي `D()` على قيمةٍ غير رقمية).
  const materialCostValues = showCost ? data.materials.map(materialCost) : [];
  const materialsCostTotal = showCost && materialCostValues.every((value) => value != null)
    ? materialCostValues.reduce((sum, value) => sum.plus(D(value)), D(0)).toFixed(2)
    : null;
  const materialColumns: ColumnDef<MaterialRow, unknown>[] = [
    {
      id: "material",
      header: "المادة",
      accessorFn: (m) =>
        variantDisplayName({
          productName: m.productName ?? "—",
          variantName: m.variantName,
          color: m.color,
          size: m.size,
          variantKind: m.variantKind,
          sku: m.sku,
        }),
      meta: { width: "wide" },
      cell: ({ row }) => {
        const m = row.original;
        const desc = variantDescriptor({
          productName: m.productName ?? "—",
          variantName: m.variantName,
          color: m.color,
          size: m.size,
          variantKind: m.variantKind,
          sku: m.sku,
        });
        return (
          <span className="inline-flex items-center gap-1.5">
            {m.colorHex ? (
              <span
                aria-hidden
                className="size-3 rounded-full border border-black/20 shrink-0"
                style={{ backgroundColor: m.colorHex }}
              />
            ) : null}
            <span>
              {m.productName ?? "—"}
              {desc ? <span className="text-muted-foreground font-normal"> — {desc}</span> : null}
            </span>
          </span>
        );
      },
      // تسمية الذيل تظهر فقط مع أعمدة الكلفة — بلا كلفةٍ لا إجماليَّ يُذيَّل به الجدول.
      footer: showCost ? () => "إجمالي كلفة المواد" : undefined,
    },
    { id: "sku", header: "SKU", accessorFn: (m) => m.sku ?? "", meta: { kind: "code" }, cell: ({ row }) => row.original.sku },
    {
      id: "baseQuantity",
      header: "كمية (أساس)",
      accessorFn: (m) => String(m.baseQuantity),
      meta: { kind: "number", align: "center" },
      cell: ({ row }) => row.original.baseQuantity,
    },
    ...(showCost
      ? ([
          { id: "unitCost", header: "كلفة الوحدة", accessorFn: (m) => fmt(m.unitCost), meta: { kind: "money" }, cell: ({ row }) => fmt(row.original.unitCost) },
          {
            id: "lineCost",
            header: "كلفة السطر",
            accessorFn: (m) => fmt(materialCost(m)),
            meta: { kind: "money" },
            cell: ({ row }) => fmt(materialCost(row.original)),
            footer: () => fmt(materialsCostTotal),
          },
        ] as ColumnDef<MaterialRow, unknown>[])
      : []),
  ];

  return (
    <div className="space-y-2.5 max-w-5xl">
      <PageHeader
        title="طلب خدمة"
        backHref="/work-orders"
        backLabel="رجوع للقائمة"
        actions={<>
          <FulfillmentSourceActions workOrderId={workOrderId} branchId={data.branchId} prepare={data.status === "READY"} aftercare={data.status === "DELIVERED"} />
          <CopyAsMenu
            label="نَسخ التَفاصيل"
            plain={formatWorkOrderAsWhatsApp(workOrderCopyPayload)}
            whatsapp={formatWorkOrderAsWhatsApp(workOrderCopyPayload)}
          />
          <Button
            variant="outline"
            size="sm"
            className="gap-1"
            disabled={!data.customerPhone}
            title={data.customerPhone ? "فتح واتساب برسالة تحديث حالة جاهزة للعميل" : "لا رقم هاتف مسجَّل للعميل"}
            onClick={() => openWhatsApp(data.customerPhone, buildWorkOrderStatusMessage({
              orderNumber: data.orderNumber,
              title: data.title,
              status: data.status,
              customerName: data.customerName,
              quantity: data.quantity,
              dueDate: data.dueDate ? String(data.dueDate) : null,
              amountDue: remainingDue.toFixed(2),
              // Slice E (٢٩/٨/٢٦): إجماليّ التوصيل صريحٌ في الرسالة عند الجهوزيّة.
              hasDelivery: data.hasDelivery,
              deliveryFee: data.deliveryCost ?? "0",
              deliveryFeeCollection: data.deliveryFeeCollection ?? "COURIER",
            }))}
          >
            <MessageCircle className="h-3.5 w-3.5" />
            تحديث للعميل
          </Button>
          <Button variant="outline" size="sm" onClick={() => printWoFromCard(data)}>طباعة A4</Button>
          <Button variant="outline" size="sm" className="gap-1" onClick={() => printWoThermalFromCard(data)}>
            <Printer className="h-3.5 w-3.5" />
            طباعة حرارية
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="gap-1"
            title="ملصق شحن يُلصَق على الطرد (بالقياس المحفوظ — الافتراضي ٨٠×١٢٠مم)"
            onClick={async () => {
              const res = await printShippingLabel({
                orderNumber: data.orderNumber,
                customerName: data.customerName,
                customerPhone: data.customerPhone,
                governorate: null,
                addressText: data.deliveryAddress ?? null,
                total: remainingDue.toFixed(2),
                createdAt: data.createdAt,
                items: [{ productName: data.title, unitName: "", quantity: String(data.quantity) }],
              });
              if (!res.ok) notify.err("افسح مانع النوافذ المنبثقة لطباعة ملصق الشحن");
            }}
          >
            <Truck className="h-3.5 w-3.5" />
            ملصق شحن
          </Button>
        </>}
      />

      {/* م٢ ق١١ — «الخطوة التالية» لأمر الشغل. `assigneeName` يمرّ إلى الرقاقة كي تعرض
          اسمَ الفنّيّ المُسنَد بدل «الموظّف المُسنَد» العامّ حين تكون الملكيّة USER. */}
      <NextActionChip
        nextAction={data.nextAction ?? null}
        terminalReason={data.nextActionReason ?? null}
        userName={data.assigneeName}
      />
      {data.kanbanState === "BLOCKED" && data.status !== "DELIVERED" && data.status !== "CANCELLED" && (
        <WorkOrderBlockedBanner
          blockedReason={data.blockedReason}
          canUnblock={canStartWorkOrder || canMarkReady}
          isPending={unblockKanban.isPending}
          onUnblock={() => unblockKanban.mutate({ workOrderId, kanbanState: "NORMAL" })}
        />
      )}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-bold flex items-center justify-between gap-2">
            <span className="truncate">{data.title}</span>
            <span className="flex shrink-0 items-center gap-1.5">
              {/* التمييز البصريّ «مُعدَّل» (طلب المالك ١٧/٨) — من عمودٍ مخصَّص لتحرير البنود،
                  لا من `updatedAt` (ذاك يتحرّك مع كل كتابة فيصير كلُّ أمرٍ «معدَّلاً»). */}
              {Number(data.materialsEditCount ?? 0) > 0 && (
                <span
                  className="rounded-full bg-[var(--sem-warn-bg)] px-2.5 py-0.5 text-xs font-medium text-[var(--sem-warn)]"
                  title={`عُدِّلت بنوده ${data.materialsEditCount} مرّة${data.materialsEditedByName ? ` — آخرها ${data.materialsEditedByName}` : ""}`}
                >
                  مُعدَّل
                  {Number(data.materialsEditCount) > 1 ? ` ×${data.materialsEditCount}` : ""}
                </span>
              )}
              <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${workOrderStatusBadgeCls(data.status)}`}>
                {displayStatus}
              </span>
              {(() => {
                const timing = computeOrderLifecycleTiming(data);
                if (timing.state === "UNKNOWN") return null;
                return (
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-medium inline-flex items-center gap-1 ${
                      timing.state === "RUNNING"
                        ? "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
                        : "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]"
                    }`}
                    title={timing.tooltip}
                  >
                    {timing.state === "RUNNING" ? (
                      <Clock aria-hidden className="size-3.5 animate-pulse" />
                    ) : (
                      <CheckCircle2 aria-hidden className="size-3.5" />
                    )}
                    {timing.badgeLabel}
                  </span>
                );
              })()}
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {/* مسارُ الطلب أوّلاً: أين نحن وما التالي ولِمَ توقّفنا — قبل أيّ تفصيل. */}
          <WorkOrderFlowStepper steps={flowSteps} />
          <div className="grid gap-4 lg:grid-cols-12">
            {/* سياق الأمر — كان فقيراً (رقم/عميل/كمية/استحقاق فقط) رغم أنّ الخادم يُعيد القناة
             *  والأولوية والمنفّذ وتاريخ الإنشاء والتوصيل بلا استهلاك في الشاشة. */}
            <div className="lg:col-span-7 grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2.5 text-xs content-start">
              <Field label="رقم الأمر"><CopyInline value={data.orderNumber} successMessage="تم نَسخ رَقم الأَمر" /></Field>
              <Field label="العميل">{data.customerName ?? "عميل نقدي"}</Field>
              <Field label="الكمية">{formatQuantity(data.quantity)}</Field>
              <Field label="الاستحقاق">{data.dueDate ? String(data.dueDate).slice(0, 10) : "—"}</Field>
              <Field label="قناة الاستلام"><ChannelBadge channel={data.receptionChannel} handle={data.channelHandle} /></Field>
              <Field label="عداد الوقت / المدة">
                {(() => {
                  const timing = computeOrderLifecycleTiming(data);
                  if (timing.state === "UNKNOWN") return "—";
                  return (
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums ${
                        timing.state === "RUNNING"
                          ? "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
                          : "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]"
                      }`}
                      title={timing.tooltip}
                    >
                      {timing.state === "RUNNING" ? (
                        <Clock aria-hidden className="size-3 animate-pulse" />
                      ) : (
                        <CheckCircle2 aria-hidden className="size-3" />
                      )}
                      {timing.badgeLabel}
                    </span>
                  );
                })()}
              </Field>
              {/* ش٥ (0220): الزبون يرى **طلباً واحداً** — والأمرُ كان لا يعرف إخوته، فيُشحَن
                  نصفُ الطلب صامتاً بينما نصفُه الآخر لم يبدأ. */}
              {data.siblings && data.siblings.total > 1 && (
                <Field label="ضمن الطلب">
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <span className="font-mono" dir="ltr">{data.siblings.draftNumber ?? `#${data.siblings.draftId}`}</span>
                    <span
                      className={
                        data.siblings.ready === data.siblings.total
                          ? "rounded-full bg-[var(--sem-pos-bg)] px-2 py-0.5 text-2xs font-extrabold text-[var(--sem-pos)]"
                          : "rounded-full bg-[var(--sem-warn-bg)] px-2 py-0.5 text-2xs font-extrabold text-[var(--sem-warn)]"
                      }
                    >
                      {data.siblings.ready}/{data.siblings.total} جاهزة
                    </span>
                  </span>
                  <div className="mt-1 flex flex-col gap-0.5">
                    {data.siblings.items
                      .filter((it) => Number(it.id) !== Number(data.id))
                      .map((it) => (
                        <a
                          key={it.id}
                          href={`/work-orders/${it.id}`}
                          className="text-2xs text-muted-foreground hover:text-foreground hover:underline"
                        >
                          <span className="font-mono" dir="ltr">{it.orderNumber}</span> — {it.title}
                          <span className="ms-1">({workOrderStatusLabel(it.status)})</span>
                        </a>
                      ))}
                  </div>
                </Field>
              )}
              <Field label="الأولوية">{PRIORITY_LABEL[data.priority ?? "NORMAL"] ?? data.priority}</Field>
              <Field label="المنفّذ المسؤول">{data.assigneeName ?? "غير مُسنَد"}</Field>
              <Field label="تاريخ الإنشاء">{fmtDateTime(data.createdAt)}</Field>
              {data.hasDelivery && <Field label="عنوان التوصيل">{data.deliveryAddress ?? "—"}</Field>}
            </div>

            <div className="lg:col-span-5 min-w-[260px] rounded-lg border bg-muted/30 p-3 space-y-2 text-xs self-start">
              <SummaryRow label="سعر البيع" value={data.salePrice} strong />
              {/*
                تنبيه: `SummaryRow` **يُنسّق بنفسه** (`fmtAr` ⇒ `D(value)`)، فتمريرُ نصٍّ منسَّقٍ سلفاً
                يُسقط الشاشة كلَّها: القيمة كانت «ناقص + fmt(العربون)» = «−70,000» بإشارةِ ناقصٍ
                يونيكوديّة (U+2212) وفاصلةِ آلاف ⇒ `DecimalError: Invalid argument` يبتلعه حدُّ
                الخطأ فيُظهر «حدث خطأ غير متوقّع» مكانَ الصفحة بأكملها.
                ⇒ أيُّ أمرِ شغلٍ بعربونٍ موجب كان **يتعذّر فتح تفاصيله إطلاقاً**.
                وبقيّةُ النداءات تُمرّر القيمةَ خامّاً؛ فلتُمرَّر هذه خامّةً سالبةً كذلك.
              */}
              {D(data.deposit ?? 0).gt(0) && (
                <SummaryRow label="العربون المقبوض" value={D(data.deposit ?? 0).neg().toFixed(2)} />
              )}
              {/* Slice D (٢٩/٨/٢٦): إظهار «إجمالي ما سيدفعه العميل» شاملاً التوصيل في بطاقة الأمر —
                  بلاغ المالك: «يجب أن يعلم الزبون بالمبلغ الكلي النهائي شاملاً التوصيل». يظهر عند
                  التوصيل بأجرةٍ موجبة، ويُحسَب بحسب `feeCollection`: COURIER يجمع، COUNTER/SHOP لا. */}
              {data.hasDelivery && D(data.deliveryCost ?? 0).gt(0) && (() => {
                const feeCollection = (data.deliveryFeeCollection ?? "COURIER") as "COURIER" | "COUNTER" | "SHOP";
                const feeLabel = feeCollection === "COURIER" ? "أجرة التوصيل (المندوب يقبضها)"
                  : feeCollection === "COUNTER" ? "أجرة التوصيل (قُبضت أمانةً)"
                  : "أجرة التوصيل (تتحمّلها المكتبة)";
                const remaining = computeWorkOrderRemainingDue(data);
                const customerPays = feeCollection === "COURIER" ? remaining.plus(D(data.deliveryCost ?? 0)) : remaining;
                return (
                  <>
                    <SummaryRow label={feeLabel} value={data.deliveryCost ?? "0"} />
                    <div className="flex justify-between border-t border-[var(--sem-info)] pt-2 text-base font-black text-[var(--sem-info)]">
                      <span>يدفعه العميل</span>
                      <span dir="ltr" className="tabular-nums">{fmt(customerPays.toFixed(2))} د.ع</span>
                    </div>
                  </>
                );
              })()}
              {showCost && <SummaryRow label="كلفة المواد" value={data.materialsCost} />}
              {showCost && <SummaryRow label="كلفة العمالة" value={data.laborCost} />}
            </div>
          </div>

          {data.customizationText && (
            <div className="rounded-md bg-muted/40 p-3 text-sm">
              <div className="text-xs text-muted-foreground mb-1">التخصيص</div>
              <div className="whitespace-pre-wrap">{data.customizationText}</div>
            </div>
          )}

          {/* **ملفّ التصميم** — كان الخادم يُرسل `images` والشاشة تُهملها كلّياً (صفر استعمال
              في ٦٨٣ سطراً)، فيقف الفنّيّ أمام أمرٍ لا يرى تصميمه. النسخةُ العليا أوّلاً،
              والسابقةُ تُعرَض مطويّةً — سجلٌّ بلا حذف. */}
          <DesignFileCard images={(data.images ?? []) as never} workOrderId={Number(data.id)} pinnedRevision={data.designPinnedRevision ?? null} canEdit={canSetDesign && data.status !== "DELIVERED" && data.status !== "CANCELLED"} />
        </CardContent>
      </Card>

      {/* بطاقة دورة حياة التوصيل وإسناد المندوب والتحصيل */}
      <WorkOrderDeliverySection
        data={data}
        role={role}
        onInvalidate={() => {
          void utils.workOrders.invalidate();
          void refresh();
        }}
      />

      {editingMaterials ? (
        <WorkOrderMaterialsEditor
          workOrderId={data.id}
          version={Number(data.version)}
          branchId={Number(data.branchId)}
          orderNumber={data.orderNumber}
          status={data.status}
          initial={data.materials.map((m) => ({
            variantId: Number(m.variantId),
            baseQuantity: Number(m.baseQuantity),
            productName: variantDisplayName({
              productName: m.productName ?? "",
              variantName: m.variantName,
              color: m.color,
              size: m.size,
              variantKind: m.variantKind,
              sku: m.sku,
            }),
            sku: m.sku ?? "",
          }))}
          onSaved={async () => { setEditingMaterials(false); await refresh(); }}
          onCancel={() => setEditingMaterials(false)}
        />
      ) : (
      <Card>
        <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
          <CardTitle className="text-base">المواد</CardTitle>
          {/* التعديل متاحٌ ما لم يُسلَّم الأمر أو يُلغَ — نفس ما يفرضه الخادم، فلا زرٌّ يقود لرفض. */}
          {(data.status === "RECEIVED" ? canSetMaterials : canRequestCommercialControl) && data.status !== "DELIVERED" && data.status !== "CANCELLED" && (
            <Button size="sm" variant="outline" onClick={() => setEditingMaterials(true)}>
              تعديل البنود
            </Button>
          )}
        </CardHeader>
        <CardContent className="p-0">
          {/* مُضمَّن: العنوان في رأس البطاقة، وبنود المواد تُقرأ كاملةً بلا بحثٍ ولا ترقيم.
              صفّ «إجمالي كلفة المواد» صار `footer` على العمودَين فيقع المبلغ تحت عموده. */}
          <DataTable<MaterialRow>
            embedded
            searchable={false}
            bounded={false}
            pageSize={Infinity}
            columns={materialColumns}
            data={data.materials}
            emptyText="لا مواد مرفقة (أمر طباعة/خدمة صرفة)."
          />
        </CardContent>
      </Card>
      )}

      {data.status === "READY" && (
        <WorkOrderDeliveryPaymentCard
          salePrice={data.salePrice}
          deposit={data.deposit}
          remainingDue={remainingDue}
          payAmount={payAmount}
          setPayAmount={setPayAmount}
          payMethod={payMethod}
          setPayMethod={setPayMethod}
          payReference={payReference}
          setPayReference={setPayReference}
          deliveryMgrApproval={deliveryMgrApproval}
          canSelfApproveDebt={role === "admin" || role === "manager"}
          deliveryAddToDebt={deliveryAddToDebt}
          onToggleSelfDebt={(next) => {
            setDeliveryAddToDebt(next);
            if (!next) setDeliveryMgrApproval(null);
            setError("");
          }}
          onClearMgrApproval={() => {
            setDeliveryMgrApproval(null);
            setDeliveryAddToDebt(false);
          }}
          onRequestMgrApproval={() => setShowDeliveryMgrApproval(true)}
          externalPaymentConfirmed={payMethod === "CASH" || !D(payAmount || "0").gt(0) || woExtProof?.fingerprint === `${data.branchId}|${payMethod}|${D(payAmount || "0").toFixed(2)}|${payReference.trim().toUpperCase()}`}
          externalPaymentPending={initiateExtM.isPending || confirmExtM.isPending}
          externalPaymentError={woExtError}
          onConfirmExternalPayment={async () => {
            setWoExtError(null);
            if (payMethod === "CASH" || payMethod === "CHECK" || !D(payAmount || "0").gt(0) || !payReference.trim()) return;
            try {
              const deviceId = await getDeviceCode();
              const amt = D(payAmount || "0").toFixed(2);
              const reqKey = deliverRequestIdRef.current ?? (deliverRequestIdRef.current = newClientRequestId());
              const init = await initiateExtM.mutateAsync({ branchId: Number(data.branchId), method: payMethod, channel: "SALES_COLLECTION", amount: amt, reference: payReference.trim(), requestId: `${reqKey}:${payMethod}:${amt}`, deviceId });
              await confirmExtM.mutateAsync({ branchId: Number(data.branchId), attemptId: init.attemptId, deviceId, channel: "SALES_COLLECTION" });
              setWoExtProof({ attemptId: init.attemptId, deviceId, fingerprint: `${data.branchId}|${payMethod}|${amt}|${payReference.trim().toUpperCase()}` });
            } catch (err) { setWoExtError(err instanceof Error ? err.message : "تعذر تاكيد عملية الدفع الخارجي"); }
          }}
        />
      )}

      {/* باركود + QR تذكرة طلب الخدمة */}
      {data.qrPayload && (
        <Card>
          <CardHeader><CardTitle className="text-base">باركود طلب الخدمة</CardTitle></CardHeader>
          <CardContent className="flex justify-center py-4">
            <BarcodeDisplay
              barcodeSet={{
                barcode128: data.orderNumber,
                qrPayload: data.qrPayload,
                displayLabel: `طلب خدمة: ${data.orderNumber}${data.customerName ? `\nالعميل: ${data.customerName}` : ""}`,
              }}
              size="md"
            />
          </CardContent>
        </Card>
      )}

      {/* الخطّ الزمنيّ للأمر (٢٨/٨/٢٦): كان مضمّناً في WorkOrders.tsx وWorkOrderStation فقط —
          شاشة التفاصيل الأساسيّة بلا تاريخٍ للأمر، فالفنّي/الكاشير يفتحان صفحةً لا تُخبرهم متى
          سُحب/بُدئ/جُهِّز/سُلّم. يقرأ من workOrders.timeline بعد أن صار صادقاً كاملاً في PR #851. */}
      <WorkOrderTimelineCard workOrderId={workOrderId} statusHue={workOrderStatusHue(data.status)} />

      {cancellationRefundStatus.isError && (
        <ErrorState
          className="rounded-md border p-4"
          message="تعذّر التحقق من حالة ردّ مبالغ الإلغاء؛ لا يمكن افتراض عدم وجود مبلغ معلّق."
          onRetry={() => void cancellationRefundStatus.refetch()}
        />
      )}

      {durableRefundNotice && (
        <div
          role="status"
          className={cn(
            "rounded-md border p-3 text-sm",
            durableRefundNotice.awaitingOwner
              ? "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
              : "border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]",
          )}
        >
          <div className="font-bold">{durableRefundNotice.title}</div>
          <div>{durableRefundNotice.description}</div>
        </div>
      )}
      {partialDispatchMessage && (
        <div role="alert" className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-sm text-[var(--sem-warn)]">
          <p>{partialDispatchMessage}</p>
          <Button
            type="button"
            size="sm"
            className="mt-2"
            disabled={deliver.isPending}
            onClick={() => { deliverWinRef.current = preopenDocumentWindow(); deliver.mutate({
              workOrderId,
              clientRequestId: deliverRequestIdRef.current ?? (deliverRequestIdRef.current = newClientRequestId()),
              partialDispatchConfirmed: true,
              ...(payAmount && D(payAmount).gt(0)
                ? { payment: { amount: D(payAmount).toFixed(2), method: payMethod, reference: payMethod !== "CASH" ? payReference.trim() : undefined, ...(payMethod !== "CASH" && woExtProof ? { externalPaymentAttemptId: woExtProof.attemptId, externalPaymentDeviceId: woExtProof.deviceId } : {}) } }
                : {}),
              addToCustomerDebt: deliveryAddToDebt,
              managerApproval: deliveryMgrApproval ?? undefined,
            }); }}
          >
            {deliver.isPending ? "جارٍ التنفيذ…" : "أقرّ التسليم الجزئي"}
          </Button>
        </div>
      )}
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          <p>{error}</p>
          {cancelOutcomeUncertain && canRequestCancel && (
            <Button
              type="button"
              variant="outline"
              className="mt-2"
              disabled={cancel.isPending || requestControl.isPending}
              onClick={() => {
                const attempt = recoverCancelAttempt();
                if (!attempt) {
                  setError("تعذّر استعادة حمولة المحاولة السابقة كاملةً؛ حدّث الصفحة وتحقق من حالة الأمر قبل أي إجراء.");
                  return;
                }
                if (attempt.kind === "DIRECT") { cancelWinRef.current = preopenDocumentWindow(); cancel.mutate(attempt.input); }
                else requestControl.mutate(attempt.input);
              }}
            >
              {cancel.isPending || requestControl.isPending ? "جارٍ التحقق…" : "إعادة التحقق والمحاولة الآمنة"}
            </Button>
          )}
        </div>
      )}
      {done && !durableRefundNotice && (
        <p
          role="status"
          className={cn(
            "rounded-md border p-3 text-sm",
            awaitingOwnerRefund
              ? "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
              : "border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]",
          )}
        >
          {done}
        </p>
      )}

      <div className="flex gap-2 flex-wrap">
        {canClaimWorkOrder && data.status === "RECEIVED" && data.assignedTo == null && (
          <Button variant="secondary" onClick={() => claim.mutate({ workOrderId })} disabled={claim.isPending || start.isPending}>
            {claim.isPending ? "جارٍ…" : "سحب الأمر"}
          </Button>
        )}
        {canReleaseWorkOrder && data.status === "RECEIVED" && data.assignedTo != null && Number(data.assignedTo) === Number(me.data?.id) && (
          <Button variant="outline" onClick={() => release.mutate({ workOrderId })} disabled={release.isPending || start.isPending}>
            {release.isPending ? "جارٍ…" : "أعد إلى الطابور"}
          </Button>
        )}
        {canStartWorkOrder && data.status === "RECEIVED" && (
          <Button
            onClick={async () => {
              const hasNoMaterials = (data.materials ?? []).length === 0;
              if (!(await confirm({
                variant: "warning",
                title: hasNoMaterials ? "تأكيد بدء خدمة بلا خامات مخزنية" : "بدء تنفيذ طلب الخدمة",
                description: hasNoMaterials
                  ? `لا توجد خامات مخزنية محدّدة على أمر «${data.title}» (${data.orderNumber}). هل تؤكّد أن الأمر خدمة خالصة بلا استهلاك خامات وتريد بدء التنفيذ بتكلفة مواد صفرية؟`
                  : `سيبدأ تنفيذ أمر «${data.title}» (${data.orderNumber}) وتُخصم المواد من المخزون. هل تريد المتابعة؟`,
                confirmText: hasNoMaterials ? "تأكيد خدمة بلا خامات" : "بدء التنفيذ",
              }))) return;
              start.mutate(hasNoMaterials ? { workOrderId, confirmZeroMaterials: true } : { workOrderId });
            }}
            disabled={start.isPending}
          >
            {start.isPending ? "جارٍ…" : "بدء التنفيذ (خصم المواد)"}
          </Button>
        )}
        {canMarkReady && data.status === "IN_PROGRESS" && (
          <Button
            onClick={async () => {
              if (!(await confirm({
                variant: "info",
                title: "وضع علامة جاهز للتسليم",
                description: `سيُعلَّم أمر «${data.title}» (${data.orderNumber}) كجاهز للتسليم. هل تريد المتابعة؟`,
                confirmText: "وضع علامة جاهز",
              }))) return;
              markReady.mutate({ workOrderId });
            }}
            disabled={markReady.isPending}
          >
            {markReady.isPending ? "جارٍ…" : "وضع علامة جاهز"}
          </Button>
        )}
        {/*
          **الإسنادُ في مكانه** (١/٩/٢٦): كان الزرُّ ينقل إلى `/delivery` ثمّ يبحث الموظّفُ عن
          طلبه في طابور «جاهز للإرسال» ليفتح الحوارَ نفسه — شاشتان وبحثٌ لعملٍ يعرف صاحبَه.
          الحوارُ هو `DispatchDialog` عينه (لا ازدواجَ منطق) ومسارُ الخادم `delivery.dispatch`
          نفسه ببوّابته نفسها. ورابطُ لوحة التوصيل يبقى لمن يريد الطابور كلَّه.
        */}
        {canDispatchDelivery && data.status === "READY" && data.hasDelivery && !data.consignmentId && (
          <>
            <Button onClick={() => setDispatchOpen(true)} disabled={dispatchMut.isPending}>
              <Truck aria-hidden className="me-1 size-4" />
              {dispatchMut.isPending ? "جارٍ الإسناد…" : "إسناد لمندوب التوصيل"}
            </Button>
            <Button asChild variant="ghost">
              <Link href="/delivery">لوحة التوصيل</Link>
            </Button>
          </>
        )}
        {canDeliverWorkOrder && data.status === "READY" && !data.hasDelivery && (
          <Button
            onClick={async () => {
              const payAmountD = D(payAmount || "0");
              const payNow = payAmountD.gt(0);
              const unpaidRemainder = positiveDiff(remainingDue.toFixed(2), payAmountD.toFixed(2));
              const hasUnpaidRemainder = unpaidRemainder.gt(0);
              const canSelfApproveDebt = role === "admin" || role === "manager";
              if (hasUnpaidRemainder && (!deliveryAddToDebt || (!canSelfApproveDebt && !deliveryMgrApproval))) {
                setError(`لا يمكن تسليم الطلب بمتبقٍ غير مستحصل (${fmt(unpaidRemainder.toFixed(2))} د.ع) دون اعتماد المسؤول لإضافته إلى ذمة العميل.`);
                return;
              }
              if (!isPosPaymentMethodEnabled(payMethod)) {
                setError(posPaymentRejectionMessage(payMethod));
                return;
              }
              // الخادم يرفض دفعاً غير نقديّ بلا مرجع (deliver.ts superRefine) — نتحقّق مبكراً بدل
              // فشل التسليم بخطأ zod عامّ بعد تأكيد المستخدم.
              if (payNow && payMethod !== "CASH" && !payReference.trim()) {
                setError("مرجع العملية مطلوب لدفعة غير نقدية.");
                return;
              }
              if (payNow && payMethod !== "CASH" && woExtProof?.fingerprint !== `${data.branchId}|${payMethod}|${payAmountD.toFixed(2)}|${payReference.trim().toUpperCase()}`) {
                setError("اكد نجاح عملية الدفع الخارجي من بطاقة الدفع اولا قبل التسليم.");
                return;
              }
              if (!(await confirm({
                variant: "danger",
                title: "تسليم طلب الخدمة وإصدار الفاتورة",
                description: `سيُسلَّم أمر «${data.title}» (${data.orderNumber}) وتُصدر فاتورة بقيمة ${fmt(data.salePrice)}${payNow ? ` مع دفعة ${fmt(payAmountD.toFixed(2))}` : " (آجل بالكامل)"}. لا يمكن التراجع. اكتب «تسليم» للتأكيد.`,
                confirmText: "تسليم وإصدار فاتورة",
                requireText: "تسليم",
              }))) return;
              deliverWinRef.current = preopenDocumentWindow();
              deliver.mutate({
                workOrderId,
                clientRequestId: deliverRequestIdRef.current ?? (deliverRequestIdRef.current = newClientRequestId()),
                payment: payNow ? { amount: payAmountD.toFixed(2), method: payMethod, reference: payMethod !== "CASH" ? payReference.trim() : undefined, ...(payMethod !== "CASH" && woExtProof ? { externalPaymentAttemptId: woExtProof.attemptId, externalPaymentDeviceId: woExtProof.deviceId } : {}) } : undefined,
                partialDispatchConfirmed: false,
                addToCustomerDebt: deliveryAddToDebt,
                managerApproval: deliveryMgrApproval ?? undefined,
              });
            }}
            disabled={deliver.isPending}
          >
            {deliver.isPending ? "جارٍ…" : "تسليم وإصدار فاتورة"}
          </Button>
        )}
        {/* Slice C: زرّ «تغيير طريقة التسليم» يظهر لكاشير/مدير قبل التسليم/الإرسال (لا إرسالية حيّة).
            إذا كان الطلب مسنَداً لمندوب فعلياً (consignmentId) يُخفى — التحويل يمرّ من إلغاء الإسناد أوّلاً. */}
        {canSetDeliveryMethod && (data.status === "RECEIVED" || data.status === "IN_PROGRESS" || data.status === "READY") && !data.consignmentId && (
          <Button variant="outline" onClick={() => setReclassifyOpen(true)} disabled={setDeliveryMethodMut.isPending}>
            <Truck aria-hidden className="me-1 size-4" />
            {data.hasDelivery ? "تحويل لاستلامٍ مباشر" : "تحويل إلى توصيل"}
          </Button>
        )}
        {(cancelDirectAllowed || canRequestCancel) && data.invoiceId == null && (data.status === "RECEIVED" || data.status === "IN_PROGRESS" || data.status === "READY") && (
          <Button
            variant="outline"
            onClick={() => setCancelOpen(true)}
            disabled={cancel.isPending || requestControl.isPending}
          >
            {/* الزرُّ يقول ما سيقع فعلاً: إلغاءٌ فوريّ أم طلبٌ ينتظر مديراً — لا ما يقوله الدور. */}
            {cancel.isPending || requestControl.isPending
              ? "جارٍ…"
              : cancelDirectAllowed ? "إلغاء الأمر" : "طلب إلغاء الأمر"}
          </Button>
        )}
        {canRequestCommercialControl && (data.status === "DELIVERED" || (data.status === "READY" && !data.consignmentId)) && data.invoiceId != null && (
          <ReverseDeliveryRequestDialog
            workOrderId={workOrderId}
            orderNumber={data.orderNumber}
            title={data.title}
            buttonLabel={data.status === "READY" ? "عكس الفاتورة وإعادة فتح / إلغاء الأمر" : "مرتجع / عكس تسليم"}
            onRequested={(message) => {
              setDone(message);
              setError("");
            }}
          />
        )}
        {/* رابط الفاتورة كان يوجّه لقائمة الفواتير العامة بدل الفاتورة المحدَّدة. */}
        {data.invoiceId != null && (
          <Link href={`/invoices/${data.invoiceId}`}><Button variant="outline">فتح الفاتورة #{data.invoiceId}</Button></Link>
        )}
      </div>

      <ReclassifyDeliveryDialog
        order={reclassifyOpen ? {
          id: workOrderId,
          orderNumber: data.orderNumber,
          title: data.title,
          hasDelivery: data.hasDelivery,
          deliveryAddress: data.deliveryAddress,
          deliveryPhone: data.deliveryPhone,
          deliveryCost: data.deliveryCost,
          customerPhone: data.customerPhone,
        } : null}
        pending={setDeliveryMethodMut.isPending}
        onClose={() => setReclassifyOpen(false)}
        onConfirm={(payload) => { setDeliveryWinRef.current = preopenDocumentWindow(); setDeliveryMethodMut.mutate({ workOrderId, ...payload }); }}
      />

      <DispatchDialog
        order={dispatchOpen ? {
          id: workOrderId,
          branchId: data.branchId,
          orderNumber: data.orderNumber,
          title: data.title,
          customerName: data.customerName,
          customerPhone: data.customerPhone,
          salePrice: data.salePrice,
          deposit: data.deposit,
          paymentMode: data.paymentMode,
          deliveryAddress: data.deliveryAddress,
          deliveryPhone: data.deliveryPhone,
          deliveryCost: data.deliveryCost,
          deliveryFeeCollection: (data as { deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null }).deliveryFeeCollection ?? null,
          notes: (data as { notes?: string | null; customizationText?: string | null }).notes ?? (data as { customizationText?: string | null }).customizationText ?? null,
        } : null}
        parties={dispatchParties.data ?? []}
        pending={dispatchMut.isPending}
        onClose={() => setDispatchOpen(false)}
        /**
         * **الطردُ لا يخرج بلا أوراقه** (مراجعة Codex P2): `DeliveryHub` و`ReceptionOrderQueue`
         * كلاهما يفتح نافذةَ الملصق **قبل** الطفرة (وإلّا حجبها مانعُ النوافذ لأنّها لم تعد
         * ردّاً على نقرة) ثمّ يطبع ملصقَ الشحن وبوليصةَ التوصيل. مسارٌ ثالثٌ يُنشئ الإرسالية
         * ولا يطبع يترك الموظّف بطردٍ مُسنَدٍ بلا مستند — فيبحث عن شاشةٍ أخرى ليطبع يدوياً،
         * وهو نقيضُ تقليل النقرات. نفسُ الدالّتين المشتركتين، بلا ازدواج منطق.
         */
        onConfirm={async ({ partyId, fee, recipientName, recipientPhone, deliveryAddress, notes, assignedUserId, externalTrackingRef, collectCreditOnDelivery }) => {
          const party = (dispatchParties.data ?? []).find((p) => Number(p.id) === partyId);
          const labelWin = preopenShippingLabelWindow(), slipWin = preopenDocumentWindow();
          try {
            const r = await dispatchMut.mutateAsync({
              workOrderId,
              partyId,
              deliveryFee: fee,
              recipientName: recipientName || undefined,
              recipientPhone: recipientPhone || undefined,
              deliveryAddress: deliveryAddress || data.deliveryAddress || undefined,
              notes: notes || undefined,
              clientRequestId: dispatchRequestIdRef.current ?? (dispatchRequestIdRef.current = newClientRequestId()),
              assignedUserId,
              externalTrackingRef,
              collectCreditOnDelivery,
            });
            const printable = {
              orderNumber: data.orderNumber,
              title: data.title,
              quantity: Number(data.quantity),
              salePrice: data.salePrice,
              deposit: data.deposit ?? null,
              customerName: (recipientName || data.customerName) ?? null,
              customerPhone: (recipientPhone || data.customerPhone) ?? null,
              deliveryAddress: (deliveryAddress || data.deliveryAddress) ?? null,
              deliveryCost: data.deliveryCost ?? null,
              deliveryFeeCollection: (data as { deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null }).deliveryFeeCollection ?? null,
            };
            void printReadyOrderLabel(printable, {
              partyName: party?.name ?? null,
              trackingNumber: r.consignmentNumber,
              cod: r.codAmount,
              externalTrackingRef,
              into: labelWin,
            });
            printDeliverySlip(printable, party, { ...r, externalTrackingRef }, { into: slipWin });
          } catch {
            // فشلُ الإسناد يُبلَّغ من `onError`؛ هنا نغلق نافذةً فُتحت لمستندٍ لن يوجد.
            labelWin?.close(); slipWin?.close();
          }
        }}
      />

      <CancelWorkOrderDialog
        open={cancelOpen}
        onOpenChange={setCancelOpen}
        workOrderId={workOrderId}
        orderNumber={data.orderNumber}
        title={data.title}
        // الخامة تُعرَض فقط بعد البدء — قبله لا استهلاك، فجدولُ الهدر يكذب لو ظهر.
        materials={
          data.status === "IN_PROGRESS" || data.status === "READY"
            ? (data.materials ?? []).map((m) => ({
                id: Number(m.id),
                name: variantDisplayName({
                  productName: m.productName ?? "",
                  variantName: m.variantName,
                  color: m.color,
                  size: m.size,
                  variantKind: m.variantKind,
                  sku: m.sku,
                }) || m.sku || `#${m.variantId}`,
                baseQuantity: Number(m.baseQuantity),
                unitCost: m.unitCost ?? null,
                lineCost: m.lineCost ?? null,
              }))
            : []
        }
        requiresApproval={cancellationRequiresApproval}
        refundPreflight={approvalRefundPreflight}
        // حالةُ التمهيد تخصّ مسارَ الاعتماد وحده؛ المسارُ المباشر يحمل حالةَ استعلامه بنفسه.
        refundPreflightPending={cancellationRequiresApproval && (controlPreflight.isLoading || controlPreflight.isFetching)}
        refundPreflightError={cancellationRequiresApproval && controlPreflight.isError}
        onRetryRefundPreflight={() => { void controlPreflight.refetch(); }}
        pending={cancel.isPending || requestControl.isPending}
        onConfirm={(d) => {
          const preflight = controlPreflight.data;
          if (!preflight) {
            setError("لا يمكن تنفيذ الإلغاء قبل اكتمال التحقق من نسخة الأمر والنقد والورديات.");
            return;
          }
          const requiresApproval = !workOrderDirectCancellationAllowed(
            me.data, preflight, canCancelDirectly,
          );
          if (requiresApproval) {
            const input: CancelControlInput = {
              requestType: "CANCEL",
              requestKey: newClientRequestId(),
              workOrderId,
              baseVersion: preflight.version,
              reason: d.reason,
              payload: {
                refundShiftId: d.refundShiftId,
                // الرافدُ يعبر مسارَ الاعتماد كذلك — وإلّا كانت الميزةُ غائبةً عن كلّ إلغاءٍ
                // يحتاج ردّاً (controlRequired.cancel صحيحٌ لأيّ أمرٍ بعربون).
                refundRail: d.refundRail,
                refundReference: d.refundReference,
                materials: d.materials,
                confirmAllMaterialsReturnedUsable: d.confirmAllMaterialsReturnedUsable,
              },
            };
            const attempt: PendingCancelAttempt = { kind: "CONTROL_REQUEST", input };
            rememberCancelAttempt(attempt);
            requestControl.mutate(input);
            return;
          }
          const input: CancelInput = {
            workOrderId,
            expectedVersion: preflight.version,
            clientRequestId: newClientRequestId(),
            refundShiftId: d.refundShiftId,
            // رافدُ الردّ ومرجعُه — الخادمُ يفرض المرجع للبطاقة ويضمّهما إلى بصمة الـidempotency.
            refundRail: d.refundRail,
            refundReference: d.refundReference,
            reason: d.reason,
            materials: d.materials,
            confirmAllMaterialsReturnedUsable: d.confirmAllMaterialsReturnedUsable,
          };
          const attempt: PendingCancelAttempt = { kind: "DIRECT", input };
          rememberCancelAttempt(attempt);
          setCancelOpen(false);
          cancelWinRef.current = preopenDocumentWindow();
          cancel.mutate(input);
        }}
      />
      {showDeliveryMgrApproval && (
        <ManagerApprovalDialog
          zIndexClass="z-[110]"
          title="اعتماد مدير — إضافة متبقي طلب لذمة العميل"
          description={`تسليم الطلب مع بقاء ${fmt(positiveDiff(remainingDue.toFixed(2), D(payAmount || "0").toFixed(2)).toFixed(2))} د.ع غير مستحصلة يتطلب موافقة المدير لتحويلها إلى ذمة العميل.`}
          onCancel={() => setShowDeliveryMgrApproval(false)}
          onApprove={(approval) => {
            setDeliveryMgrApproval(approval);
            setDeliveryAddToDebt(true);
            setShowDeliveryMgrApproval(false);
            setError("");
          }}
        />
      )}
    </div>
  );
}
