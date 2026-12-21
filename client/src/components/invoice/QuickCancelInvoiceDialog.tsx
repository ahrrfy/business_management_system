import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ArrowRightLeft, FileWarning, Wallet } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { invoiceStatusLabel } from "@shared/invoiceStatus";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AppSelect } from "@/components/ui/AppSelect";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useInvoiceActionPermissions } from "@/hooks/useInvoiceActionPermissions";
import { D, fmt, fmtAr, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { POS_METHODS as METHODS } from "@/lib/paymentMethod";
import { pickDefaultRefundDrawer } from "@/lib/refundDrawer";
import { preopenDocumentWindow } from "@/lib/printing/brand";
import { printOrderCancellationReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { invalidateFinancialQueries } from "@/lib/realtime/financialQueries";
import { trpc } from "@/lib/trpc";
import ReverseDeliveryRequestDialog from "@/components/workOrders/ReverseDeliveryRequestDialog";

const CANCEL_REASON_PRESETS = [
  "تراجع الزبون",
  "خطأ في الإدخال",
  "تغيير الطلب",
  "طلب مكرر",
] as const;

type CancelMethod = (typeof METHODS)[number]["v"] | "MIXED";

export function resolveDefaultCancelMethod(
  paymentMethod: string | null | undefined,
  refundableByMethod?: Record<string, string>,
): CancelMethod {
  const byMethod = refundableByMethod ?? {};
  const activeKeys = Object.keys(byMethod).filter((k) => D(byMethod[k] ?? "0").gt(0));
  if (paymentMethod === "MIXED" || activeKeys.length > 1) return "MIXED";
  if (activeKeys.length === 1 && METHODS.some((m) => m.v === activeKeys[0])) {
    return activeKeys[0] as CancelMethod;
  }
  if (paymentMethod && METHODS.some((m) => m.v === paymentMethod)) {
    return paymentMethod as CancelMethod;
  }
  return "CASH";
}

export function useInvoiceCancelCashSource(params: {
  open: boolean;
  invoiceId: number | null;
  userId?: number | null;
  userRole?: string | null;
  isOwner?: boolean | null;
  involvesCash: boolean;
  useLimitedCancellation: boolean;
}) {
  const { open, invoiceId, userId, userRole, isOwner, involvesCash, useLimitedCancellation } = params;
  const preflightQ = trpc.refundRails.preflight.useQuery(
    { sourceDocType: "SALE_CANCEL", sourceDocId: invoiceId ?? 0 },
    {
      enabled: open && Boolean(invoiceId && invoiceId > 0),
      staleTime: 0,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  );
  const [cashBucket, setCashBucket] = useState<"DRAWER" | "TREASURY">("DRAWER");
  const [shiftId, setShiftId] = useState<number | null>(null);
  const seededForRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) {
      setCashBucket("DRAWER");
      setShiftId(null);
      seededForRef.current = null;
    }
  }, [open, invoiceId]);

  const preflight = preflightQ.data ?? null;
  useEffect(() => {
    if (!open || !preflight || !invoiceId) return;
    if (seededForRef.current === invoiceId) return;
    seededForRef.current = invoiceId;
    const drawers = preflight.drawers ?? [];
    const preset = pickDefaultRefundDrawer(drawers, userId ?? undefined, userRole ?? undefined, false);
    if (preset != null) setShiftId(preset);
    const anyDrawerFits = drawers.some((d) => d.sufficient);
    if ((drawers.length === 0 || !anyDrawerFits) && preflight.rails?.TREASURY?.available && preflight.treasurySufficient !== false) {
      setCashBucket("TREASURY");
    } else {
      setCashBucket("DRAWER");
    }
  }, [open, preflight, invoiceId, userId, userRole]);

  const isApproverRole = userRole === "admin" || userRole === "manager" || Boolean(isOwner);
  const openDrawers = preflight?.drawers ?? [];
  const validExplicitShiftId =
    shiftId != null && openDrawers.some((d) => d.shiftId === shiftId) ? shiftId : null;
  const effectiveShiftId =
    validExplicitShiftId ?? (openDrawers.length === 1 ? openDrawers[0]!.shiftId : null);
  const selectedDrawer = openDrawers.find((d) => d.shiftId === effectiveShiftId) ?? null;
  const blockReason =
    !useLimitedCancellation && involvesCash && cashBucket === "DRAWER" && openDrawers.length === 0
      ? isApproverRole
        ? "لا توجد وردية نقدية مفتوحة في الفرع — اختر خزينة الفرع أو افتح وردية."
        : "لا توجد وردية نقدية مفتوحة لصرف الاسترداد."
      : !useLimitedCancellation && involvesCash && cashBucket === "DRAWER" && effectiveShiftId == null
        ? "حدد الوردية التي يخرج منها النقد."
        : null;
  const mutationRouting = involvesCash
    ? {
        refundCashBucket: cashBucket,
        ...(cashBucket === "DRAWER" && effectiveShiftId != null ? { refundShiftId: effectiveShiftId } : {}),
      }
    : {};

  return {
    preflight,
    cashBucket,
    setCashBucket,
    shiftId: effectiveShiftId,
    setShiftId,
    isApproverRole,
    openDrawers,
    selectedDrawer,
    blockReason,
    mutationRouting,
    userId,
  };
}

export function InvoiceCancelProvenanceBanner({
  preflight,
}: {
  preflight: ReturnType<typeof useInvoiceCancelCashSource>["preflight"];
}) {
  if (
    !(preflight?.unremittedDeliveryCustody && Number(preflight.unremittedDeliveryCustody) > 0) &&
    !(preflight?.customerDebtRelief && Number(preflight.customerDebtRelief) > 0)
  ) {
    return null;
  }
  return (
    <div className="space-y-1 rounded-md border border-[var(--sem-info)]/40 bg-[var(--sem-info-bg)]/30 px-3 py-2 text-xs">
      {preflight?.unremittedDeliveryCustody && Number(preflight.unremittedDeliveryCustody) > 0 ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">
            عكس عهدة التوصيل لدى {preflight.deliveryPartyName ?? "جهة التوصيل"}
          </span>
          <span dir="ltr" className="font-bold tabular-nums">
            {fmtAr(preflight.unremittedDeliveryCustody)} د.ع
          </span>
        </div>
      ) : null}
      {preflight?.customerDebtRelief && Number(preflight.customerDebtRelief) > 0 ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">
            إسقاط من ذمة العميل{preflight.customerName ? ` (${preflight.customerName})` : ""}
          </span>
          <span dir="ltr" className="font-bold tabular-nums">
            {fmtAr(preflight.customerDebtRelief)} د.ع
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function InvoiceCancelCashSourcePicker({
  state,
  disabled,
  selectId = "quick-cancel-shift",
}: {
  state: ReturnType<typeof useInvoiceCancelCashSource>;
  disabled?: boolean;
  selectId?: string;
}) {
  const {
    preflight,
    cashBucket,
    setCashBucket,
    shiftId,
    setShiftId,
    isApproverRole,
    openDrawers,
    selectedDrawer,
    blockReason,
    userId,
  } = state;
  return (
    <div className="space-y-2 rounded-md border bg-background p-2.5">
      <Label className="inline-flex items-center gap-1.5 text-xs font-bold">
        <Wallet aria-hidden className="size-3.5" />
        من أين يخرج النقد؟
      </Label>
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={() => setCashBucket("DRAWER")}
          disabled={disabled}
          aria-pressed={cashBucket === "DRAWER"}
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-bold transition-colors ${
            cashBucket === "DRAWER"
              ? "border-transparent bg-primary text-primary-foreground"
              : "hover:bg-muted"
          }`}
        >
          <ArrowRightLeft aria-hidden className="size-3" />
          درج الوردية
        </button>
        {isApproverRole && (
          <button
            type="button"
            onClick={() => setCashBucket("TREASURY")}
            disabled={disabled}
            aria-pressed={cashBucket === "TREASURY"}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-bold transition-colors ${
              cashBucket === "TREASURY"
                ? "border-transparent bg-primary text-primary-foreground"
                : "hover:bg-muted"
            }`}
          >
            <ArrowRightLeft aria-hidden className="size-3" />
            خزينة الفرع
          </button>
        )}
      </div>

      {cashBucket === "DRAWER" ? (
        openDrawers.length === 0 ? (
          <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-2 text-xs text-[var(--sem-warn)]">
            لا توجد وردية نقدية مفتوحة في الفرع حاليا — يمكنك اختيار خزينة الفرع لصرف الاسترداد.
          </div>
        ) : openDrawers.length === 1 ? (
          <div className="rounded-md border bg-muted/30 px-2.5 py-2 text-xs">
            <div className="font-bold text-foreground">
              وردية #{openDrawers[0].shiftId} — {openDrawers[0].userName}
              {openDrawers[0].isSourceShift ? " (وردية قبض الفاتورة)" : ""}
            </div>
            {openDrawers[0].expectedCash != null ? (
              <div className="mt-0.5 text-muted-foreground">
                النقد المتاح في الدرج:{" "}
                <span dir="ltr" className="font-bold tabular-nums text-foreground">
                  {fmtAr(openDrawers[0].expectedCash)}
                </span>{" "}
                د.ع
              </div>
            ) : null}
          </div>
        ) : (
          <div className="space-y-1">
            <Label htmlFor={selectId} className="text-xs">
              حدد الوردية المفتوحة
            </Label>
            <AppSelect
              id={selectId}
              size="sm"
              className="text-xs font-bold"
              value={shiftId != null ? String(shiftId) : ""}
              onValueChange={(v) => setShiftId(v ? Number(v) : null)}
            >
              <option value="">اختر الوردية...</option>
              {openDrawers.map((sh) => (
                <option key={sh.shiftId} value={String(sh.shiftId)}>
                  وردية #{sh.shiftId} — {sh.userName}
                  {sh.isSourceShift ? " (وردية قبض الفاتورة)" : ""}
                  {sh.expectedCash != null ? ` · النقد المتاح ${fmtAr(sh.expectedCash)} د.ع` : ""}
                </option>
              ))}
            </AppSelect>
          </div>
        )
      ) : (
        <div className="rounded-md border bg-muted/30 px-2.5 py-2 text-xs">
          <div className="font-bold text-foreground">خزينة الفرع الإدارية</div>
          {preflight?.treasuryCash != null ? (
            <div className="mt-0.5 text-muted-foreground">
              النقد المتاح في الخزينة:{" "}
              <span dir="ltr" className="font-bold tabular-nums text-foreground">
                {fmtAr(preflight.treasuryCash)}
              </span>{" "}
              د.ع
            </div>
          ) : null}
          {!isApproverRole ? (
            <div className="mt-0.5 text-muted-foreground">
              سيُرسل طلب إلغاء بالصرف من خزينة الفرع لاعتماد المدير.
            </div>
          ) : null}
        </div>
      )}

      {cashBucket === "DRAWER" && selectedDrawer && selectedDrawer.sufficient === false ? (
        <div className="rounded-md bg-[var(--sem-warn-bg)] px-2.5 py-1.5 text-xs text-[var(--sem-warn)]">
          النقد المتاح في هذه الوردية أقل من المطلوب — اختر وردية أخرى أو خزينة الفرع.
        </div>
      ) : null}

      {!isApproverRole &&
      cashBucket === "DRAWER" &&
      selectedDrawer &&
      userId != null &&
      selectedDrawer.userId !== userId ? (
        <div className="text-xs text-muted-foreground">
          اختيار وردية موظف آخر يُرسل كطلب إلغاء لاعتماد المدير.
        </div>
      ) : null}

      {blockReason ? (
        <div className="rounded-md bg-[var(--sem-warn-bg)] px-2.5 py-1.5 text-xs font-bold text-[var(--sem-warn)]">
          {blockReason}
        </div>
      ) : null}
    </div>
  );
}

export interface QuickCancelInvoiceDialogProps {
  invoiceId: number | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess?: (message: string) => void;
  onSwitchToReturn?: (invoiceId: number) => void;
}

export function QuickCancelInvoiceDialog(props: QuickCancelInvoiceDialogProps) {
  if (!props.open || !props.invoiceId) return null;
  return <QuickCancelInvoiceDialogInner {...props} />;
}

function QuickCancelInvoiceDialogInner({
  invoiceId,
  open,
  onOpenChange,
  onSuccess,
  onSwitchToReturn,
}: QuickCancelInvoiceDialogProps) {
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const me = trpc.auth.me.useQuery();
  const {
    canCancelInvoice,
    canCancelUnpaidCodInvoice,
    canReverseWorkOrder,
  } = useInvoiceActionPermissions(me.data);

  const inv = trpc.sales.get.useQuery(
    { invoiceId: invoiceId ?? 0 },
    { enabled: open && Boolean(invoiceId && invoiceId > 0) },
  );

  const [reason, setReason] = useState<string>(CANCEL_REASON_PRESETS[0]);
  const [cancelMethod, setCancelMethod] = useState<CancelMethod>("CASH");
  const [error, setError] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const printWinRef = useRef<Window | null>(null);

  const data = inv.data;

  useEffect(() => {
    if (!open) return;
    setError("");
    setReason((prev) => (prev.trim().length >= 3 ? prev : CANCEL_REASON_PRESETS[0]));
    setRequestId(crypto.randomUUID());
  }, [open, invoiceId]);

  useEffect(() => {
    if (!data) return;
    setCancelMethod(
      resolveDefaultCancelMethod(
        data.paymentMethod,
        (data as { refundableByMethod?: Record<string, string> }).refundableByMethod,
      ),
    );
  }, [data]);

  async function refreshAfterCancel(branchId?: number | null, executed = true) {
    await Promise.all([
      invoiceId ? utils.sales.get.invalidate({ invoiceId }) : Promise.resolve(),
      utils.sales.list.invalidate(),
      utils.sales.listPage.invalidate(),
      utils.sales.listSummary.invalidate(),
      utils.reception.invoiceQueue.invalidate(),
      utils.salesControl.list.invalidate(),
      executed ? invalidateFinancialQueries(queryClient, branchId ?? undefined) : Promise.resolve(),
    ]);
  }

  const cancelMutation = trpc.sales.cancel.useMutation({
    onSuccess: async (r) => {
      const win = printWinRef.current;
      printWinRef.current = null;
      const msg =
        r.mode === "EXECUTED"
          ? D(r.pendingRefundAmount ?? "0").gt(0)
            ? `تم إلغاء الفاتورة وإنشاء سند صرف بقيمة ${fmt(r.pendingRefundAmount ?? "0")}`
            : D(r.refundAmount ?? "0").gt(0)
              ? `تم إلغاء الفاتورة ورد ${fmt(r.refundAmount ?? "0")} للزبون`
              : "تم إلغاء الفاتورة بنجاح"
          : `أُرسل طلب إلغاء الفاتورة (#${r.requestId}) لموافقة المدير`;

      if (r.mode === "EXECUTED" && data) {
        const combinedOriginal = round2(
          D(data.total ?? "0").plus(D(data.extraCharges?.total ?? "0")),
        ).toFixed(2);
        void printOrderCancellationReceipt(
          {
            documentNumber: data.invoiceNumber,
            orderKind: "INVOICE",
            customerName: data.customerName,
            customerPhone: data.customerPhone,
            originalTotal: combinedOriginal,
            refundedAmount: r.refundAmount ?? "0",
            pendingRefundAmount: r.pendingRefundAmount ?? "0",
            pendingRefundRef: r.refundVoucherNumber ?? null,
            refundMethod: cancelMethod,
            refundCashBucket: (r as { refundCashBucket?: string | null }).refundCashBucket ?? null,
            refundShiftId: (r as { refundShiftId?: number | null }).refundShiftId ?? null,
            refundShiftUserName: (r as { refundShiftUserName?: string | null }).refundShiftUserName ?? null,
            reason: reason.trim(),
            cashierName: me.data?.name ?? null,
          },
          { into: win },
        ).catch(() => {});
      } else {
        try {
          win?.close();
        } catch {
          /* noop */
        }
      }

      notify.ok(r.mode === "EXECUTED" ? "تم إلغاء الفاتورة" : "أُرسل الطلب للمدير", msg);
      setError("");
      onOpenChange(false);
      await refreshAfterCancel(data?.branchId, r.mode === "EXECUTED");
      setRequestId(crypto.randomUUID());
      onSuccess?.(msg);
    },
    onError: (err) => {
      try {
        printWinRef.current?.close();
      } catch {
        /* noop */
      }
      printWinRef.current = null;
      setError(err.message);
    },
  });

  const cancelUnpaidCodMutation = trpc.sales.cancelUnpaidCod.useMutation({
    onSuccess: async () => {
      const win = printWinRef.current;
      printWinRef.current = null;
      if (data) {
        const combinedUnpaidOriginal = round2(
          D(data.total ?? "0").plus(D(data.extraCharges?.total ?? "0")),
        ).toFixed(2);
        void printOrderCancellationReceipt(
          {
            documentNumber: data.invoiceNumber,
            orderKind: "INVOICE",
            customerName: data.customerName,
            customerPhone: data.customerPhone,
            originalTotal: combinedUnpaidOriginal,
            refundedAmount: "0",
            reason: reason.trim(),
            cashierName: me.data?.name ?? null,
          },
          { into: win },
        ).catch(() => {});
      }
      const msg = "تم إلغاء الفاتورة بنجاح";
      notify.ok("تم إلغاء الفاتورة", msg);
      setError("");
      onOpenChange(false);
      await refreshAfterCancel(data?.branchId, true);
      setRequestId(crypto.randomUUID());
      onSuccess?.(msg);
    },
    onError: (err) => {
      try {
        printWinRef.current?.close();
      } catch {
        /* noop */
      }
      printWinRef.current = null;
      setError(err.message);
    },
  });

  const paidAmountForRefund = round2(D(data?.refundablePaidAmount ?? "0"));
  const combinedInvoiceTotal = data
    ? round2(D(data.total ?? "0").plus(D(data.extraCharges?.total ?? "0"))).toFixed(2)
    : "0.00";
  const refundableByMethod =
    (data as { refundableByMethod?: Record<string, string> } | undefined)?.refundableByMethod ?? {};
  const activeRefundMethodKeys = Object.keys(refundableByMethod).filter((k) =>
    D(refundableByMethod[k] ?? "0").gt(0),
  );
  const isMixedRefundable =
    data?.paymentMethod === "MIXED" || activeRefundMethodKeys.length > 1;
  const involvesCashSource =
    paidAmountForRefund.gt(0) &&
    (cancelMethod === "CASH" ||
      (cancelMethod === "MIXED" && D(refundableByMethod.CASH ?? "0").gt(0)));
  const useLimitedCancellation =
    Boolean(data) &&
    !canCancelInvoice &&
    canCancelUnpaidCodInvoice &&
    Boolean(data?.unpaidCodCancellationEligible);
  const cancelCash = useInvoiceCancelCashSource({
    open,
    invoiceId,
    userId: me.data?.id,
    userRole: me.data?.role,
    isOwner: me.data?.isOwner,
    involvesCash: involvesCashSource,
    useLimitedCancellation,
  });
  const canProceed = (canCancelInvoice || useLimitedCancellation) && cancelCash.blockReason == null;
  const isBusy = cancelMutation.isPending || cancelUnpaidCodMutation.isPending;

  const linkedWorkOrderId = (() => {
    const m = /^WO-(\d+)(?::R\d+)?$/.exec(String(data?.sourceId ?? ""));
    return m ? Number(m[1]) : null;
  })();

  const deliveryBlockReason =
    data?.consignmentId == null
      ? null
      : data.consignmentStatus === "DELIVERED" ||
          data.consignmentStatus === "PARTIAL" ||
          data.consignmentParcelStatus === "DELIVERED"
        ? "الطرد مُسلّم للزبون — استعمل زر «مرتجع» لإرجاع الأصناف."
        : data.consignmentStatus === "WRITTEN_OFF" || data.consignmentStatus === "RETURNED"
          ? "للشحنة تسوية توصيل سابقة — راجع شاشة التوصيل أولاً."
          : null;

  function handleConfirm() {
    if (!invoiceId || !data || reason.trim().length < 3 || isBusy) return;
    setError("");
    printWinRef.current = preopenDocumentWindow();
    if (useLimitedCancellation) {
      cancelUnpaidCodMutation.mutate({
        invoiceId,
        reason: reason.trim(),
        clientRequestId: requestId,
      });
      return;
    }
    cancelMutation.mutate({
      invoiceId,
      refundPaymentMethod: paidAmountForRefund.isZero() ? "CASH" : cancelMethod,
      ...cancelCash.mutationRouting,
      reason: reason.trim(),
      clientRequestId: requestId,
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !isBusy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-md" dir="rtl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-destructive">
            <FileWarning aria-hidden className="size-5 shrink-0" />
            <span>
              إلغاء الفاتورة{" "}
              {data?.invoiceNumber ? (
                <span dir="ltr" className="font-mono">
                  #{data.invoiceNumber}
                </span>
              ) : null}
            </span>
          </DialogTitle>
          <DialogDescription>
            {data
              ? `${data.customerName ?? "زبون نقدي"} · الإجمالي ${fmt(combinedInvoiceTotal)} · ${invoiceStatusLabel(data.status)}`
              : "تأكيد إلغاء الفاتورة وإعادة الأصناف للمخزون."}
          </DialogDescription>
        </DialogHeader>

        {inv.isLoading ? (
          <div className="py-6 text-center text-sm text-muted-foreground">
            {ACTION_LABELS.loading}
          </div>
        ) : inv.isError || !data ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            {inv.error?.message ?? "تعذّر تحميل بيانات الفاتورة."}
          </div>
        ) : data.sourceType === "WORKORDER" ? (
          <div className="space-y-3 py-1">
            <p className="rounded-md border bg-muted/40 p-3 text-sm">
              هذه فاتورة طلب مطبعة مُسلَّم. لإرجاعها أو إلغائها اضغط الزر أدناه لإرسال طلب عكس التسليم.
            </p>
            {canReverseWorkOrder && linkedWorkOrderId != null ? (
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  إغلاق
                </Button>
                <ReverseDeliveryRequestDialog
                  workOrderId={linkedWorkOrderId}
                  orderNumber={String(data.sourceId ?? linkedWorkOrderId)}
                  title={`فاتورة ${data.invoiceNumber}`}
                  buttonLabel="متابعة عكس التسليم"
                  size="sm"
                  onRequested={(msg) => {
                    onOpenChange(false);
                    onSuccess?.(msg);
                  }}
                />
              </div>
            ) : null}
          </div>
        ) : deliveryBlockReason ? (
          <div className="space-y-3 py-1">
            <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-sm text-[var(--sem-warn)]">
              {deliveryBlockReason}
            </div>
            <DialogFooter className="gap-2">
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                إغلاق
              </Button>
              {onSwitchToReturn && invoiceId ? (
                <Button
                  onClick={() => {
                    onOpenChange(false);
                    onSwitchToReturn(invoiceId);
                  }}
                >
                  فتح المرتجع
                </Button>
              ) : null}
            </DialogFooter>
          </div>
        ) : (
          <>
            <div className="space-y-3">
              <InvoiceCancelProvenanceBanner preflight={cancelCash.preflight} />

              {paidAmountForRefund.gt(0) ? (
                <div className="rounded-lg border bg-muted/30 p-3 space-y-2.5">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">المبلغ المسترد للزبون</span>
                    <span className="font-mono font-bold text-destructive">
                      {fmt(paidAmountForRefund.toFixed(2))}
                    </span>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="quick-cancel-method" className="text-xs">
                      طريقة رد المبلغ
                    </Label>
                    <AppSelect
                      id="quick-cancel-method"
                      className="h-9"
                      value={cancelMethod}
                      onValueChange={(v) => setCancelMethod(v as CancelMethod)}
                    >
                      {isMixedRefundable ? (
                        <option value="MIXED">نفس طرق الدفع الأصلية تلقائيا</option>
                      ) : null}
                      {METHODS.map((m) => (
                        <option key={m.v} value={m.v}>
                          {m.label}
                        </option>
                      ))}
                    </AppSelect>
                  </div>

                  {involvesCashSource ? (
                    <InvoiceCancelCashSourcePicker state={cancelCash} disabled={isBusy} selectId="quick-cancel-shift" />
                  ) : cancelMethod === "CARD" ||
                    (cancelMethod === "MIXED" && D(refundableByMethod.CARD ?? "0").gt(0)) ? (
                    <div className="rounded-md border bg-background px-2.5 py-2 text-xs text-muted-foreground">
                      استرداد البطاقة يُرسل كطلب اعتماد لينفذه المراجع على جهاز الدفع ويثبت مرجعه.
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="rounded-md border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
                  لا يوجد مبلغ مدفوع للاسترداد النقدي — ستُلغى الفاتورة وتُسوى آثارها مباشرة.
                </div>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="quick-cancel-reason" className="text-xs">
                  سبب الإلغاء
                </Label>
                <div className="flex flex-wrap gap-1.5">
                  {CANCEL_REASON_PRESETS.map((preset) => {
                    const active = reason.trim() === preset;
                    return (
                      <Button
                        key={preset}
                        type="button"
                        size="sm"
                        variant={active ? "default" : "outline"}
                        className="h-7 px-2.5 text-xs"
                        onClick={() => setReason(preset)}
                      >
                        {preset}
                      </Button>
                    );
                  })}
                </div>
                <Input
                  id="quick-cancel-reason"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={500}
                  placeholder="اكتب سبب الإلغاء..."
                  className="h-9"
                />
              </div>

              {error ? (
                <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive">
                  <AlertCircle aria-hidden className="size-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              ) : null}
            </div>

            <DialogFooter className="gap-2 sm:justify-between">
              <Button
                type="button"
                variant="outline"
                disabled={isBusy}
                onClick={() => onOpenChange(false)}
              >
                تراجع
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={!canProceed || isBusy || reason.trim().length < 3}
                onClick={handleConfirm}
              >
                {isBusy ? ACTION_LABELS.processing : "تأكيد إلغاء الفاتورة"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
