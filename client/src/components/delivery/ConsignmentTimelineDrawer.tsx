import { deliverySourceView } from "@shared/deliverySource";
import { DeliverySourceLink } from "./DeliverySourceLink";
import { lifecycleActionAllowed } from "@/lib/lifecycleActionPermission";
/**
 * **درج تفصيل الإرسالية** (٢٢/٨) — الشاشة التي كانت مفقودة: «ماذا حدث لهذا الطرد؟».
 * `deliveryEvents` يكتب لكلّ انتقال إلزامياً، لكن لا مستهلكَ له في الواجهة قبل اليوم.
 *
 * يُفتح بالنقر على رقم الإرسالية في أيّ جدول (قيد التوصيل، تسوية، …) — سؤالٌ يوميّ («أين
 * طردي؟ من أخرجه؟ متى قُبل؟ لماذا فشل؟») بإجابةٍ واحدة: بيانات + خط زمن + قيود دفتر.
 */
import { useState } from "react";
import { AlertCircle, CheckCircle2, ExternalLink, FileText, Loader2, MapPin, MessageCircle, Package, Pencil, Phone, RotateCcw, ShieldAlert, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { EmptyState } from "@/components/EmptyState";
import { trpc } from "@/lib/trpc";
import { fmt, D } from "@/lib/money";
import { fmtDateTime } from "@/lib/date";
import { cn } from "@/lib/utils";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { MoneyInput } from "@/components/form/MoneyInput";
import {
  CONSIGNMENT_VIEW_AR,
  CONSIGNMENT_VIEW_CLS,
  deriveConsignmentView,
} from "@shared/consignmentView";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
// موجة D6 (٢/٩/٢٦): أربعةُ قواميس كانت مُعرَّفةً هنا — نوعُ الحدث وسلطتُه ونوعُ قيد الدفتر
// وإشارتُه. نُقلت إلى `@shared` كي يحرسها اختبارٌ ويستهلكها أيُّ قارئٍ ثانٍ لنفس الجدولين
// (تقريرٌ أو كشفُ جهة) بلا اختراع تسميةٍ موازية.
import { deliveryEventAuthority, deliveryEventLabel, statementDifferenceEventDetails } from "@shared/deliveryEventType";
import { isShortfallReason, SHORTFALL_REASON_LABEL_AR } from "@shared/shortfallReason";
import { printShopFeeSettlementVoucher } from "./printRemittanceReceipt";
import { deliveryLedgerEntryLabel, deliveryLedgerEntrySign } from "@shared/deliveryLedgerEntryType";
import { ShipmentDetailsPanel } from "./ShipmentDetailsPanel";
import { PartialDeliverySettlementButton } from "./PartialDeliverySettlementButton";
import { CreditCollectionTermsEditor } from "./CreditCollectionTermsEditor";
import { TrackingBarcodeInput } from "./TrackingBarcodeInput";

/** لون النقطة الزمنية بحسب نوع الحدث — يقود العين للأخطر. */
function eventDot(eventType: string): string {
  if (eventType === "DELIVERED") return "bg-[var(--sem-pos)]";
  if (eventType === "FAILED" || eventType === "CANCELLED" || eventType === "STALE_ESCALATED")
    return "bg-[var(--sem-danger)]";
  if (eventType === "RETURN_DECLARED" || eventType === "RETURNED") return "bg-[var(--sem-warn)]";
  return "bg-[var(--sem-info)]";
}

/** مكوّن تعديل رقم التتبع inline — زر قلم يفتح حقل تعديل صغيراً. */
function TrackingRefEditor({ consignmentId, current }: { consignmentId: number; current: string | null }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(current ?? "");
  const utils = trpc.useUtils();
  const update = trpc.delivery.updateTrackingRef.useMutation({
    onSuccess: () => {
      void utils.delivery.consignmentTimeline.invalidate({ consignmentId });
      setEditing(false);
    },
  });
  if (!editing) {
    return (
      <Button
        size="icon"
        variant="ghost"
        className="size-7 shrink-0"
        aria-label="تعديل رقم التتبع"
        title="تعديل رقم التتبع"
        onClick={() => { setValue(current ?? ""); setEditing(true); }}
      >
        <Pencil aria-hidden className="size-3.5" />
      </Button>
    );
  }
  return (
    <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); update.mutate({ consignmentId, externalTrackingRef: value.trim() || null }); }}>
      <div className="w-52">
        <TrackingBarcodeInput
          aria-label="رقم التتبع الخارجي"
          value={value}
          onChange={setValue}
          maxLength={100}
          size="compact"
          inputClassName="h-7 text-xs"
          autoFocus
        />
      </div>
      <Button type="submit" size="sm" variant="default" className="h-7 px-2 text-xs" disabled={update.isPending}>حفظ</Button>
      <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setEditing(false)}>إلغاء</Button>
    </form>
  );
}

/** لوحة حسم بنود العهدة المعلّقة للمراجعة (`REVIEW_REQUIRED`) داخل درج الإرسالية. */
function ConsignmentCustodyReviewSection({
  consignmentId,
  canResolve,
  onResolved,
}: {
  consignmentId: number;
  canResolve: boolean;
  onResolved: () => void;
}) {
  const reviewsQ = trpc.delivery.workflow.listCustodyReviews.useQuery(
    { consignmentId },
    { enabled: consignmentId > 0 },
  );
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [costs, setCosts] = useState<Record<number, string>>({});
  const resolveMut = trpc.delivery.workflow.resolveCustodyReview.useMutation({
    onSuccess: () => {
      notify.ok("حُسمت مراجعة بند العهدة بنجاح");
      void reviewsQ.refetch();
      onResolved();
    },
    onError: (e) => notify.err(e),
  });
  const items = reviewsQ.data ?? [];
  if (items.length === 0) return null;
  return (
    <section className="space-y-2 rounded-lg border border-[var(--sem-warn)]/45 bg-[var(--sem-warn-bg)]/40 p-3">
      <div className="flex items-center gap-2 text-xs font-black text-[var(--sem-warn)]">
        <ShieldAlert aria-hidden className="size-4" />
        بنود عهدة تتطلب مراجعة تكلفة / حركة ({items.length})
      </div>
      <div className="space-y-2">
        {items.map((item) => {
          const itemId = Number(item.id);
          const note = notes[itemId] ?? "";
          const cost = costs[itemId] ?? (item.originalIssueUnitCost ?? "");
          return (
            <div key={itemId} className="space-y-2 rounded-md border bg-card p-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono font-bold" dir="ltr">{item.sourceLineKey}</span>
                <span className="text-muted-foreground">الكمية: {item.baseQuantity}</span>
              </div>
              {item.reviewReason && (
                <p className="text-muted-foreground">{item.reviewReason}</p>
              )}
              {canResolve ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  <MoneyInput
                    ariaLabel={`تكلفة الوحدة الموثقة لبند العهدة ${itemId}`}
                    value={cost}
                    onChange={(v) => setCosts((prev) => ({ ...prev, [itemId]: v }))}
                    placeholder="تكلفة الوحدة (اختياري)"
                  />
                  <Input
                    aria-label={`ملاحظة حسم مراجعة بند العهدة ${itemId}`}
                    value={note}
                    onChange={(e) => setNotes((prev) => ({ ...prev, [itemId]: e.target.value }))}
                    placeholder="توثيق التحقق وحسم المراجعة (3 أحرف فأكثر)"
                  />
                  <div className="sm:col-span-2 flex justify-end">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1 px-2.5 text-xs"
                      disabled={resolveMut.isPending || note.trim().length < 3}
                      onClick={() =>
                        resolveMut.mutate({
                          custodyItemId: itemId,
                          expectedVersion: Number(item.version),
                          reviewNote: note.trim(),
                          ...(cost.trim() !== "" ? { verifiedUnitCost: cost.trim() } : {}),
                          clientRequestId: `custody-resolve-${itemId}-${item.version}`,
                        })
                      }
                    >
                      <CheckCircle2 aria-hidden className="size-3.5" />
                      اعتماد وحسم المراجعة
                    </Button>
                  </div>
                </div>
              ) : (
                <p className="text-2xs text-muted-foreground">يتطلب حسمها صلاحية مدير الفرع أو المالك.</p>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export interface ConsignmentTimelineDrawerProps {
  /** `null` = مغلق. تمرير `id` ⇒ يفتح ويسحب البيانات. */
  consignmentId: number | null;
  onClose: () => void;
}

export function ConsignmentTimelineDrawer({ consignmentId, onClose }: ConsignmentTimelineDrawerProps) {
  const isOpen = consignmentId != null;
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const canEditTracking = lifecycleActionAllowed(me.data, "delivery.updateTrackingRef", !!me.data
    && moduleAccessAllowed(
      me.data.role as RoleKey,
      (me.data.permissionsOverride ?? null) as PermissionMap | null,
      "store",
      "FULL",
      ["cashier", "manager"],
    ));
  const canEditCollection = lifecycleActionAllowed(me.data, "delivery.reassignConsignment", !!me.data && moduleAccessAllowed(me.data.role as RoleKey, (me.data.permissionsOverride ?? null) as PermissionMap | null, "store", "FULL", ["cashier", "manager"]));
  const canManagerAct = Boolean(
    me.data &&
      (me.data.isOwner === true ||
        me.data.role === "admin" ||
        me.data.role === "manager"),
  );
  const canUndoDelivery = lifecycleActionAllowed(
    me.data,
    "delivery.undoDeliveryConfirmation",
    canManagerAct,
  );
  const undoDeliveryMut = trpc.delivery.undoDeliveryConfirmation.useMutation({
    onSuccess: () => {
      notify.ok("تم التراجع عن تأكيد التسليم وإعادة الطرد إلى قيد التوصيل");
      void Promise.all([
        utils.delivery.invalidate(),
        utils.sales.invalidate(),
        utils.reception.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });
  const q = trpc.delivery.consignmentTimeline.useQuery(
    { consignmentId: consignmentId ?? 0 },
    { enabled: isOpen },
  );

  const cn_ = q.data?.consignment;
  const viewKey = cn_
    ? deriveConsignmentView({
        parcelStatus: cn_.parcelStatus,
        status: cn_.status,
        moneyStatus: cn_.moneyStatus,
        returnDeclaredAt: cn_.returnDeclaredAt,
        partyHasPortal: cn_.partyHasPortal,
        hasPartialReturn: D(cn_.invoiceReturnedTotal ?? 0).gt(0) && D(cn_.invoiceReturnedTotal ?? 0).lt(D(cn_.invoiceTotal ?? 0)),
        partialReturnReceived: cn_.partialReturnReceived,
      })
    : null;
  const phone = (cn_?.recipientPhone ?? "").trim();

  return (
    <Sheet open={isOpen} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="w-full sm:max-w-2xl overflow-y-auto" dir="rtl">
        <SheetHeader className="border-b">
          <SheetTitle className="flex items-center gap-2 text-base">
            <Package aria-hidden className="size-5 text-primary" />
            <span dir="ltr" className="tabular-nums">{cn_?.consignmentNumber ?? `#${consignmentId ?? ""}`}</span>
            {viewKey && (
              <span className={cn("rounded-md border px-2 py-0.5 text-2xs font-extrabold", CONSIGNMENT_VIEW_CLS[viewKey])}>
                {CONSIGNMENT_VIEW_AR[viewKey]}
              </span>
            )}
          </SheetTitle>
          {cn_ && (
            <SheetDescription>
              {cn_.partyName ?? "بلا جهة"}
              {cn_.driverName ? ` — سائق: ${cn_.driverName}` : cn_.assignedUserId ? "" : " · بلا سائق مُسنَد"}
            </SheetDescription>
          )}
        </SheetHeader>

        {q.isLoading ? (
          <div className="flex items-center justify-center p-16 text-muted-foreground">
            <Loader2 aria-hidden className="me-2 size-6 animate-spin" />
            جارٍ تحميل الخطّ الزمنيّ…
          </div>
        ) : q.isError || !q.data || !cn_ ? (
          <div className="p-6">
            <EmptyState icon={AlertCircle} title="تعذّر التحميل" description="لم يُعثَر على الإرسالية أو حدث خطأ في القراءة." />
            <div className="mt-3 text-center">
              <Button variant="outline" size="sm" onClick={() => void q.refetch()}>إعادة المحاولة</Button>
            </div>
          </div>
        ) : (
          <div className="space-y-6 px-4 pb-6">
            {q.data.shipment && q.data.shipment.memberCount > 1 && <ShipmentDetailsPanel key={q.data.shipment.leaderConsignmentId} shipment={q.data.shipment} />}
            {(q.data.shipment?.memberCount ?? 1) === 1 && viewKey === "PARTIAL_RETURN_PENDING" && <PartialDeliverySettlementButton consignmentId={cn_.id} />}
            {canUndoDelivery &&
              (q.data.shipment?.memberCount ?? 1) === 1 &&
              cn_.parcelStatus === "DELIVERED" &&
              cn_.courierDeliveredAt != null &&
              cn_.returnDeclaredAt == null &&
              cn_.remittanceId == null &&
              cn_.feeSettledAt == null &&
              D(cn_.collectedAmount ?? 0).isZero() &&
              D(cn_.counterSettledAmount ?? 0).isZero() &&
              !["RETURNED", "CANCELLED", "WRITTEN_OFF", "PARTIAL"].includes(cn_.status) &&
              cn_.sourceType !== "AFTERCARE_EXECUTION" &&
              cn_.sourceType !== "FULFILLMENT_REQUEST" && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/40 p-3 text-xs">
                  <span className="font-bold text-foreground">
                    أُكّد تسليم هذا الطرد دون توريد أو تسوية لاحقة — يمكن التراجع عنه إذا سُجّل بالخطأ.
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1 px-2.5 text-xs"
                    disabled={undoDeliveryMut.isPending}
                    onClick={async () => {
                      const ok = await confirm({
                        variant: "danger",
                        title: `التراجع عن تأكيد تسليم ${cn_.consignmentNumber}`,
                        description:
                          "سيتم عكس تبرئة ذمة العميل وعهدة المندوب واستحقاق الأجرة ذرياً وإعادة الطرد إلى حالة قيد التوصيل.",
                        confirmText: "تأكيد التراجع عن التسليم",
                      });
                      if (!ok) return;
                      undoDeliveryMut.mutate({
                        consignmentId: cn_.id,
                        reason: "تأكيد تسليم بالخطأ — التراجع من سجل الإرسالية",
                        clientRequestId: crypto.randomUUID(),
                      });
                    }}
                  >
                    <RotateCcw aria-hidden className="size-3.5" />
                    تراجع عن التسليم
                  </Button>
                </div>
              )}
            <ConsignmentCustodyReviewSection
              consignmentId={cn_.id}
              canResolve={canManagerAct}
              onResolved={() => void utils.delivery.consignmentTimeline.invalidate({ consignmentId: cn_.id })}
            />
            <CreditCollectionTermsEditor consignment={cn_} canEdit={canEditCollection} grouped={(q.data.shipment?.memberCount ?? 1) > 1} collectionStarted={q.data.ledger.some((entry) => ["COD_COLLECTED", "COD_REMITTED", "SHORTFALL_ASSIGNED", "SHORTFALL_SETTLED", "COD_WRITTEN_OFF"].includes(entry.entryType))} />
            {/* بيانات المستلم والعنوان */}
            <section>
              <h3 className="mb-2 text-xs font-black text-muted-foreground">المستلم والعنوان</h3>
              <div className="grid gap-2 rounded-lg border bg-card/50 p-3 text-sm">
                <div className="flex items-center gap-2">
                  <User aria-hidden className="size-3.5 text-muted-foreground" />
                  <span className="font-medium">{cn_.recipientName ?? cn_.customerName ?? "—"}</span>
                </div>
                {phone && (
                  <div className="flex items-center gap-2">
                    <Phone aria-hidden className="size-3.5 text-muted-foreground" />
                    <a href={`tel:${phone}`} dir="ltr" className="font-mono text-primary hover:underline">{phone}</a>
                    <Button asChild size="sm" variant="outline" className="ms-auto h-7 px-2">
                      <a
                        href={`https://wa.me/${phone.replace(/[^\d]/g, "")}`}
                        target="_blank"
                        rel="noreferrer"
                        aria-label="مراسلة المستلم عبر واتساب"
                        title="مراسلة المستلم عبر واتساب"
                      >
                        <MessageCircle aria-hidden className="size-3" />
                      </a>
                    </Button>
                  </div>
                )}
                {cn_.address && (
                  <div className="flex items-start gap-2">
                    <MapPin aria-hidden className="mt-0.5 size-3.5 text-muted-foreground" />
                    <span className="leading-relaxed text-muted-foreground">{cn_.address}</span>
                  </div>
                )}
              </div>
            </section>

            {/* المستند المصدر */}
            <section>
              <h3 className="mb-2 text-xs font-black text-muted-foreground">المستند المصدر</h3>
              <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card/50 p-3 text-sm">
                <span className="rounded bg-muted px-1.5 py-0.5 text-2xs font-bold text-muted-foreground">
                  {deliverySourceView(cn_).label}
                </span>
                <DeliverySourceLink source={cn_} />
                {cn_.orderNumber && <span className="font-mono text-xs" dir="ltr">{cn_.orderNumber}</span>}
                {cn_.invoiceId && (
                  <a href={`/invoices/${cn_.invoiceId}`} className="ms-auto inline-flex items-center gap-1 text-primary hover:underline">
                    <FileText aria-hidden className="size-3.5" />
                    <span dir="ltr">{cn_.invoiceNumber ?? `#${cn_.invoiceId}`}</span>
                    <ExternalLink aria-hidden className="size-3" />
                  </a>
                )}
                {cn_.workOrderId && (
                  <a href={`/work-orders/${cn_.workOrderId}`} className={cn("inline-flex items-center gap-1 text-primary hover:underline", !cn_.invoiceId && "ms-auto")}>
                    <span>أمر شغل</span>
                    <ExternalLink aria-hidden className="size-3" />
                  </a>
                )}
              </div>
            </section>

            {/* رقم التتبع / المرجع الخارجي للشركة */}
            <section>
              <h3 className="mb-2 text-xs font-black text-muted-foreground">مرجع شركة التوصيل</h3>
              <div className="flex items-center gap-2 rounded-lg border bg-card/50 p-3 text-sm">
                <span dir="ltr" className="flex-1 font-mono text-sm">
                  {cn_.externalTrackingRef ?? <span className="text-muted-foreground text-xs">لم يُدخَل رقم تتبع بعد</span>}
                </span>
                {canEditTracking && (
                  <TrackingRefEditor consignmentId={cn_.id} current={cn_.externalTrackingRef ?? null} />
                )}
              </div>
            </section>

            {/* المبالغ */}
            <section>
              <h3 className="mb-2 text-xs font-black text-muted-foreground">المبالغ</h3>
              <div className="grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border bg-card/50 p-3 text-sm">
                <div className="flex justify-between border-b pb-1"><span className="text-muted-foreground">مبلغ COD</span><span dir="ltr" className="tabular-nums font-bold">{fmt(cn_.codAmount)}</span></div>
                <div className="flex justify-between border-b pb-1"><span className="text-muted-foreground">المُحصَّل</span><span dir="ltr" className="tabular-nums font-bold text-[var(--sem-pos)]">{fmt(cn_.collectedAmount)}</span></div>
                <div className="flex justify-between border-b pb-1"><span className="text-muted-foreground">سُدِّد بالكاونتر</span><span dir="ltr" className="tabular-nums font-bold text-[var(--sem-info)]">{fmt(cn_.counterSettledAmount ?? "0")}</span></div>
                <div className="flex justify-between border-b pb-1">
                  <span className="text-muted-foreground">الأجرة</span>
                  <span dir="ltr" className="tabular-nums font-bold">{fmt(cn_.deliveryFee)}</span>
                </div>
                <div className="col-span-2 flex justify-between text-2xs text-muted-foreground">
                  <span>طريقة قبض الأجرة</span>
                  <span className="font-bold">
                    {cn_.feeCollection === "COURIER" ? "يقبضها المندوب من العميل" : cn_.feeCollection === "COUNTER" ? "قُبضت بالدرج أمانةً" : "على المكتبة"}
                  </span>
                </div>
              </div>
            </section>

            {/* الرجوع المُعلَن (لو موجود) */}
            {cn_.returnDeclaredAt != null && (
              <section>
                <div className="rounded-lg border border-[var(--sem-warn)]/45 bg-[var(--sem-warn-bg)] p-3 text-sm">
                  <div className="mb-1 flex items-center gap-2 font-black text-[var(--sem-warn)]">
                    <AlertCircle aria-hidden className="size-4" />
                    رجوع مُعلَن — بانتظار الاستلام
                  </div>
                  <div className="text-muted-foreground">
                    {cn_.returnDeclaredReason ?? "بلا سبب مُوَثَّق"} · {fmtDateTime(cn_.returnDeclaredAt as unknown as string)}
                  </div>
                </div>
              </section>
            )}

            {/* الخط الزمنيّ */}
            <section>
              <h3 className="mb-3 text-xs font-black text-muted-foreground">خط زمن الطرد ({q.data.events.length})</h3>
              {q.data.events.length === 0 ? (
                <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">لا أحداث مُسجَّلة بعد.</div>
              ) : (
                <ol className="space-y-2 border-s ps-4">
                  {q.data.events.map((ev) => {
                    const sourceLabel = deliveryEventAuthority(ev.payload);
                    const reason = (ev.payload as { reason?: string } | null)?.reason;
                    const difference = ev.eventType === "STATEMENT_DIFFERENCE" ? statementDifferenceEventDetails(ev.payload) : null;
                    return (
                      <li key={ev.id} className="relative">
                        <span className={cn("absolute -start-[21px] top-2 size-2.5 rounded-full ring-2 ring-background", eventDot(ev.eventType))} />
                        <div className="rounded-md border bg-card/50 p-2 text-sm">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-black">{deliveryEventLabel(ev.eventType)}</span>
                            <span className="text-2xs text-muted-foreground" dir="ltr">{fmtDateTime(ev.occurredAt as unknown as string)}</span>
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1 text-2xs text-muted-foreground">
                            <span>الفاعل: {ev.actorName ?? "النظام"}</span>
                            {sourceLabel && (
                              <span className="rounded bg-muted px-1.5 py-px font-bold">{sourceLabel}</span>
                            )}
                            {ev.fromParcelStatus && ev.toParcelStatus && ev.fromParcelStatus !== ev.toParcelStatus && (
                              <span className="text-2xs" dir="ltr">
                                {ev.fromParcelStatus} → {ev.toParcelStatus}
                              </span>
                            )}
                          </div>
                          {reason && (
                            <div className="mt-1 text-2xs font-bold text-[var(--sem-danger)]">{reason}</div>
                          )}
                          {ev.eventType === "SHOP_FEE_AUTO_OFFSET" && (() => {
                            const p = ev.payload as {
                              offsetAmount?: string;
                              totalFee?: string;
                              partyBalanceBefore?: string;
                              partyBalanceAfter?: string;
                              parcelAllocations?: Array<{ consignmentId: number; amount: string }>;
                            } | null;
                            if (!p?.offsetAmount) return null;
                            return (
                              <div className="mt-2 space-y-1.5 rounded border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)]/40 p-2 text-xs">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span>
                                    استُقطعت <strong dir="ltr" className="tabular-nums">{fmt(p.offsetAmount)} د.ع</strong> من ذمة جهة التوصيل مقابل أجرة التوصيل على المكتبة
                                    {p.totalFee && Number(p.totalFee) > Number(p.offsetAmount) ? ` (من أصل ${fmt(p.totalFee)} د.ع)` : ""}.
                                  </span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className="h-7 px-2 text-2xs"
                                    onClick={() =>
                                      printShopFeeSettlementVoucher(cn_.partyName ?? "جهة التوصيل", {
                                        consignmentNumber: cn_.consignmentNumber,
                                        referenceNumber: cn_.invoiceNumber ?? cn_.orderNumber ?? null,
                                        recipientName: cn_.recipientName,
                                        deliveryFee: p.totalFee ?? cn_.deliveryFee,
                                        settledAmount: p.offsetAmount!,
                                        settlementLabel: "استقطاع مقاصة تلقائية من ذمة جهة التوصيل",
                                        voucherReference: `OFFSET-${cn_.consignmentNumber}`,
                                        partyBalanceBefore: p.partyBalanceBefore ?? null,
                                        partyBalanceAfter: p.partyBalanceAfter ?? null,
                                        actorName: ev.actorName ?? null,
                                        settledAt: ev.occurredAt as unknown as string,
                                        branchId: cn_.branchId,
                                      })
                                    }
                                  >
                                    طباعة وصل المقاصة
                                  </Button>
                                </div>
                                {p.partyBalanceBefore != null && p.partyBalanceAfter != null && (
                                  <p className="text-2xs text-muted-foreground">
                                    ذمة جهة التوصيل: قبل الحركة <strong dir="ltr">{fmt(p.partyBalanceBefore)} د.ع</strong> ← بعد الحركة <strong dir="ltr">{fmt(p.partyBalanceAfter)} د.ع</strong>
                                  </p>
                                )}
                                {Array.isArray(p.parcelAllocations) && p.parcelAllocations.length > 0 && (
                                  <p className="text-2xs text-muted-foreground">
                                    خصمت من عهدة {p.parcelAllocations.length} إرسالية مسلمة مفتوحة ({p.parcelAllocations.map((a) => `#${a.consignmentId}: ${fmt(a.amount)} د.ع`).join(" · ")}).
                                  </p>
                                )}
                              </div>
                            );
                          })()}
                          {ev.eventType === "SHOP_FEE_AUTO_OFFSET_REVERSED" && (() => {
                            const p = ev.payload as { restoredAmount?: string; reason?: string | null } | null;
                            if (!p?.restoredAmount) return null;
                            return (
                              <div className="mt-2 rounded border border-[var(--sem-warn)]/30 bg-[var(--sem-warn-bg)]/40 p-2 text-xs">
                                أُعيد مبلغ <strong dir="ltr" className="tabular-nums">{fmt(p.restoredAmount)} د.ع</strong> إلى ذمة جهة التوصيل لإلغاء المقاصة التلقائية.
                              </div>
                            );
                          })()}
                          {ev.eventType === "STATEMENT_DIFFERENCE" && (difference ? (
                            <div className="mt-2 space-y-1 text-xs">
                              <p>كشف الشركة: <strong dir="ltr">{difference.statementNumber}</strong>
                                {difference.remittanceId != null && <> · سند التوريد #{difference.remittanceId}</>}</p>
                              <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
                                {([
                                  ["المطلوب عند التسجيل", difference.dueBefore],
                                  ["القبض المثبت قبل التوريد", difference.provenBefore],
                                  ["المورّد لهذه الفاتورة", difference.remitted],
                                  ["الباقي في عهدة الجهة", difference.custodyRemaining],
                                  ["الباقي على العميل", difference.customerRemaining],
                                  ["العجز على جهة التوصيل", difference.partyShortfall],
                                ] as const).map(([label, amount]) => (
                                  <div key={label} className="flex justify-between gap-2">
                                    <dt>{label}</dt><dd dir="ltr" className="tabular-nums font-bold">{fmt(amount)} د.ع</dd>
                                  </div>
                                ))}
                              </dl>
                              {isShortfallReason(difference.shortfallReason) && <p>سبب العجز: {SHORTFALL_REASON_LABEL_AR[difference.shortfallReason]}</p>}
                            </div>
                          ) : <p className="mt-1 text-xs text-[var(--sem-danger)]">تفاصيل فرق الكشف غير مكتملة؛ راجع المستند الأصلي.</p>)}
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}
            </section>

            {/* قيود دفتر التوصيل */}
            {q.data.ledger.length > 0 && (
              <section>
                <h3 className="mb-2 text-xs font-black text-muted-foreground">قيود دفتر التوصيل ({q.data.ledger.length})</h3>
                <div className="rounded-lg border bg-card/50">
                  <table className="w-full text-xs">
                    <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
                      <tr>
                        <th className="p-2 text-start">التاريخ</th>
                        <th className="p-2 text-start">النوع</th>
                        <th className="p-2 text-end">المبلغ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {q.data.ledger.map((l) => {
                        const sign = deliveryLedgerEntrySign(l.entryType);
                        return (
                          <tr key={l.id} className="border-b last:border-0">
                            <td className="p-2 text-xs text-muted-foreground" dir="ltr">{fmtDateTime(l.occurredAt as unknown as string)}</td>
                            <td className="p-2 font-medium">{deliveryLedgerEntryLabel(l.entryType)}</td>
                            <td className={cn("p-2 text-end tabular-nums font-bold", sign > 0 ? "text-[var(--money-positive)]" : "text-[var(--money-negative)]")} dir="ltr">
                              {sign > 0 ? "+" : "−"}{fmt(l.amount)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
