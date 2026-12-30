import { useEffect, useState, useMemo, useRef } from "react";
import {
  Clock,
  Phone,
  User,
  CheckCircle2,
  Trash2,
  Pencil,
  Truck,
  Printer,
  Search,
  X,
  AlertCircle,
  Banknote,
  ArrowLeftRight,
  ExternalLink,
  MessageSquare,
} from "lucide-react";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { trpc } from "@/lib/trpc";
import { useRealtimeEvent, broadcastRealtimeEvent } from "@/lib/realtime";
import { REALTIME_EVENT_TYPES, type HeldOrderUpdatedPayload } from "@shared/realtimeEvents";
import { fmt, formatQuantity, round2, D } from "@/lib/money";
import { fmtDate, fmtDateTime, fmtTime } from "@/lib/date";
import { notify, notifyPrintFailure } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { InvoiceDispatchDialog, type DispatchableInvoice } from "@/components/delivery/InvoiceDispatchDialog";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { newClientRequestId } from "@/lib/countQueue";
import { getDeviceCode } from "@/lib/offline/outbox";
import { useInvoiceReceiptPrinter } from "@/hooks/useInvoiceReceiptPrinter";
import { reservePrintWindow, releaseReservedPrintWindow } from "@/lib/printing/brand";
import {
  printDeliveryFeeHeldReceipt,
  printOrderCancellationReceipt,
} from "@/lib/printing/cashierLifecycleReceipts";
import { type Receipt } from "@/components/pos/posShared";

export interface HeldSaleOrder {
  id: number;
  branchId?: number;
  invoiceNumber: string;
  status: string;
  total: string;
  paidAmount: string;
  paymentMethod?: string | null;
  remainingAmount: string;
  createdAt: string | Date;
  notes: string | null;
  contactName: string | null;
  contactPhone: string | null;
  customerId: number | null;
  customerDisplayName: string;
  customerDisplayPhone: string;
  hasDelivery?: boolean | null;
  deliveryAddress?: string | null;
  deliveryPhone?: string | null;
  deliveryGovernorate?: string | null;
  plannedDeliveryFee?: string | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  deliveryFee?: string | null;
  deliveryFree?: boolean | null;
  deliveryWaivedAmount?: string | null;
  heldDeliveryFee?: string | null;
  extraCharges?: Receipt["extraCharges"] | null;
  lines: Array<{
    id: number;
    variantId: number;
    productUnitId: number;
    quantity: string;
    unitPrice: string;
    total: string;
    itemNameSnapshot: string | null;
  }>;
}

interface HeldOrdersDrawerProps {
  open: boolean;
  onClose: () => void;
  branchId: number;
  onEditOrder: (order: HeldSaleOrder) => void;
  cashierName?: string;
  shiftId?: number | null;
}

export function HeldOrdersDrawer({
  open,
  onClose,
  branchId,
  onEditOrder,
  cashierName,
  shiftId,
}: HeldOrdersDrawerProps) {
  const [search, setSearch] = useState("");
  const [selectedForCollect, setSelectedForCollect] = useState<HeldSaleOrder | null>(null);
  const [selectedForDispatch, setSelectedForDispatch] = useState<DispatchableInvoice | null>(null);
  const [dispatchOpen, setDispatchOpen] = useState(false);

  // حالة نموذج التحصيل السريع
  const [collectMethod, setCollectMethod] = useState<"CASH" | "CARD">("CASH");
  const [paymentRef, setPaymentRef] = useState("");
  const [includeDeliveryFee, setIncludeDeliveryFee] = useState(true);
  const [confirmDeliveryNow, setConfirmDeliveryNow] = useState(false);
  const [externalAttempt, setExternalAttempt] = useState<{
    attemptId: number | null;
    deviceId: string;
    confirmed: boolean;
  } | null>(null);

  // حالة حوار الإلغاء والاسترداد المالي للطلب المحجوز
  const [selectedForCancel, setSelectedForCancel] = useState<HeldSaleOrder | null>(null);
  const [cancelRefundMethod, setCancelRefundMethod] = useState<"CASH" | "CARD" | "TRANSFER" | "WALLET" | "CHECK" | "MIXED">("CASH");
  const [cancelRef, setCancelRef] = useState("");
  const [cancelReason, setCancelReason] = useState("");

  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const { printAuthorizedReceipt } = useInvoiceReceiptPrinter(me.data, me.data?.id);
  const HELD_ORDER_LOCK_TTL_MS = 15 * 60 * 1000;
  const [lockedOrders, setLockedOrders] = useState<Record<number, { userId: number; lockedAt: number }>>({});
  const [lockClockNow, setLockClockNow] = useState(() => Date.now());
  const heldQ = trpc.printPos.listHeldSales.useQuery(
    { branchId },
    { enabled: open },
  );

  useEffect(() => {
    if (!open) return;
    setLockClockNow(Date.now());
    const timer = window.setInterval(() => {
      const now = Date.now();
      setLockClockNow(now);
      setLockedOrders((prev) => {
        const next: Record<number, { userId: number; lockedAt: number }> = {};
        let changed = false;
        for (const [key, entry] of Object.entries(prev)) {
          if (now - entry.lockedAt < HELD_ORDER_LOCK_TTL_MS) {
            next[Number(key)] = entry;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [open, HELD_ORDER_LOCK_TTL_MS]);

  useRealtimeEvent(
    REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED,
    (event) => {
      const payload = event.payload as HeldOrderUpdatedPayload;
      if (payload.branchId === branchId) {
        if (payload.action === "LOCKED") {
          setLockedOrders((prev) => ({
            ...prev,
            [payload.heldOrderId]: {
              userId: payload.lockedByUserId ?? 1,
              lockedAt: Date.now(),
            },
          }));
        } else if (
          payload.action === "RELEASED" ||
          payload.action === "RESUMED" ||
          payload.action === "DISCARDED"
        ) {
          setLockedOrders((prev) => {
            const next = { ...prev };
            delete next[payload.heldOrderId];
            return next;
          });
        }
        void utils.printPos.listHeldSales.invalidate();
      }
    },
  );

  const cancelCtxRef = useRef<HeldSaleOrder | null>(null);
  const collectCtxRef = useRef<HeldSaleOrder | null>(null);

  const cancelMut = trpc.printPos.cancelHeldSale.useMutation({
    onSuccess: async (res, vars) => {
      const order = cancelCtxRef.current ?? selectedForCancel;
      void res;
      void vars;
      cancelCtxRef.current = null;
      if ("approvalRequired" in res && res.approvalRequired) {
        releaseReservedPrintWindow();
        notify.ok(
          "تم رفع طلب الإلغاء لاعتماد المدير",
          `طلب رقم #${res.requestId} — بانتظار المراجع المستقل في شاشة اعتمادات البيع`,
        );
        setSelectedForCancel(null);
        void utils.printPos.listHeldSales.invalidate();
        return;
      }
      notify.ok(
        "تم إلغاء الطلب بنجاح",
        Number(res.refundAmount) > 0 ? `تم استرداد عربون بقيمة ${fmt(res.refundAmount)} د.ع` : undefined,
      );
      if (order) {
        void printOrderCancellationReceipt({
          documentNumber: order.invoiceNumber,
          orderKind: "INVOICE",
          customerName: order.customerDisplayName,
          customerPhone: order.customerDisplayPhone || null,
          originalTotal: order.total,
          refundedAmount: res.refundAmount,
          refundMethod: Number(res.refundAmount) > 0 ? vars.refundPaymentMethod : null,
          reason: vars.reason,
          cashierName: cashierName ?? me.data?.name ?? null,
        }).catch(notifyPrintFailure).finally(() => releaseReservedPrintWindow());
      } else {
        releaseReservedPrintWindow();
      }
      setSelectedForCancel(null);
      void utils.printPos.listHeldSales.invalidate();
    },
    onError: (e) => {
      cancelCtxRef.current = null;
      releaseReservedPrintWindow();
      notify.err(e.message, "تعذّر إلغاء الطلب");
    },
  });

  const initiateExternal = trpc.printPos.initiateExternalPayment.useMutation();
  const confirmExternal = trpc.printPos.confirmExternalPayment.useMutation();

  const collectMut = trpc.printPos.collectHeldSale.useMutation({
    onSuccess: async (_, vars) => {
      const order = collectCtxRef.current ?? selectedForCollect;
      collectCtxRef.current = null;
      notify.ok("تم تحصيل المتبقي وتسليم الفاتورة بنجاح");
      if (order) {
        // طباعة ايصال التسليم المكتمل
        try {
          const now = new Date();
          const totalDec = round2(D(order.total || 0));
          const priorPaidDec = round2(D(order.paidAmount || 0));
          const currentPaidDec = round2(
            vars.payments
              ? vars.payments.reduce((s, l) => s.plus(D(l.amount || 0)), D(0))
              : D(vars.amount || 0),
          );
          const activeMethod = vars.payments?.[0]?.method ?? vars.method ?? "CASH";
          const activeRef = vars.payments?.[0]?.reference ?? vars.reference ?? null;
          const feeCollectedDec = round2(D(vars.includeDeliveryFeeAmount || 0));
          if (currentPaidDec.lte(0) && feeCollectedDec.gt(0)) {
            releaseReservedPrintWindow();
            await printDeliveryFeeHeldReceipt({
              receiptNumber: `DLV-FEE-${order.id}`,
              documentNumber: order.invoiceNumber,
              documentKind: "INVOICE",
              customerName: order.customerDisplayName,
              recipientPhone: order.deliveryPhone || order.customerDisplayPhone || null,
              deliveryAddress: order.deliveryAddress ?? null,
              deliveryGovernorate: order.deliveryGovernorate ?? null,
              amount: feeCollectedDec.toFixed(2),
              paymentMethod: activeMethod,
              paymentReference: activeRef,
              cashBucket: activeMethod === "CASH" ? "DRAWER" : null,
              shiftId: shiftId ?? null,
              cashierName: cashierName ?? me.data?.name ?? null,
              collectedAt: now,
            });
          } else {
          const cumulativePaidDec = round2(priorPaidDec.plus(currentPaidDec));
          const remainingAfterDec = totalDec.gt(cumulativePaidDec)
            ? round2(totalDec.minus(cumulativePaidDec))
            : D(0);
          const currentMethodLabel =
            activeMethod === "CASH"
              ? "نقدي"
              : activeMethod === "CARD"
                ? "بطاقة"
                : activeMethod === "WALLET"
                  ? "محفظة إلكترونية"
                  : "تحويل";
          const totalHeldFeeDec = round2(D(order.heldDeliveryFee || 0).plus(feeCollectedDec));
          const rec: Receipt = {
            invoiceId: order.id,
            invoiceNumber: order.invoiceNumber,
            num: order.invoiceNumber,
            date: fmtDateTime(now),
            printDate: fmtDate(now),
            printTime: fmtTime(now),
            cashierName: cashierName ?? undefined,
            customerName: order.customerDisplayName,
            shiftId: shiftId ?? null,
            lines: order.lines.map((l) => ({
              name: l.itemNameSnapshot || "خدمة طباعة",
              unit: "خدمة",
              qty: D(l.quantity || 0).toNumber(),
              price: D(l.unitPrice || 0).toNumber(),
              total: D(l.total || 0).toNumber(),
            })),
            subtotal: totalDec.toNumber(),
            total: totalDec.toNumber(),
            received: cumulativePaidDec.toNumber(),
            change: 0,
            credit: remainingAfterDec.toNumber(),
            method: priorPaidDec.gt(0) ? `عربون + ${currentMethodLabel}` : currentMethodLabel,
            methodCode: priorPaidDec.gt(0) ? "MIXED" : activeMethod,
            paymentLegs: priorPaidDec.gt(0)
              ? [
                  { method: "عربون سابق مقبوض", amount: priorPaidDec.toFixed(2), reference: null },
                  {
                    method: `الدفعة الحالية (${currentMethodLabel})`,
                    amount: currentPaidDec.toFixed(2),
                    reference: activeRef,
                  },
                ]
              : undefined,
            isCredit: remainingAfterDec.gt(0),
            ...(totalHeldFeeDec.gt(0) ? { heldDeliveryFee: totalHeldFeeDec.toFixed(2) } : {}),
            ...(order.extraCharges ? { extraCharges: order.extraCharges } : {}),
          };
          const printRes = await printAuthorizedReceipt(rec, true);
          if (!printRes.ok) {
            notify.err("تم التحصيل بنجاح، لكن تعذّرت طباعة الإيصال — تحقق من صلاحية إعادة الطباعة أو الطابعة");
          }
          }
        } catch (printErr) {
          releaseReservedPrintWindow();
          notify.err(
            printErr instanceof Error ? printErr.message : "تعذّرت طباعة الإيصال بعد التحصيل",
            "تنبيه الطباعة",
          );
        }
      } else {
        releaseReservedPrintWindow();
      }
      setSelectedForCollect(null);
      setCollectMethod("CASH");
      setPaymentRef("");
      setExternalAttempt(null);
      await utils.printPos.listHeldSales.invalidate();
    },
    onError: (e) => {
      collectCtxRef.current = null;
      releaseReservedPrintWindow();
      notify.err(e.message, "تعذّر تحصيل الفاتورة");
    },
  });

  const orders = useMemo(() => {
    const list = (heldQ.data ?? []) as HeldSaleOrder[];
    if (!search.trim()) return list;
    const toLatinDigits = (s: string) =>
      s
        .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
        .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
    const normPhone = (s: string) =>
      toLatinDigits(s)
        .replace(/[\s\-()]/g, "")
        .replace(/^(?:\+?964|00964)/, "0");
    const q = toLatinDigits(search.trim()).toLowerCase();
    const qPhone = normPhone(search.trim());
    return list.filter(
      (o) =>
        o.invoiceNumber.toLowerCase().includes(q) ||
        o.customerDisplayName.toLowerCase().includes(q) ||
        normPhone(o.customerDisplayPhone).includes(qPhone) ||
        (o.notes && toLatinDigits(o.notes).toLowerCase().includes(q)),
    );
  }, [heldQ.data, search]);

  function handleCancelOrder(order: HeldSaleOrder) {
    setSelectedForCancel(order);
    const origMethod = order.paymentMethod;
    setCancelRefundMethod(
      origMethod === "TRANSFER" ||
        origMethod === "WALLET" ||
        origMethod === "CHECK" ||
        origMethod === "MIXED"
        ? origMethod
        : order.paymentMethod === "CARD" ? "CARD" : "CASH",
    );
    setCancelRef("");
    setCancelReason("إلغاء بطلب من الزبون في كاشير الطباعة");
  }

  function handleExecuteCancel() {
    if (!selectedForCancel) return;
    const paid = Number(selectedForCancel.paidAmount);
    if (paid > 0 && cancelRefundMethod !== "CASH" && !cancelRef.trim()) {
      notify.err("يرجى إدخال رقم المرجع / إيصال العملية للاسترداد غير النقدي");
      return;
    }

    cancelCtxRef.current = selectedForCancel;
    reservePrintWindow();
    cancelMut.mutate({
      invoiceId: selectedForCancel.id,
      reason: cancelReason.trim() || "إلغاء بطلب من الزبون في كاشير الطباعة",
      refundPaymentMethod: cancelRefundMethod,
      reference: cancelRefundMethod !== "CASH" ? cancelRef.trim() : undefined,
    });
  }

  function pendingDeliveryFeeFor(order: HeldSaleOrder | null) {
    if (!order?.hasDelivery || order.deliveryFeeCollection !== "COUNTER") return D(0);
    const planned = round2(D(order.plannedDeliveryFee ?? 0));
    const held = round2(D(order.heldDeliveryFee ?? 0));
    return planned.gt(held) ? round2(planned.minus(held)) : D(0);
  }

  function openCollectDialog(order: HeldSaleOrder) {
    setSelectedForCollect(order);
    setCollectMethod("CASH");
    setPaymentRef("");
    setIncludeDeliveryFee(pendingDeliveryFeeFor(order).gt(0));
    setConfirmDeliveryNow(false);
    setExternalAttempt(null);
  }

  function closeCollectDialog() {
    setSelectedForCollect(null);
    setCollectMethod("CASH");
    setPaymentRef("");
    setIncludeDeliveryFee(true);
    setConfirmDeliveryNow(false);
    setExternalAttempt(null);
  }

  const collectProductRemD = round2(D(selectedForCollect?.remainingAmount ?? 0));
  const collectFeeDueD = pendingDeliveryFeeFor(selectedForCollect);
  const effectiveIncludeFeeD = includeDeliveryFee || collectProductRemD.lte(0) ? collectFeeDueD : D(0);
  const collectTotalDueD = round2(collectProductRemD.plus(effectiveIncludeFeeD));

  async function handleConfirmExternalPayment() {
    if (!selectedForCollect) return;
    const trimmed = paymentRef.trim();
    if (!trimmed) {
      notify.err("أدخل رقم المرجع أولاً");
      return;
    }
    if (!collectTotalDueD.gt(0)) {
      notify.err("المبلغ المطلوب تأكيده يساوي صفراً");
      return;
    }
    try {
      const deviceId = externalAttempt?.deviceId ?? (await getDeviceCode());
      const requestId = newClientRequestId();
      const initiated = await initiateExternal.mutateAsync({
        branchId,
        channel: "SALES_COLLECTION",
        method: collectMethod as any,
        amount: collectTotalDueD.toFixed(2),
        reference: trimmed,
        requestId,
        deviceId,
      });
      await confirmExternal.mutateAsync({
        branchId,
        channel: "SALES_COLLECTION",
        attemptId: initiated.attemptId,
        deviceId,
      });
      setExternalAttempt({
        attemptId: initiated.attemptId,
        deviceId,
        confirmed: true,
      });
      notify.ok("تم تأكيد الدفع الإلكتروني بنجاح");
    } catch (e: any) {
      notify.err(e.message, "فشل تأكيد الدفع الإلكتروني");
    }
  }

  function handleExecuteCollect() {
    if (!selectedForCollect) return;
    if (!collectTotalDueD.gt(0)) {
      notify.err("لا يوجد مبلغ مستحق للتحصيل");
      return;
    }
    if (collectMethod !== "CASH" && collectTotalDueD.gt(0) && !externalAttempt?.confirmed) {
      notify.err("يجب تأكيد العملية الإلكترونية قبل التحصيل");
      return;
    }

    collectCtxRef.current = selectedForCollect;
    reservePrintWindow();
    collectMut.mutate({
      invoiceId: selectedForCollect.id,
      payments: [
        {
          amount: collectProductRemD.toFixed(2),
          method: collectMethod,
          reference: collectMethod !== "CASH" ? paymentRef.trim() : undefined,
          externalPaymentAttemptId: externalAttempt?.attemptId ?? undefined,
          externalPaymentDeviceId: externalAttempt?.deviceId ?? undefined,
        },
      ],
      ...(effectiveIncludeFeeD.gt(0)
        ? { includeDeliveryFeeAmount: effectiveIncludeFeeD.toFixed(2) }
        : {}),
      ...(confirmDeliveryNow ? { confirmDeliveryNow: true } : {}),
      clientRequestId: newClientRequestId(),
    });
  }

  if (!open) return null;

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-xs transition-opacity"
        onClick={onClose}
        dir="rtl"
      >
        <div
          className="flex h-full w-full max-w-xl flex-col bg-background shadow-2xl border-s border-border"
          onClick={(e) => e.stopPropagation()}
        >
          {/* الرأس */}
          <div className="flex items-center justify-between border-b border-border px-5 py-4 bg-muted/40">
            <div className="flex items-center gap-3">
              <div className="flex size-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Clock className="size-5" />
              </div>
              <div>
                <h2 className="text-base font-bold">الطلبات المحجوزة والمعلقة</h2>
                <p className="text-xs text-muted-foreground">
                  {orders.length} طلب قيد الانتظار أو التجهيز للتسليم والتوصيل
                </p>
              </div>
            </div>
            <Button variant="ghost" size="icon" onClick={onClose} aria-label="إغلاق الطلبات المحجوزة والمعلقة" title="إغلاق" className="rounded-full">
              <X className="size-5" />
            </Button>
          </div>

          {/* حقل البحث السريع */}
          <div className="p-4 border-b border-border bg-card">
            <UnifiedSearchInput
              barcode={false}
              debounceMs={0}
              placeholder="ابحث برقم الفاتورة، اسم الزبون، أو رقم الهاتف…"
              value={search}
              onChange={setSearch}
              className="w-full"
            />
          </div>

          {/* قائمة الطلبات */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {heldQ.isLoading ? (
              <div className="flex h-48 items-center justify-center text-sm text-muted-foreground">
                جارٍ تحميل الطلبات المحجوزة…
              </div>
            ) : orders.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-64 text-center text-muted-foreground">
                <CheckCircle2 className="size-12 mb-2 text-muted-foreground/40" />
                <p className="text-sm font-semibold">لا توجد طلبات محجوزة معلقة حالياً</p>
                <p className="text-xs mt-1">كل طلبات الطباعة مسددة ومسلمة بالكامل</p>
              </div>
            ) : (
              orders.map((o) => {
                const remaining = Number(o.remainingAmount);
                const isPartiallyPaid = Number(o.paidAmount) > 0;
                return (
                  <div
                    key={o.id}
                    className="rounded-xl border border-border bg-card p-4 shadow-2xs hover:border-primary/40 transition-colors"
                  >
                    {/* رأس الكرت */}
                    <div className="flex items-start justify-between gap-2 border-b border-border/60 pb-2.5">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-sm font-black text-primary">
                            #{o.invoiceNumber}
                          </span>
                          <Badge variant={isPartiallyPaid ? "secondary" : "outline"} className="text-2xs px-1.5 py-0">
                            {isPartiallyPaid ? "عربون مقبوض" : "بدون عربون"}
                          </Badge>
                        </div>
                        <div className="flex items-center gap-2 mt-1 text-xs font-semibold text-foreground">
                          <User className="size-3 text-muted-foreground" />
                          <span>{o.customerDisplayName}</span>
                          {o.customerDisplayPhone && (
                            <span className="text-muted-foreground text-2xs" dir="ltr">
                              ({o.customerDisplayPhone})
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="text-start">
                        <div className="text-xs text-muted-foreground">المتبقي للتحصيل</div>
                        <div className="text-base font-black text-[var(--sem-warn)] tabular-nums" dir="ltr">
                          {fmt(o.remainingAmount)} <span className="text-xs font-normal">د.ع</span>
                        </div>
                      </div>
                    </div>

                    {/* بنود الفاتورة */}
                    <div className="py-2.5 space-y-1">
                      {o.lines.slice(0, 3).map((line, idx) => (
                        <div key={idx} className="flex justify-between text-xs text-muted-foreground">
                          <span className="truncate max-w-[280px]">
                            • {line.itemNameSnapshot || "خدمة طباعة"}
                          </span>
                          <span>
                            {formatQuantity(line.quantity)} × {fmt(line.unitPrice)}
                          </span>
                        </div>
                      ))}
                      {o.lines.length > 3 && (
                        <div className="text-2xs text-muted-foreground/80">
                          + {o.lines.length - 3} بنود إضافية
                        </div>
                      )}
                      {o.notes && (
                        <div className="mt-1 text-2xs text-muted-foreground/90 bg-muted/30 p-1.5 rounded-sm">
                          {o.notes}
                        </div>
                      )}
                    </div>

                    {/* المبالغ والتاريخ */}
                    <div className="flex items-center justify-between text-xs text-muted-foreground border-t border-border/40 pt-2 mb-3">
                      <span>الإجمالي: {fmt(o.total)} د.ع</span>
                      <span>المدفوع: {fmt(o.paidAmount)} د.ع</span>
                      <span>{fmtTime(o.createdAt)}</span>
                    </div>

                    {/* أزرار الإجراءات السريعة */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                      <Button
                        size="sm"
                        onClick={() => openCollectDialog(o)}
                        className="bg-[var(--sem-pos)] hover:bg-[var(--sem-pos-hover)] text-background text-xs font-bold h-8 col-span-1"
                      >
                        <CheckCircle2 className="size-3.5 ml-1" />
                        {D(o.remainingAmount || 0).lte(0) && pendingDeliveryFeeFor(o).gt(0)
                          ? "تحصيل الأجرة"
                          : "تحصيل"}
                      </Button>
                      {(() => {
                        const lockEntry = lockedOrders[o.id];
                        const isLocked =
                          lockEntry != null &&
                          lockClockNow - lockEntry.lockedAt < HELD_ORDER_LOCK_TTL_MS;
                        return (
                          <Button
                            size="sm"
                            variant={isLocked ? "secondary" : "outline"}
                            disabled={isLocked}
                            onClick={() => {
                              broadcastRealtimeEvent(
                                REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED,
                                {
                                  heldOrderId: o.id,
                                  branchId,
                                  action: "LOCKED",
                                  lockedByUserId: me.data?.id ?? 1,
                                },
                                { branchId },
                              );
                              onEditOrder(o);
                              onClose();
                            }}
                            className="text-xs font-semibold h-8 border-border hover:bg-muted col-span-1"
                            title={isLocked ? "قيد التعديل في نقطة بيع أخرى" : undefined}
                          >
                            <Pencil className="size-3.5 ml-1" />
                            {isLocked ? "مقفول" : "تعديل"}
                          </Button>
                        );
                      })()}
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setSelectedForDispatch({
                            id: o.id,
                            branchId: o.branchId ?? branchId,
                            invoiceNumber: o.invoiceNumber,
                            total: o.total,
                            paidAmount: o.paidAmount,
                            customerName: o.customerDisplayName,
                            customerPhone: o.deliveryPhone ?? o.customerDisplayPhone,
                            deliveryAddress: o.deliveryAddress ?? null,
                            governorate: o.deliveryGovernorate ?? null,
                            deliveryFee: o.deliveryFee ?? null,
                            plannedDeliveryFee: o.plannedDeliveryFee ?? null,
                            deliveryFeeCollection: o.deliveryFeeCollection ?? null,
                            deliveryFree: o.deliveryFree ?? false,
                            deliveryWaivedAmount: o.deliveryWaivedAmount ?? null,
                            heldDeliveryFee: o.heldDeliveryFee ?? null,
                          });
                          setDispatchOpen(true);
                        }}
                        className="text-xs font-semibold h-8 border-border hover:bg-muted col-span-1"
                      >
                        <Truck className="size-3.5 ml-1" />
                        توصيل
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => handleCancelOrder(o)}
                        disabled={cancelMut.isPending}
                        className="text-destructive hover:bg-destructive/10 text-xs font-semibold h-8 col-span-1"
                      >
                        <Trash2 className="size-3.5 ml-1" />
                        إلغاء
                      </Button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* حوار التحصيل السريع */}
      <Dialog
        open={!!selectedForCollect}
        onOpenChange={(isOpen) => {
          if (!isOpen && !collectMut.isPending) {
            closeCollectDialog();
          }
        }}
      >
        <DialogContent className="sm:max-w-md" dir="rtl">
          <DialogHeader>
            <DialogTitle>تحصيل وتسليم الفاتورة #{selectedForCollect?.invoiceNumber}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="rounded-lg bg-muted/40 p-3 space-y-2">
              <div className="flex justify-between items-center">
                <div>
                  <span className="text-xs text-muted-foreground">الزبون</span>
                  <div className="text-sm font-bold">{selectedForCollect?.customerDisplayName}</div>
                </div>
                <div className="text-left">
                  <span className="text-xs text-muted-foreground">المطلوب تحصيله الآن</span>
                  <div className="text-lg font-black text-primary">
                    {fmt(collectTotalDueD.toFixed(2))} د.ع
                  </div>
                </div>
              </div>
              {selectedForCollect && D(selectedForCollect.paidAmount || 0).gt(0) && (
                <div className="flex justify-between items-center border-t border-border/60 pt-2 text-xs text-muted-foreground">
                  <span>الاجمالي: {fmt(selectedForCollect.total)} د.ع</span>
                  <span>عربون سابق: {fmt(selectedForCollect.paidAmount)} د.ع</span>
                </div>
              )}
              {collectFeeDueD.gt(0) && (
                <label className="flex items-center justify-between border-t border-border/60 pt-2 text-xs font-semibold cursor-pointer">
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={includeDeliveryFee || collectProductRemD.lte(0)}
                      disabled={collectProductRemD.lte(0)}
                      onChange={(e) => {
                        setIncludeDeliveryFee(e.target.checked);
                        setExternalAttempt(null);
                      }}
                    />
                    <span>تحصيل أمانة أجرة التوصيل بالاستقبال</span>
                  </span>
                  <span className="font-mono font-bold text-primary">
                    {fmt(collectFeeDueD.toFixed(2))} د.ع
                  </span>
                </label>
              )}
            </div>

            {/* طريقة التحصيل */}
            <div>
              <label className="text-xs font-bold mb-1.5 block">طريقة الاستلام</label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setCollectMethod("CASH");
                    setPaymentRef("");
                    setExternalAttempt(null);
                  }}
                  className={`flex h-10 items-center justify-center gap-1.5 rounded-lg border-2 text-xs font-black transition-all ${
                    collectMethod === "CASH"
                      ? "border-[var(--pos-cash)] bg-[var(--pos-cash)] text-white shadow-sm"
                      : "border-[var(--pos-cash)]/45 bg-[var(--pos-cash-soft)] text-[var(--pos-cash)]"
                  }`}
                >
                  <Banknote className="size-4" />
                  نقدي
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCollectMethod("CARD");
                    setExternalAttempt(null);
                  }}
                  className={`flex h-10 items-center justify-center gap-1.5 rounded-lg border-2 text-xs font-black transition-all ${
                    collectMethod === "CARD"
                      ? "border-[var(--pos-card-pay)] bg-[var(--pos-card-pay)] text-white shadow-sm"
                      : "border-[var(--pos-card-pay)]/45 bg-[var(--pos-card-pay-soft)] text-[var(--pos-card-pay)]"
                  }`}
                >
                  <CardBrandLogos size="sm" pill={collectMethod === "CARD"} />
                  بطاقة
                </button>
              </div>
            </div>

            {/* مرجع الدفع غير النقدي */}
            {collectMethod !== "CASH" && (
              <PaymentReferenceField
                value={paymentRef}
                onChange={(val) => {
                  setPaymentRef(val);
                  setExternalAttempt(null);
                }}
                method={collectMethod}
                confirmed={externalAttempt?.confirmed ?? false}
                confirming={initiateExternal.isPending || confirmExternal.isPending}
                onConfirm={handleConfirmExternalPayment}
                inputId="held-collect-ref"
                colors={{
                  border: "var(--border)",
                  muted: "var(--muted)",
                  mutedFg: "var(--muted-foreground)",
                  fg: "var(--foreground)",
                  amber: "var(--sem-warn)",
                  success: "var(--sem-pos)",
                }}
              />
            )}
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={closeCollectDialog} disabled={collectMut.isPending}>
              إلغاء
            </Button>
            <Button
              onClick={handleExecuteCollect}
              disabled={collectMut.isPending || !collectTotalDueD.gt(0) || (collectMethod !== "CASH" && !externalAttempt?.confirmed)}
              className="bg-[var(--sem-pos)] hover:bg-[var(--sem-pos-hover)] text-background font-bold"
            >
              {collectMut.isPending ? "جارٍ التحصيل…" : `قبض ${fmt(collectTotalDueD.toFixed(2))} د.ع`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* حوار إسناد التوصيل */}
      <InvoiceDispatchDialog
        invoice={selectedForDispatch}
        open={dispatchOpen}
        onOpenChange={(v) => {
          setDispatchOpen(v);
          if (!v) setSelectedForDispatch(null);
        }}
        onCompleted={() => {
          notify.ok("تم إسناد الطلب للتوصيل بنجاح");
          void utils.printPos.listHeldSales.invalidate();
          setDispatchOpen(false);
          setSelectedForDispatch(null);
        }}
      />

      {/* حوار إلغاء الطلب والاسترداد المالي للزبون */}
      <Dialog
        open={!!selectedForCancel}
        onOpenChange={(open) => {
          if (!open && !cancelMut.isPending) {
            setSelectedForCancel(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-md" dir="rtl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertCircle className="size-5" />
              إلغاء الطلب المحجوز #{selectedForCancel?.invoiceNumber}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2 text-sm">
            {/* بطاقة معلومات الفاتورة والعميل */}
            <div className="rounded-lg bg-muted/40 p-3 space-y-1.5 border border-border">
              <div className="flex justify-between items-center text-xs text-muted-foreground">
                <span>الزبون:</span>
                <span className="font-bold text-foreground">{selectedForCancel?.customerDisplayName}</span>
              </div>
              <div className="flex justify-between items-center text-xs text-muted-foreground">
                <span>إجمالي الفاتورة:</span>
                <span className="font-mono font-semibold text-foreground">{fmt(selectedForCancel?.total ?? "0")} د.ع</span>
              </div>
              <div className="flex justify-between items-center text-xs border-t border-border/50 pt-1.5">
                <span className="font-bold text-foreground">العربون المقبوض (المدفوع):</span>
                <span className="font-mono font-black text-[var(--sem-warn)] text-sm">
                  {fmt(selectedForCancel?.paidAmount ?? "0")} د.ع
                </span>
              </div>
            </div>

            {/* تنبيه الاسترداد واختيار الطريقة إن وجد عربون */}
            {Number(selectedForCancel?.paidAmount ?? 0) > 0 ? (
              <div className="space-y-3">
                <div className="rounded-lg bg-[var(--sem-warn-bg)] border border-[var(--sem-warn)]/35 p-2.5 text-xs text-[var(--sem-warn)]">
                  يوجد عربون مستحق الاسترداد للعميل. حدّد طريقة الاسترداد المالي:
                </div>

                <div>
                  <label className="text-xs font-bold mb-1.5 block">طريقة الاسترداد المالي</label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setCancelRefundMethod("CASH")}
                      className={`flex h-10 items-center justify-center gap-1.5 rounded-lg border-2 text-xs font-black transition-all ${
                        cancelRefundMethod === "CASH"
                          ? "border-[var(--pos-cash)] bg-[var(--pos-cash)] text-white shadow-sm"
                          : "border-[var(--pos-cash)]/45 bg-[var(--pos-cash-soft)] text-[var(--pos-cash)]"
                      }`}
                    >
                      <Banknote className="size-4" />
                      نقدي (الدرج)
                    </button>
                    <button
                      type="button"
                      onClick={() => setCancelRefundMethod("CARD")}
                      className={`flex h-10 items-center justify-center gap-1.5 rounded-lg border-2 text-xs font-black transition-all ${
                        cancelRefundMethod === "CARD"
                          ? "border-[var(--pos-card-pay)] bg-[var(--pos-card-pay)] text-white shadow-sm"
                          : "border-[var(--pos-card-pay)]/45 bg-[var(--pos-card-pay-soft)] text-[var(--pos-card-pay)]"
                      }`}
                    >
                      <CardBrandLogos size="sm" pill={cancelRefundMethod === "CARD"} />
                      بطاقة
                    </button>
                    <button
                      type="button"
                      onClick={() => setCancelRefundMethod("TRANSFER")}
                      className={`flex h-9 items-center justify-center rounded-lg border text-xs font-bold transition-all ${
                        cancelRefundMethod === "TRANSFER"
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-background text-foreground"
                      }`}
                    >
                      تحويل بنكي
                    </button>
                    <button
                      type="button"
                      onClick={() => setCancelRefundMethod("WALLET")}
                      className={`flex h-9 items-center justify-center rounded-lg border text-xs font-bold transition-all ${
                        cancelRefundMethod === "WALLET"
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-background text-foreground"
                      }`}
                    >
                      محفظة إلكترونية
                    </button>
                  </div>
                </div>

                {cancelRefundMethod !== "CASH" && (
                  <div>
                    <label htmlFor="held-order-cancel-ref" className="text-xs font-bold mb-1 block">رقم المرجع / إيصال الاسترداد</label>
                    <Input
                      id="held-order-cancel-ref"
                      placeholder={cancelRefundMethod === "CARD" ? "رقم إيصال جهاز الدفع (POS Reference)…" : "رقم الحوالة البنكية…"}
                      value={cancelRef}
                      onChange={(e) => setCancelRef(e.target.value)}
                      className="h-9 text-xs font-mono"
                    />
                  </div>
                )}
              </div>
            ) : (
              <div className="rounded-lg bg-muted/50 p-2.5 text-xs text-muted-foreground">
                لا يوجد عربون مدفوع على هذا الطلب. سيتم إرجاع المواد المحجوزة للمخزون وإلغاء الفاتورة دون حركة نقدية.
              </div>
            )}

            {/* سبب الإلغاء */}
            <div>
              <label htmlFor="held-order-cancel-reason" className="text-xs font-bold mb-1 block">سبب الإلغاء</label>
              <Input
                id="held-order-cancel-reason"
                placeholder="سبب الإلغاء…"
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                className="h-9 text-xs"
              />
            </div>
          </div>

          <DialogFooter className="gap-2">
            <Button
              variant="outline"
              disabled={cancelMut.isPending}
              onClick={() => setSelectedForCancel(null)}
            >
              تراجع
            </Button>
            <Button
              variant="destructive"
              disabled={cancelMut.isPending}
              onClick={handleExecuteCancel}
              className="font-bold"
            >
              {cancelMut.isPending
                ? "جارٍ تنفيذ الإلغاء…"
                : Number(selectedForCancel?.paidAmount ?? 0) > 0
                  ? `إلغاء واسترداد ${fmt(selectedForCancel?.paidAmount ?? "0")} د.ع`
                  : "تأكيد إلغاء الطلب"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
