import { useEffect, useRef, useState } from "react";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { LoadingState, ErrorState } from "@/components/PageState";
import { EmptyState } from "@/components/EmptyState";
import { trpc } from "@/lib/trpc";
import { D, fmt } from "@/lib/money";
import { fmtDate } from "@/lib/date";
import { CreditCard, ExternalLink, FileText, FileWarning, HandCoins, Printer, RotateCcw, User } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { DataTable } from "@/components/data-table/DataTable";
import { Link } from "wouter";
import {
  invoiceItemColumns,
  invoiceReturnColumns,
  type InvoiceItemRow,
  type InvoiceReturnRow,
} from "./InvoiceDetailComponents";
import { invoiceStatusBadgeVariant, invoiceStatusLabel, isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { sourceTypeLabel } from "@/lib/labels";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import {
  hasAnyDigitalInvoiceLine,
  isPureDigitalInvoice,
  mapSaleDetailsToDigitalReceiptDetails,
  type DigitalReceiptDetail,
  type DigitalSaleDetailRowLike,
} from "@/lib/printing/digitalReceiptLines";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { BadDebtWriteOffDialog } from "./BadDebtWriteOffDialog";
import { QuickSalesPaymentDialog } from "./QuickSalesPaymentDialog";
import { SalesReturnDrawer } from "./SalesReturnDrawer";
import { QuickCancelInvoiceDialog } from "./QuickCancelInvoiceDialog";
import ReverseDeliveryRequestDialog from "@/components/workOrders/ReverseDeliveryRequestDialog";
import { useInvoiceActionPermissions } from "@/hooks/useInvoiceActionPermissions";
import { receptionOperationAllowed } from "@/lib/receptionOperationAccess";
import { financialIntentScopeKey, loadFinancialIntent, type FinancialIntentScope } from "@/lib/persistedFinancialIntent";
import { InvoiceCrossLinksBar, canUserReadModule } from "./InvoiceCrossLinksBar";
import { InvoiceWorkOrderSection, resolveInvoiceDisplayItems } from "./InvoiceWorkOrderSection";
import { InvoiceMaterialsPanel } from "./InvoiceMaterialsPanel";
import { InvoiceCostProfitCard } from "./InvoiceCostProfitCard";

export interface InvoiceDetailDrawerProps {
  invoiceId: number | null;
  stationChannel?: "SALES" | "RECEPTION";
  onClose: () => void;
  onOpenReturn?: (id: number) => void;
  onPrintThermal?: (id: number) => void;
  onPrintA4?: (id: number) => void;
}

const useDrawerDigitalPrintDetails =
  trpc.digitalCards?.sales?.printDetails?.useQuery ??
  (() => ({ data: undefined as DigitalReceiptDetail[] | undefined }));
const useDrawerDigitalSaleDetails =
  trpc.digitalCards?.sales?.saleDetails?.useQuery ??
  (() => ({ data: undefined as DigitalSaleDetailRowLike[] | undefined }));

export function InvoiceDetailDrawer({
  invoiceId,
  stationChannel = "SALES",
  onClose,
  onOpenReturn,
  onPrintThermal,
  onPrintA4,
}: InvoiceDetailDrawerProps) {
  const utils = trpc.useUtils();
  const sourceInvoiceId = useRef(invoiceId);
  sourceInvoiceId.current = invoiceId;
  const [currentInvoiceId, setCurrentInvoiceId] = useState<number | null>(null);
  const [openingCurrent, setOpeningCurrent] = useState(false);
  const [currentError, setCurrentError] = useState("");
  const [inlineReturnId, setInlineReturnId] = useState<number | null>(null);
  const [inlineCancelId, setInlineCancelId] = useState<number | null>(null);
  useEffect(() => { setCurrentInvoiceId(null); setCurrentError(""); }, [invoiceId]);
  const isOpen = invoiceId != null && invoiceId > 0;
  const q = trpc.sales.get.useQuery(
    { invoiceId: currentInvoiceId ?? invoiceId ?? 0 },
    { enabled: isOpen },
  );

  const inv = q.data;
  const total = inv ? D(inv.total) : D(0);
  const paid = inv ? D(inv.paidAmount) : D(0);
  const returned = inv ? D(inv.returnedTotal ?? "0") : D(0);
  const remaining = isDeadInvoiceStatus(inv?.status) ? D(0) : total.minus(paid).minus(returned);

  const me = trpc.auth.me.useQuery();
  const {
    canOpenStatement,
    canReturnInvoice,
    canCancelInvoice,
    canCancelUnpaidCodInvoice,
    canReverseWorkOrder,
    canRecordPayment,
    canReadDigital,
    canReadDigitalSaleDetails,
  } = useInvoiceActionPermissions(me.data);
  const targetInvoiceId = currentInvoiceId ?? invoiceId ?? 0;
  const digitalPrint = useDrawerDigitalPrintDetails(
    { invoiceId: targetInvoiceId },
    { enabled: isOpen && canReadDigital, retry: false },
  );
  const digitalSaleFallback = useDrawerDigitalSaleDetails(
    { invoiceId: targetInvoiceId },
    { enabled: isOpen && !canReadDigital && canReadDigitalSaleDetails, retry: false },
  );
  const resolvedDigitalDetails =
    digitalPrint.data ??
    (digitalSaleFallback.data?.length
      ? mapSaleDetailsToDigitalReceiptDetails(digitalSaleFallback.data, inv?.invoiceDate)
      : undefined);
  const allLinesDigital = isPureDigitalInvoice(inv, resolvedDigitalDetails);
  const hasDigitalLines = hasAnyDigitalInvoiceLine(inv, resolvedDigitalDetails);

  const hasRemainingExtra = Boolean((inv as { hasRemainingExtraCharges?: boolean } | undefined)?.hasRemainingExtraCharges);
  const isInvoiceFullyReturned = Boolean(
    inv && !hasRemainingExtra && (inv.status === "RETURNED" || (D(inv.returnedTotal ?? "0").gte(D(inv.total)) && D(inv.total).gt(0))),
  );
  const isNotDeadStatus = Boolean(
    inv && inv.status !== "CANCELLED" && inv.status !== "RETURNED" && inv.status !== "SUPERSEDED",
  );
  // Extra-charge recovery on an already-RETURNED invoice goes exclusively through `returns.create` (`canReturn`),
  // never `canCancel` or `canReverseWo`, keeping `RETURNED` vs `CANCELLED` status transitions clean.
  const canReturn = Boolean(
    !allLinesDigital &&
      canReturnInvoice &&
      (isNotDeadStatus || (inv?.status === "RETURNED" && hasRemainingExtra)) &&
      inv?.sourceType !== "WORKORDER" &&
      !isInvoiceFullyReturned,
  );
  const canCancel = Boolean(
    !hasDigitalLines &&
      isNotDeadStatus &&
      inv?.sourceType !== "WORKORDER" &&
      inv?.consignmentStatus !== "DELIVERED" &&
      inv?.consignmentStatus !== "PARTIAL" &&
      inv?.consignmentStatus !== "WRITTEN_OFF" &&
      inv?.consignmentStatus !== "RETURNED" &&
      (canCancelInvoice || (canCancelUnpaidCodInvoice && inv?.unpaidCodCancellationEligible)),
  );
  const linkedWorkOrderId = (() => {
    const m = /^WO-(\d+)(?::R\d+)?$/.exec(String(inv?.sourceId ?? ""));
    return m ? Number(m[1]) : null;
  })();
  const canReverseWo = Boolean(isNotDeadStatus && inv?.sourceType === "WORKORDER" && canReverseWorkOrder && linkedWorkOrderId != null);
  const canCollectHere =
    stationChannel === "RECEPTION"
      ? receptionOperationAllowed(me.data, "reception.collectOnInvoice")
      : canRecordPayment;
  const canPay = Boolean(canCollectHere && isNotDeadStatus && !isInvoiceFullyReturned && remaining.gt(0));

  const [payOpen, setPayOpen] = useState(false);
  const [badDebtOpen, setBadDebtOpen] = useState(false);
  const canWriteOffBadDebt = Boolean(
    me.data?.isOwner &&
      isNotDeadStatus &&
      !isInvoiceFullyReturned &&
      inv?.customerId != null &&
      remaining.gt(0) &&
      inv?.consignmentStatus !== "DISPATCHED" &&
      inv?.consignmentStatus !== "PARTIAL",
  );
  const paymentScope: FinancialIntentScope | null = me.data?.id && inv && Number(inv.branchId) > 0
    ? { companyId: me.data.companyId ?? null, userId: me.data.id, branchId: Number(inv.branchId), operation: "SALES_PAYMENT", target: `invoice:${inv.id}` } : null;
  const paymentScopeKey = paymentScope ? financialIntentScopeKey(paymentScope) : "";
  const [recoveryEntry, setRecoveryEntry] = useState({ key: "", pending: false, error: "" });
  const hasRecovery = recoveryEntry.key === paymentScopeKey && recoveryEntry.pending;
  useEffect(() => { setPayOpen(false); }, [paymentScopeKey]);
  useEffect(() => {
    if (!isOpen || !paymentScope) return;
    let cancelled = false;
    void loadFinancialIntent(paymentScope).then(saved => {
      if (!cancelled) setRecoveryEntry({ key: paymentScopeKey, pending: saved != null, error: "" });
    }).catch(() => {
      if (!cancelled) setRecoveryEntry({ key: paymentScopeKey, pending: false, error: "تعذّرت قراءة محاولة التحصيل المحفوظة؛ أعد فتح الفاتورة دون مسح التخزين المحلي." });
    });
    return () => { cancelled = true; };
  }, [isOpen, paymentScopeKey, inv?.paidAmount, inv?.status]);

  async function openCurrentInvoice() {
    if (!inv?.correctedByInvoiceId || openingCurrent) return;
    const openedFromInvoiceId = invoiceId;
    setOpeningCurrent(true); setCurrentError("");
    try {
      let nextId: number | null = Number(inv.correctedByInvoiceId);
      const seen = new Set([inv.id]);
      while (nextId != null) {
        if (seen.has(nextId) || seen.size >= 32) throw new Error("تعذّر تتبّع سلسلة التعديل؛ أعد تحميل الفاتورة أو راجع المسؤول.");
        seen.add(nextId);
        const current = await utils.sales.get.fetch({ invoiceId: nextId });
        if (!current) throw new Error("الفاتورة البديلة غير متاحة في فرعك.");
        if (current.correctedByInvoiceId == null) {
          if (sourceInvoiceId.current === openedFromInvoiceId) setCurrentInvoiceId(current.id);
          return;
        }
        nextId = Number(current.correctedByInvoiceId);
      }
    } catch (error) { setCurrentError(error instanceof Error ? error.message : "تعذّر فتح الفاتورة الحالية."); }
    finally { setOpeningCurrent(false); }
  }

  return (
    <Sheet open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full sm:max-w-2xl overflow-y-auto p-4 sm:p-5 space-y-4" dir="rtl">
        <SheetHeader className="border-b px-0 pt-0 pb-3 pe-10">
          <div className="flex items-center justify-between gap-2">
            <SheetTitle className="flex items-center gap-2 text-base">
              <FileText aria-hidden className="size-5 text-primary" />
              <span>فاتورة مبيعات</span>
              <span dir="ltr" className="tabular-nums font-bold">{inv?.invoiceNumber ?? `#${invoiceId ?? ""}`}</span>
            </SheetTitle>
            <div className="flex items-center gap-1.5 flex-wrap">
              {isInvoiceFullyReturned && (
                <Badge variant="destructive" className="font-bold bg-destructive text-destructive-foreground">تم إرجاع هذه الفاتورة</Badge>
              )}
              {inv?.status ? <Badge variant={invoiceStatusBadgeVariant(inv.status)}>{invoiceStatusLabel(inv.status)}</Badge> : null}
            </div>
          </div>
        </SheetHeader>

        {q.isLoading ? <LoadingState message="جارٍ تحميل الفاتورة…" /> : null}
        {q.error ? <ErrorState message={q.error.message} /> : null}
        {!q.isLoading && !q.error && !inv ? (
          <EmptyState title="الفاتورة غير موجودة" description="قد تكون محذوفة أو غير متاحة لفرعك." />
        ) : null}

        {inv ? (
          <div className="space-y-4">
            {inv.correctedByInvoiceId != null && (
              <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm">
                <p className="font-semibold">نسخة تاريخية قبل التعديل — المبالغ أدناه تخصّ هذه النسخة.</p>
                <Button type="button" size="sm" variant="outline" onClick={() => void openCurrentInvoice()} disabled={openingCurrent}>فتح الفاتورة الحالية</Button>
                {currentError && <p role="alert" className="text-xs text-destructive">{currentError}</p>}
              </div>
            )}
            <Card>
              <CardContent className="p-3 grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
                <div>
                  <div className="text-xs text-muted-foreground">العميل</div>
                  <div className="font-semibold truncate">
                    {inv.customerId && canOpenStatement ? (
                      <Link href={`/customers-statement?id=${inv.customerId}`} className="text-primary hover:underline" title="كشف الحساب">
                        {inv.customerName ?? `#${inv.customerId}`}
                      </Link>
                    ) : (
                      inv.customerName ?? "عميل نقدي"
                    )}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">التاريخ</div>
                  <div className="tabular-nums">{fmtDate(inv.invoiceDate)}</div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">المصدر / القناة</div>
                  <div>
                    {sourceTypeLabel(inv.sourceType)}
                    {inv.workOrderNumber && linkedWorkOrderId != null && canUserReadModule(me.data, "workorders") ? (
                      <Link href={`/work-orders/${linkedWorkOrderId}`} className="block font-mono text-xs text-primary hover:underline" dir="ltr">
                        #{inv.workOrderNumber}
                      </Link>
                    ) : (inv.onlineOrderNumber || inv.workOrderNumber) ? (
                      <span className="block font-mono text-xs text-muted-foreground" dir="ltr">{inv.onlineOrderNumber ?? `#${inv.workOrderNumber}`}</span>
                    ) : null}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">طريقة الدفع</div>
                  <div className="inline-flex items-center gap-1.5 font-medium">
                    {inv.paymentMethod === "CARD" && <CardBrandLogos size="xs" />}
                    <span>
                      {inv.paymentMethod
                        ? paymentMethodLabel(inv.paymentMethod)
                        : inv.paymentMode === "CREDIT" && !inv.collectCreditOnDelivery
                          ? paymentMethodLabel("CREDIT")
                          : "—"}
                    </span>
                  </div>
                </div>
              </CardContent>
            </Card>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div className="rounded-lg border bg-card p-2 text-center">
                <div className="text-xs text-muted-foreground">الإجمالي</div>
                <div className="font-bold text-sm tabular-nums">{fmt(inv.total)} د.ع</div>
              </div>
              <div className="rounded-lg border bg-card p-2 text-center">
                <div className="text-xs text-muted-foreground">المدفوع</div>
                <div className="font-bold text-sm text-money-positive tabular-nums">{fmt(inv.paidAmount)} د.ع</div>
              </div>
              <div className="rounded-lg border bg-card p-2 text-center">
                <div className="text-xs text-muted-foreground">المرتجع</div>
                <div className="font-bold text-sm text-muted-foreground tabular-nums">{fmt(inv.returnedTotal ?? "0")} د.ع</div>
              </div>
              <div className="rounded-lg border bg-card p-2 text-center">
                <div className="text-xs text-muted-foreground">المتبقي</div>
                <div className={`font-bold text-sm tabular-nums ${remaining.gt(0) ? "text-money-negative" : "text-money-positive"}`}>
                  {fmt(remaining.toFixed(2))} د.ع
                </div>
              </div>
            </div>

            <InvoiceCrossLinksBar inv={inv} user={me.data} compact />
            <InvoiceWorkOrderSection inv={inv} user={me.data} compact />

            {(() => {
              const displayItems = resolveInvoiceDisplayItems(inv);
              return (
                <div>
                  <div className="text-xs font-semibold mb-1.5 flex items-center justify-between">
                    <span>البنود ({displayItems.length})</span>
                  </div>
                  <div className="rounded-md border overflow-hidden">
                    <DataTable<InvoiceItemRow> embedded searchable={false} bounded={false} pageSize={Infinity} data={displayItems} columns={invoiceItemColumns(inv.subtotal)} emptyText="لا بنود مسجلة." />
                  </div>
                </div>
              );
            })()}

            <InvoiceMaterialsPanel inv={inv} user={me.data} compact />
            <InvoiceCostProfitCard inv={inv} user={me.data} compact />

            {inv.returns && inv.returns.length > 0 && (
              <div>
                <div className="text-xs font-semibold mb-1.5 flex items-center justify-between text-destructive">
                  <span>سجل المرتجعات ({inv.returns.length})</span>
                  <span className="font-mono text-xs">إجمالي المسترد: {fmt(inv.returnedTotal ?? "0")} د.ع</span>
                </div>
                <div className="rounded-md border border-destructive/20 overflow-hidden bg-destructive/5">
                  <DataTable<InvoiceReturnRow> embedded searchable={false} bounded={false} pageSize={Infinity} data={inv.returns} columns={invoiceReturnColumns} emptyText="لا توجد مرتجعات مسجلة." />
                </div>
              </div>
            )}

            <div className="pt-2 border-t flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {canPay || hasRecovery ? (
                  <Button size="sm" variant="outline" onClick={() => setPayOpen(true)}>
                    <HandCoins aria-hidden className="size-4 text-primary" />
                    {hasRecovery ? "استرداد دفعة سابقة" : "تسديد دفعة"}
                  </Button>
                ) : null}
                {allLinesDigital ? (
                  <Button asChild size="sm" variant="outline">
                    <Link href={`/invoices/${inv.id}#invoice-digital-cards-section`} onClick={onClose}>
                      <CreditCard aria-hidden className="size-4 text-primary" />
                      قسم الكروت والبطاقات والاشتراكات
                    </Link>
                  </Button>
                ) : null}
                {canReturn ? (
                  <Button size="sm" variant="outline" onClick={() => (onOpenReturn ? onOpenReturn(inv.id) : setInlineReturnId(inv.id))}>
                    <RotateCcw aria-hidden className="size-4 text-warning" />
                    مرتجع
                  </Button>
                ) : null}
                {canCancel ? (
                  <Button size="sm" variant="destructive" onClick={() => setInlineCancelId(inv.id)}>
                    <FileWarning aria-hidden className="size-4" />
                    إلغاء الفاتورة
                  </Button>
                ) : null}
                {canWriteOffBadDebt ? (
                  <Button size="sm" variant="outline" className="text-destructive border-destructive/40" onClick={() => setBadDebtOpen(true)}>
                    شطب دين معدوم
                  </Button>
                ) : null}
                {canReverseWo && linkedWorkOrderId != null ? (
                  <ReverseDeliveryRequestDialog
                    workOrderId={linkedWorkOrderId}
                    orderNumber={String(inv.sourceId ?? linkedWorkOrderId)}
                    title={`فاتورة ${inv.invoiceNumber}`}
                    buttonLabel="مرتجع / عكس تسليم"
                    size="sm"
                    onRequested={() => { void q.refetch(); }}
                  />
                ) : null}
                {onPrintThermal ? (
                  <Button size="sm" variant="outline" onClick={() => onPrintThermal(inv.id)}>
                    <Printer aria-hidden className="size-4" />
                    طباعة حرارية
                  </Button>
                ) : null}
                {onPrintA4 ? (
                  <Button size="sm" variant="outline" onClick={() => onPrintA4(inv.id)}>
                    <Printer aria-hidden className="size-4" />
                    طباعة A4
                  </Button>
                ) : null}
                {inv.customerId && canOpenStatement ? (
                  <Button asChild size="sm" variant="ghost">
                    <Link href={`/customers-statement?id=${inv.customerId}`}>
                      <User aria-hidden className="size-4" />
                      كشف الحساب
                    </Link>
                  </Button>
                ) : null}
              </div>
              <Button asChild size="sm" variant="secondary">
                <Link href={`/invoices/${inv.id}`}>
                  <ExternalLink aria-hidden className="size-4" />
                  الصفحة المستقلة
                </Link>
              </Button>
            </div>

            {recoveryEntry.key === paymentScopeKey && recoveryEntry.error && <p role="alert" className="text-sm text-destructive">{recoveryEntry.error}</p>}
            {canPay || hasRecovery ? (
              <QuickSalesPaymentDialog
                open={payOpen}
                stationChannel={stationChannel}
                onClose={() => setPayOpen(false)}
                invoiceId={inv.id}
                invoiceNumber={inv.invoiceNumber}
                customerName={inv.customerName}
                remainingAmount={remaining.toFixed(2)}
                totalAmount={inv.total}
                paidAmount={inv.paidAmount}
                branchId={Number(inv.branchId)}
                onSuccess={() => {
                  setRecoveryEntry(current => current.key === paymentScopeKey ? { key: paymentScopeKey, pending: false, error: "" } : current);
                  void q.refetch();
                }}
              />
            ) : null}
          </div>
        ) : null}
      </SheetContent>
      <SalesReturnDrawer
        invoiceId={inlineReturnId}
        initialMode="FULL"
        onClose={() => setInlineReturnId(null)}
        onSuccess={() => {
          setInlineReturnId(null);
          void q.refetch();
        }}
      />
      <QuickCancelInvoiceDialog
        invoiceId={inlineCancelId}
        open={inlineCancelId != null}
        onOpenChange={(v) => { if (!v) setInlineCancelId(null); }}
        onSwitchToReturn={(id) => setInlineReturnId(id)}
        onSuccess={() => {
          setInlineCancelId(null);
          void q.refetch();
        }}
      />
      {inv && canWriteOffBadDebt ? (
        <BadDebtWriteOffDialog
          open={badDebtOpen}
          onOpenChange={setBadDebtOpen}
          invoiceId={inv.id}
          invoiceNumber={inv.invoiceNumber}
          customerName={inv.customerName ?? null}
          remainingDue={remaining.toFixed(2)}
          onSuccess={() => {
            void q.refetch();
            void utils.sales.list.invalidate();
          }}
        />
      ) : null}
    </Sheet>
  );
}
