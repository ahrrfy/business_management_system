import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearch } from "wouter";
import {
  AlertTriangle,
  Ban,
  Check,
  CheckCircle2,
  FileCheck2,
  History,
  MapPin,
  MessageCircle,
  Phone,
  Printer,
  RotateCcw,
  Send,
  ShieldCheck,
  Truck,
  Undo2,
  Wallet,
  XCircle,
} from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { PageHeader } from "@/components/PageHeader";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/PageState";
import { Button } from "@/components/ui/button";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { AppSelect } from "@/components/ui/AppSelect";
import { CashCounter } from "@/components/CashCounter";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { RowActions } from "@/components/list";
import { ShippingLabelSizeSelect } from "@/components/ShippingLabelSizeSelect";
import { DispatchDialog } from "@/components/delivery/DispatchDialog";
import { DeliveryDepartureOverlay, type DeliveryDepartureData } from "@/components/delivery/DeliveryDepartureOverlay";
import { WhatsAppStageActionsMenu } from "@/components/delivery/WhatsAppStageActionsMenu";
import { ConsignmentTimelineDrawer } from "@/components/delivery/ConsignmentTimelineDrawer";
import { PartialDeliverySettlementButton } from "@/components/delivery/PartialDeliverySettlementButton";
import { ReturnConsignmentDialog, type ReturnConsignmentTarget } from "@/components/delivery/ReturnConsignmentDialog";
import { ReconcileDeliveryArDialog } from "@/components/delivery/ReconcileDeliveryArDialog";
import { PartyBoardSection } from "@/components/delivery/PartyBoardSection";
import { DeliverySettleTab } from "@/components/delivery/DeliverySettleTab";
import { DeliveryReadyForDispatchTab } from "@/pages/DeliveryReadyForDispatchTab";
import { CollectConsignmentDialog } from "@/components/delivery/CollectConsignmentDialog";
import { CancelDeliveryAssignmentDialog } from "@/components/delivery/CancelDeliveryAssignmentDialog";
import { StaffConfirmDialog, FailReasonDialog, DeclareReturnDialog, ManualProofDialog } from "@/components/delivery/TransitActionDialogs";
import { confirm } from "@/lib/confirm";
import { fmtDateTime } from "@/lib/date";
import { notify } from "@/lib/notify";
import { playReadyBeep } from "@/lib/notifyBeep";
import { D, fmt } from "@/lib/money";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { type ShortfallReason } from "@shared/shortfallReason";
import { PARTY_EXPOSURE_LABEL_AR } from "@shared/partyExposure";
import { DELIVERY_TERMS as DT } from "@shared/deliveryTerminology";
import { filterOperationalRows } from "@/lib/deliveryOperations";
import { cn } from "@/lib/utils";
import { DeliveryManifestButton } from "@/components/delivery/DeliveryManifestButton";
import { preopenShippingLabelWindow } from "@/lib/printing/shippingLabel";
import { buildDeliveryManifestDoc, printDeliverySlip, printReadyOrderLabel } from "@/lib/printing/deliveryDocs";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { preopenDocumentWindow, printDoc } from "@/lib/printing/print";
import { printAssignmentCancelReceipt, printInvoicePaymentReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { useRealtimeEvent } from "@/lib/realtime";
import { REALTIME_EVENT_TYPES } from "@shared/realtimeEvents";
import { buildCourierAssignmentMessage, buildCustomerDispatchMessage, buildWorkOrderStatusMessage, openWhatsApp } from "@/lib/whatsapp";
import {
  CONSIGNMENT_VIEW_AR,
  CONSIGNMENT_VIEW_CLS,
  CONSIGNMENT_VIEW_ORDER,
  deriveConsignmentView,
  partialDeliveryStatusLabel,
  type ConsignmentViewKey,
} from "@shared/consignmentView";
import {
  DELIVERY_AGE_CLS,
  DELIVERY_AGE_ESCALATE_HOURS,
  deliveryAgeLevel,
  formatDeliveryAge,
} from "@shared/deliveryAging";

/**
 * إدارة التوصيل (COD) — طاولة عمل لا شاشة عرض (بلاغ المالك ٢٢/٨: «لماذا لا توجد أزرار لتنفيذ
 * كذا؟ لماذا لا يوجد توجيه وإسناد لكي تكون عاملاً حقيقياً للعمل؟»):
 *  - «جاهز للإرسال»: تعيين جهة توصيل + أجرة لطلبٍ جاهز ⇒ إصدار فاتورة COD + عهدة.
 *  - «قيد التوصيل»: طاولة تحكّم بكل انتقالات الطرد المشروعة — خروج جماعي بيد الموظف، إعلان
 *    رجوع، تعذّر، استلام مرتجع، إثبات يدوي، درج زمني كامل.
 *  - «تسوية المناديب»: جدول التزامات الجهات (الأقدم أولاً) + توريد الكشف + صرف الأجور المجمّع.
 */

type ReadyOrder = RouterOutputs["delivery"]["readyForDispatch"][number];
type OpenConsignment = RouterOutputs["delivery"]["openConsignments"]["rows"][number];
type InTransitRow = RouterOutputs["delivery"]["inTransit"]["rows"][number];
/** صفُّ «قيد التوصيل» بعد إلحاق حالة العرض المشتقّة (`deriveConsignmentView`). */
type TransitRow = InTransitRow & { viewKey: ConsignmentViewKey };
type PartyObligation = RouterOutputs["delivery"]["obligations"][number];
type RemittanceRow = RouterOutputs["delivery"]["remittances"][number];

const tabBtn = (active: boolean) =>
  cn(
    "inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-lg border px-3 py-1 text-xs font-bold transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)]",
    active
      ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
      : "border-transparent text-muted-foreground hover:text-foreground",
  );

// م١ PR-C: «board» = لوحة الخمسة أعمدة — الصورة الحيّة لكلّ جهة + «سوِّ اليوم» بتأكيدٍ واحد (PartyBoardSection).
type HubTabKey = "dispatch" | "transit" | "settle" | "board";
function readTabFromSearch(search: string): HubTabKey {
  const t = new URLSearchParams(search).get("tab");
  return t === "transit" ? "transit" : t === "settle" ? "settle" : t === "board" ? "board" : "dispatch";
}
function DeliveryHub({ section = "followup" }: { section?: "followup" | "settlement" }) {
  /**
   * ٢٣/٨ (Codex P1): `wouter/Link` يُنقّل داخل التطبيق فلا يُعاد mount للمكوّن — كان `tab`
   * يُقرأ من الـURL مرّةً على الـmount فقط، فيبقى «transit» حين ينقر الكاشير «سجّل التحصيل»
   * ولا تُركَّب `SettleTab` أبداً. `useSearch` من wouter يُحدَّث تفاعلياً على كل تنقّل ⇒
   * نُزامن `tab` معه في effect: النقر على الرابط يُظهر الشاشة الصحيحة فوراً، وإدخال التبويب
   * يدوياً يبقى يعمل (setTab يتقدّم على الـeffect للتحديث المحلّيّ الفوريّ).
   */
  const search = useSearch();
  const [tab, setTab] = useState<HubTabKey>(() =>
    section === "settlement" ? "settle" : readTabFromSearch(search),
  );
  useEffect(() => {
    setTab(section === "settlement" ? "settle" : readTabFromSearch(search));
  }, [search, section]);
  /**
   * شارةُ العدّاد: صفحةٌ واحدة (٢٠٠) تكفي عرفاً، ونضع «+» عندما يتجاوز العدد الصفحةَ الأولى
   * حتى لا يقرأ الكاشير رقماً كاذباً بعد الترقيم. الأعداد الدقيقة تحصل في التبويب نفسه.
   */
  const utils = trpc.useUtils();
  const transitFirstPage = trpc.delivery.inTransit.useQuery(undefined, { enabled: section === "followup" });
  const transitCount = transitFirstPage.data?.rows.length ?? 0;
  const transitMore = transitFirstPage.data?.hasMore ?? false;

  useRealtimeEvent(
    [
      REALTIME_EVENT_TYPES.DELIVERY_DISPATCHED,
      REALTIME_EVENT_TYPES.DELIVERY_COMPLETED,
      REALTIME_EVENT_TYPES.SHORTFALL_ASSIGNED,
      REALTIME_EVENT_TYPES.WORK_ORDER_STATUS_CHANGED,
    ],
    () => {
      void utils.delivery.inTransit.invalidate();
      void utils.delivery.readyForDispatch.invalidate();
      void utils.delivery.listParties.invalidate();
      void utils.delivery.obligations.invalidate();
    },
  );
  return (
    <div className="space-y-3 p-3 md:p-4" dir="rtl">
      <PageHeader
        title={section === "settlement" ? "تسوية جهات التوصيل" : "المتابعة والاستثناءات"}
        description={section === "settlement"
          ? "توريد العهد النقدية، دفع الأجور، ومعالجة العجز والفروق دون تسجيل قبض العميل مرتين."
          : "متابعة الجاهز وقيد التوصيل والمتعذر والراجع من مكان واحد."}
        icon={<Truck className="size-5 text-primary" aria-hidden />}
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <ShippingLabelSizeSelect />
          </div>
        }
      />
      {section === "followup" && (
        <div
          role="tablist"
          aria-label="مرشح حالة التوصيل"
          className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <button type="button" role="tab" aria-selected={tab === "dispatch"} onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })} className={tabBtn(tab === "dispatch")} onClick={() => setTab("dispatch")}>جاهز للإرسال</button>
          <button type="button" role="tab" aria-selected={tab === "transit"} onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })} className={tabBtn(tab === "transit")} onClick={() => setTab("transit")}>
            قيد التوصيل والاستثناءات
            {transitCount > 0 && (
              <span className="ms-1.5 rounded-full bg-[var(--sem-warn)] px-1.5 text-2xs font-black text-background tabular-nums">
                {transitCount}{transitMore ? "+" : ""}
              </span>
            )}
          </button>
          <button type="button" role="tab" aria-selected={tab === "board"} onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })} className={tabBtn(tab === "board")} onClick={() => setTab("board")}>ملخص الجهات</button>
        </div>
      )}
      {section === "settlement" ? <DeliverySettleTab /> : tab === "dispatch" ? <DeliveryReadyForDispatchTab /> : tab === "transit" ? <InTransitTab /> : <PartyBoardSection />}
    </div>
  );
}
export function DeliveryFollowupHub() {
  return <DeliveryHub section="followup" />;
}
export function DeliverySettlementHub() {
  return <DeliveryHub section="settlement" />;
}

export default DeliveryFollowupHub;

// ───────────────────────── تبويب: قيد التوصيل (طاولة عمل) ─────────────────────────
/**
 * الشاشة التي كانت مفقودة (بلاغ المالك ١٨/٨) وتحوّلت الآن إلى **طاولة عمل** (٢٢/٨):
 * كل صف يعرض «الإجراء التالي» الصحيح لحالته، تحديد جماعي لإجراءات الدُفعة (خروج/تعذّر/محضر
 * تسليم)، ودرج زمني بنقرةٍ واحدة على رقم الإرسالية.
 */
function InTransitTab() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  /**
   * Codex P1 #1 (٢٥/٨): تبويبُ «قيد التوصيل» طاولةُ عملٍ يفلتر عليها الكاشير ويأخذ إجراءاتٍ
   * جماعية — إخفاءُ صفوفٍ بالترقيم يعني إجراءً على «الكلّ» ينسى الطرود المُخفاة. نجمع كلّ
   * الصفحات (٥٠٠ لكل نداء) قبل السماح بأيّ فعلٍ يعتمد على القائمة.
   */
  const rows = trpc.delivery.inTransit.useInfiniteQuery(
    { limit: 500 },
    {
      refetchOnWindowFocus: true,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
    },
  );
  useEffect(() => {
    if (rows.hasNextPage && !rows.isFetchingNextPage) void rows.fetchNextPage();
  }, [rows.hasNextPage, rows.isFetchingNextPage, rows.fetchNextPage]);
  // م١ PR-C: لوحة الجهات تفتح هذا التبويب بفلترٍ وبحثٍ من الرابط (?view=…&q=…) — يُقرآن مرّةً عند التركيب.
  const transitSearch = useSearch();
  const [query, setQuery] = useState(() => new URLSearchParams(transitSearch).get("q") ?? "");
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [drawerId, setDrawerId] = useState<number | null>(null);
  const [failTarget, setFailTarget] = useState<{ ids: number[] } | null>(null);
  const [bulkFailurePending, setBulkFailurePending] = useState(false);
  const [manualProofTarget, setManualProofTarget] = useState<InTransitRow | null>(null);
  const [staffConfirmTarget, setStaffConfirmTarget] = useState<InTransitRow | null>(null);
  const [declareTarget, setDeclareTarget] = useState<InTransitRow | null>(null);
  const [reconcileArOpen, setReconcileArOpen] = useState(false);
  /** الطردُ المفتوحُ حوارُ إرجاعه — يحمل درجَ الردّ الذي كانت الشاشةُ عاجزةً عن تحديده. */
  const [returnTarget, setReturnTarget] = useState<ReturnConsignmentTarget | null>(null);
  const [collectTarget, setCollectTarget] = useState<InTransitRow | null>(null);
  const [cancelTarget, setCancelTarget] = useState<{
    id: number;
    number: string;
  } | null>(null);

  const canStaffHandover = useOperationPermission("delivery.staffHandover").allowed;
  const canStaffConfirm = useOperationPermission("delivery.staffConfirm").allowed;
  const canMarkFailed = useOperationPermission("delivery.staffMarkFailed").allowed;
  const canCollect = useOperationPermission("delivery.recordRemittance").allowed;
  const canCancelAssignment = useOperationPermission("delivery.cancelAssignment").allowed;
  const canDeclareReturn = useOperationPermission("delivery.declareReturn").allowed;
  const canReceiveReturn = useOperationPermission("delivery.returnConsignment").allowed;
  const isManager = useOperationPermission("delivery.manualProof").allowed;
  const canFulfil = canStaffHandover || canMarkFailed;

  // ── Mutations ──
  const invalidateAll = () => {
    utils.delivery.inTransit.invalidate();
    utils.delivery.obligations.invalidate();
    utils.delivery.listParties.invalidate();
    utils.delivery.openConsignments.invalidate();
    utils.delivery.readyForDispatch.invalidate();
    utils.workOrders.list.invalidate();
  };
  const handoverPrintRef = useRef<{ win: Window | null; rows: TransitRow[] } | null>(null);
  const declarePrintRef = useRef<{ win: Window | null; row: InTransitRow; reason: string } | null>(null);
  const returnPrintRef = useRef<{ win: Window | null; row: InTransitRow | undefined; consignmentId: number } | null>(null);
  const confirmPrintRef = useRef<{ win: Window | null; row: InTransitRow; collectedAmount: string; reference: string } | null>(null);
  const flushConfirmPrint = () => {
    const snap = confirmPrintRef.current;
    confirmPrintRef.current = null;
    // إثبات تسليم الطرد يسجّل المبلغ بعهدة المندوب (0 د.ع دخلت درج الكاشير الآن) — لا نطبع وصل قبض نقدي قبل التوريد الفعلي.
    if (snap?.win && !snap.win.closed) {
      try { snap.win.close(); } catch { /* noop */ }
    }
  };

  const staffHandover = trpc.delivery.staffHandover.useMutation({
    onSuccess: (r, variables) => {
      const snap = handoverPrintRef.current;
      handoverPrintRef.current = null;
      if (r.skipped.length) notify.warn(`خرج ${r.moved} طرداً؛ لم يخرج ${r.skipped.length}`, r.skipped.map((item) => `#${item.consignmentId}: ${item.reason}`).join(" · "));
      else notify.ok("خرجت الطرود مع المندوب", `أُخرج ${r.moved} طرداً`);
      const skippedIds = new Set(r.skipped.map((item) => item.consignmentId));
      const movedIds = new Set(variables.consignmentIds.filter((id) => !skippedIds.has(id)));
      const movedRows = (snap?.rows ?? []).filter((row) => movedIds.has(Number(row.id)));
      if (movedRows.length > 0) {
        const partyLabel = Array.from(new Set(movedRows.map((row) => row.partyName || "جهة توصيل"))).join(" / ");
        void printDoc(
          buildDeliveryManifestDoc(
            { name: partyLabel },
            movedRows.map((p) => ({
              consignmentNumber: p.consignmentNumber,
              invoiceNumber: p.invoiceNumber,
              orderNumber: p.orderNumber ?? null,
              recipientName: p.recipientName ?? p.customerName ?? null,
              recipientPhone: p.recipientPhone ?? null,
              address: p.address ?? null,
              codAmount: p.codDue,
              deliveryFee: (p as { deliveryFee?: string | null }).deliveryFee ?? null,
            })),
            { cashierName: me.data?.name ?? null },
          ),
          snap?.win ? { into: snap.win } : undefined,
        );
      } else {
        try { snap?.win?.close(); } catch { /* noop */ }
      }
      setSelectedIds((previous) => new Set(Array.from(previous).filter((id) => !movedIds.has(id))));
      invalidateAll();
    },
    onError: (e) => {
      try { handoverPrintRef.current?.win?.close(); } catch { /* noop */ }
      handoverPrintRef.current = null;
      notify.err(e);
    },
  });
  const staffMarkFailed = trpc.delivery.staffMarkFailed.useMutation({
    onSuccess: () => { notify.ok("وُسم متعذّر التسليم"); invalidateAll(); },
    onError: (e) => notify.err(e),
  });
  const declareReturn = trpc.delivery.declareReturn.useMutation({
    onSuccess: (res) => {
      const snap = declarePrintRef.current;
      declarePrintRef.current = null;
      notify.ok("سُجّل رجوعٌ مُعلَن", `تحرّر تحصيلٌ متوقّع ${fmt(res.releasedExposure ?? "0")} د.ع — والبضاعة تنتظر الاستلام والفحص`);
      if (snap) {
        void printAssignmentCancelReceipt(
          {
            action: "declareReturn",
            consignmentNumber: snap.row.consignmentNumber ?? String(snap.row.id),
            sourceRef: snap.row.orderNumber ?? snap.row.invoiceNumber ?? null,
            partyName: snap.row.partyName ?? null,
            recipientName: snap.row.recipientName ?? snap.row.customerName ?? null,
            codAmount: snap.row.codDue,
            reason: snap.reason,
            cashierName: me.data?.name ?? null,
          },
          snap.win ? { into: snap.win } : undefined,
        );
      }
      setDeclareTarget(null);
      invalidateAll();
    },
    onError: (e) => {
      try { declarePrintRef.current?.win?.close(); } catch { /* noop */ }
      declarePrintRef.current = null;
      notify.err(e);
    },
  });
  const retractDeclaredMut = trpc.delivery.retractDeclaredReturn.useMutation({
    onSuccess: (res) => {
      notify.ok(
        res.idempotentReplay
          ? "تم التراجع عن إعلان الرجوع مسبقاً"
          : "تم التراجع عن إعلان الرجوع وإعادة الطرد لدورة التوصيل",
      );
      invalidateAll();
    },
    onError: (e) => notify.err(e),
  });
  const undoDeliveryMut = trpc.delivery.undoDeliveryConfirmation.useMutation({
    onSuccess: (res) => {
      notify.ok(
        res.idempotentReplay
          ? "تم التراجع عن تأكيد التسليم مسبقاً"
          : `تم التراجع عن تأكيد تسليم ${res.consignmentNumber} وعكس آثاره ذرياً`,
      );
      invalidateAll();
    },
    onError: (e) => notify.err(e),
  });
  const returnCn = trpc.delivery.returnConsignment.useMutation({
    onSuccess: (_res, variables) => {
      const snap = returnPrintRef.current;
      returnPrintRef.current = null;
      const returnedToReady = (variables as { workOrderDisposition?: string }).workOrderDisposition === "RETURN_TO_READY";
      if (returnedToReady) {
        notify.ok("أُعيد أمر الشغل إلى «جاهز للتسليم»", "فُكّت عهدة المندوب وبقي أمر الشغل حيّاً في الاستقبال لإعادة الشحن أو التسليم المباشر.");
      } else {
        notify.ok("رجع الطرد للمكتبة", "عُكس البيع كاملاً: المخزون والفاتورة وذمّة العميل وعهدة المندوب.");
      }
      if (snap) {
        void printAssignmentCancelReceipt(
          {
            action: "cancelAssignment",
            consignmentNumber: snap.row?.consignmentNumber ?? String(snap.consignmentId),
            sourceRef: snap.row?.orderNumber ?? snap.row?.invoiceNumber ?? null,
            partyName: snap.row?.partyName ?? null,
            recipientName: snap.row?.recipientName ?? snap.row?.customerName ?? null,
            codAmount: snap.row?.codDue ?? "0",
            reason: returnedToReady
              ? "استلام مرتجع شحنة وإعادة أمر الشغل إلى جاهز للتسليم في الفرع"
              : "استلام مرتجع شحنة وعكس البيع في الفرع",
            cashierName: me.data?.name ?? null,
          },
          snap.win ? { into: snap.win } : undefined,
        );
      }
      setReturnTarget(null);
      invalidateAll();
    },
    onError: (e) => {
      try { returnPrintRef.current?.win?.close(); } catch { /* noop */ }
      returnPrintRef.current = null;
      notify.err(e);
    },
  });
  const manualProof = trpc.delivery.manualProof.useMutation({
    onSuccess: () => { flushConfirmPrint(); notify.ok("سُجّل إثبات التسليم اليدويّ", "أُثبت التسليم بالسلطة الاستثنائية — مُوثَّق في سجلّ التدقيق."); invalidateAll(); setManualProofTarget(null); },
    onError: (e) => { try { confirmPrintRef.current?.win?.close(); } catch { /* noop */ } confirmPrintRef.current = null; notify.err(e); },
  });
  const staffConfirm = trpc.delivery.staffConfirm.useMutation({
    onSuccess: () => { flushConfirmPrint(); notify.ok("تم التسليم", "سُجّل تأكيدُك بالمُسلَّم من المندوب — والنقد صار بذمّته حتى تسويته."); invalidateAll(); setStaffConfirmTarget(null); },
    onError: (e) => { try { confirmPrintRef.current?.win?.close(); } catch { /* noop */ } confirmPrintRef.current = null; notify.err(e); },
  });

  // ── Filtering ──
  const [stateFilter, setStateFilter] = useState<ConsignmentViewKey | "ALL">(() => {
    const v = new URLSearchParams(transitSearch).get("view");
    return v && (CONSIGNMENT_VIEW_ORDER as readonly string[]).includes(v) ? (v as ConsignmentViewKey) : "ALL";
  });
  const rowsWithView = useMemo(() => {
    const flat = (rows.data?.pages ?? []).flatMap((p) => p.rows);
    return flat.map((r) => ({
      ...r,
      viewKey: deriveConsignmentView({
        parcelStatus: r.parcelStatus,
        status: r.status,
        hasPartialReturn: D(r.invoiceReturnedTotal ?? 0).gt(0) && D(r.invoiceReturnedTotal ?? 0).lt(D(r.invoiceTotal ?? 0)),
        partialReturnReceived: r.partialReturnReceived,
        moneyStatus: r.moneyStatus,
        returnDeclaredAt: r.returnDeclaredAt,
        partyHasPortal: r.partyHasPortal,
      }),
    }));
  }, [rows.data]);
  const filtered = useMemo(() => {
    if (stateFilter === "ALL") return rowsWithView;
    return rowsWithView.filter((r) => r.viewKey === stateFilter);
  }, [rowsWithView, stateFilter]);
  const list = useMemo(() => filterOperationalRows(filtered, query), [filtered, query]);

  // ── Counts per view key (صادقة، بحسب الاشتقاق الموحّد) ──
  const counts = useMemo(() => {
    const map = new Map<ConsignmentViewKey, number>();
    for (const r of rowsWithView) map.set(r.viewKey, (map.get(r.viewKey) ?? 0) + 1);
    return map;
  }, [rowsWithView]);

  /**
   * ── Exposure totals — Slice DFP1 (٣٠/٨/٢٦، P1 #3a): يُشتقّان من `list` (نتيجة الفلاتر
   * والبحث)، لا من `rowsWithView` (الأصل الخام). كان الفلتر يُغيّر الصفوف المعروضة فيبقى
   * الرأس يُعلن مسؤوليّة الجهات كلّها — تناقضٌ بصريّ يوجّه المدير لقرارٍ خاطئ.
   * الآن: ما تراه هو ما يُجمَع في الرأس، ويُضاف رأسُ «قيمة البضاعة» بجوار «التحصيل» بلونٍ
   * حذر — طردٌ مدفوعٌ سلفاً بـ500,000 ليس «صفر مسؤوليّة»، والبضاعة بيد المندوب حتى تصل.
   */
  const totals = useMemo(() => {
    const codDue = list.reduce((sum, row) => sum.plus(D(row.codDue)), D(0)).toFixed(2);
    const goodsValue = list.reduce((sum, row) => {
      const value = D(row.invoiceTotal).minus(D(row.invoiceReturnedTotal));
      return sum.plus(value.isNegative() ? D(0) : value);
    }, D(0)).toFixed(2);
    return { codDue, goodsValue };
  }, [list]);

  // ── Bulk selection helpers ──
  const eligibleForHandoverIds = list.filter((r) => r.viewKey === "ASSIGNED" || r.viewKey === "AWAITING_STATEMENT").map((r) => Number(r.id));
  const selectedList = list.filter((r) => selectedIds.has(Number(r.id)));
  const toggleOne = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  /**
   * «تحديد كل المرئي» في `DataTable` يمرّ من هنا. الجدولُ يعمل بـ`pageSize={Infinity}`
   * عمداً (Codex P1 #1 أعلاه) ⇒ «المرئي» = كلّ الصفوف بعد الفلتر والبحث، وهو نفسُ نطاق
   * زرّ التحديد الجماعيّ القديم بالضبط — لا طردَ يختفي خلف ترقيمٍ ثمّ يسقط من إجراء الدُفعة.
   */
  const setManySelected = (ids: number[], value: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (value) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  // ── Bulk actions ──
  async function bulkHandover() {
    const ids = selectedList.filter((r) => r.viewKey === "ASSIGNED" || r.viewKey === "AWAITING_STATEMENT").map((r) => Number(r.id));
    if (ids.length === 0) { notify.err("لا طرود قابلة للخروج ضمن المحدَّد"); return; }
    const ok = await confirm({
      title: `تأكيد خروج ${ids.length} طرداً مع المندوب`,
      description: "سيُوسَم الطرد «خرج للتوصيل» ويُدوَّن في خطّه الزمنيّ بسلطة موظّف. يُستعمَل حين تُدار الجهةُ بكشفٍ لا ببوّابة سائق.",
      confirmText: "خرجت الطرود",
    });
    if (!ok) return;
    const targetRows = selectedList.filter((r) => r.viewKey === "ASSIGNED" || r.viewKey === "AWAITING_STATEMENT");
    handoverPrintRef.current = { win: preopenDocumentWindow(), rows: targetRows };
    staffHandover.mutate({ consignmentIds: ids, clientRequestId: crypto.randomUUID() });
  }

  const [singleHandoverParty, setSingleHandoverParty] = useState<number | null>(null); // unused reserved

  async function singleHandover(id: number) {
    const ok = await confirm({
      title: `خروج الطرد ${id} مع المندوب`,
      description: "تأكيد التسليم اليدويّ للسائق — يُنقَل «خرج للتوصيل» ويُدوَّن في الخطّ الزمنيّ.",
      confirmText: "خرج",
    });
    if (!ok) return;
    const targetRow = list.find((r) => Number(r.id) === id);
    handoverPrintRef.current = { win: preopenDocumentWindow(), rows: targetRow ? [targetRow] : [] };
    staffHandover.mutate({ consignmentIds: [id], clientRequestId: crypto.randomUUID() });
  }

  async function askDeclareReturn(r: InTransitRow) {
    setDeclareTarget(r);
  }
  /**
   * الحوارُ بدل `confirm()` النصّية: القبولُ وحده لا يكفي — حين يتعدّد الدرج المفتوح يطلب
   * الخادمُ `refundShiftId`، ولم يكن لهذه الشاشة حقلٌ يُعطيه ⇒ إرجاعُ طردٍ مدفوعٍ مستحيل.
   */
  function askReceiveReturn(r: InTransitRow) {
    setReturnTarget({
      consignmentId: r.id,
      label: `الإرسالية ${r.consignmentNumber ?? r.id}`,
      workOrderId: r.workOrderId ?? null,
      isWorkOrder: r.workOrderId != null || r.sourceType === "WORK_ORDER",
      isOnlineOrder: r.sourceType === "ONLINE_ORDER",
      returnDeclaredReason: (r as { returnDeclaredReason?: string | null }).returnDeclaredReason ?? null,
      parcelStatus: r.parcelStatus ?? null,
      deliveryFee: (r as { deliveryFee?: string | null }).deliveryFee ?? null,
      feeCollection: (r as { feeCollection?: string | null }).feeCollection ?? null,
      feeSettledAt: (r as { feeSettledAt?: unknown }).feeSettledAt ?? null,
    });
  }

  /**
   * أعمدةُ «قيد التوصيل» — موجة الجداول (٢/٩/٢٦). الجدول قائمةُ عرضٍ (أزرارُ الإجراء لا
   * تُعدّل حالةَ صفٍّ محلّية بل تفتح حواراً أو تُرسل طفرة) ⇒ يصحّ عليه `DataTable`.
   * تُعاد بناؤها عند تغيّر الصلاحيات أو أيّ `isPending` كي لا تتجمّد أزرارُ الصفّ مُفعَّلةً
   * أثناء تنفيذ طفرةٍ جارية.
   */
  const transitColumns = useMemo<ColumnDef<TransitRow, unknown>[]>(
    () => [
      {
        id: "consignment",
        header: "الإرسالية / الطلب",
        accessorFn: (r) => [r.consignmentNumber, r.orderNumber ?? r.invoiceNumber].filter(Boolean).join(" · "),
        meta: { width: "wide" },
        cell: ({ row }) => {
          const r = row.original;
          return (
            <>
              <div className="flex items-center gap-1.5">
                <button type="button" onClick={() => setDrawerId(Number(r.id))} className="font-bold tabular-nums text-primary hover:underline" dir="ltr">
                  {r.consignmentNumber}
                </button>
                <span className="rounded bg-muted px-1.5 py-px text-2xs font-bold text-muted-foreground">
                  {r.sourceType === "WORK_ORDER" ? "أمر شغل" : r.sourceType === "ONLINE_ORDER" ? "طلب متجر" : "فاتورة"}
                </span>
              </div>
              <div className="text-2xs text-muted-foreground" dir="ltr">
                {r.orderNumber ?? r.invoiceNumber ?? `#${r.sourceId}`}
              </div>
            </>
          );
        },
      },
      {
        id: "party",
        header: "الجهة والسائق",
        accessorFn: (r) => [r.partyName ?? "—", r.driverName ?? "بلا سائق مسند"].join(" · "),
        cell: ({ row }) => {
          const r = row.original;
          return (
            <>
              <div className="flex items-center gap-1.5">
                <span className="font-bold">{r.partyName ?? "—"}</span>
                {!r.partyHasPortal && (
                  <span className="rounded bg-[var(--sem-info-bg)] px-1 py-px text-2xs font-bold text-[var(--sem-info)]" title="جهةٌ تُدار بالكشف — لا بوّابة مندوب">كشف</span>
                )}
              </div>
              <div className="text-2xs text-muted-foreground">{r.driverName ?? "بلا سائق مسند"}</div>
            </>
          );
        },
      },
      {
        id: "recipient",
        header: "المستلم / العنوان",
        accessorFn: (r) => r.recipientName ?? r.customerName ?? "—",
        cell: ({ row }) => {
          const r = row.original;
          const phone = ((r.recipientPhone ?? (r as { customerPhone?: string | null }).customerPhone) ?? "").trim();
          return (
            <>
              <div>{r.recipientName ?? r.customerName ?? "—"}</div>
              <div className="text-2xs text-muted-foreground flex items-center gap-1 font-mono" dir="ltr">
                {phone ? (
                  <>
                    <Phone className="size-3 text-muted-foreground" />
                    <span>{phone}</span>
                  </>
                ) : (
                  "—"
                )}
              </div>
              {r.address && (
                <div className="mt-0.5 max-w-64 truncate text-2xs text-muted-foreground flex items-center gap-1" title={r.address}>
                  <MapPin className="size-3 text-muted-foreground shrink-0" />
                  <span className="truncate">{r.address}</span>
                </div>
              )}
            </>
          );
        },
      },
      {
        id: "view",
        header: "الحالة",
        accessorFn: (r) => CONSIGNMENT_VIEW_AR[r.viewKey],
        meta: { kind: "status", align: "start", width: "wide", wrap: true },
        cell: ({ row }) => {
          const r = row.original;
          const partialLabel = partialDeliveryStatusLabel({ status: r.status, parcelStatus: r.parcelStatus, hasPartialReturn: D(r.invoiceReturnedTotal ?? 0).gt(0) && D(r.invoiceReturnedTotal ?? 0).lt(D(r.invoiceTotal ?? 0)), partialReturnReceived: r.partialReturnReceived });
          return (
            <>
              <span className={cn("rounded-md border px-1.5 py-0.5 text-2xs font-extrabold", CONSIGNMENT_VIEW_CLS[r.viewKey])}>
                {CONSIGNMENT_VIEW_AR[r.viewKey]}
              </span>
              {r.viewKey === "DELIVERED_AWAITING_REMIT" && partialLabel && <div className="mt-1 text-2xs">{partialLabel}</div>}
              {r.returnDeclaredAt != null && (
                <div className="mt-0.5 max-w-56 text-2xs font-bold text-[var(--sem-warn)]">{r.returnDeclaredReason ?? "بلا سبب"}</div>
              )}
              {r.failureReason && <div className="mt-0.5 max-w-40 text-2xs text-[var(--sem-danger)]">{r.failureReason}</div>}
            </>
          );
        },
      },
      {
        id: "codDue",
        header: "متبقي البضاعة للتسوية",
        accessorFn: (r) => fmt(r.codDue),
        meta: { kind: "money" },
        cell: ({ row }) => <span className="font-black">{fmt(row.original.codDue)}</span>,
      },
      {
        id: "age",
        header: "العمر",
        accessorFn: (r) => formatDeliveryAge(Number(r.ageHours ?? 0)),
        meta: { align: "end", width: "status" },
        /* استثناءٌ مقصود على قاعدة «لا sortingFn»: النصّ يخلط الساعات والأيام («37 س» مقابل
           «5 أيام») فأيّ مقارنةٍ مشتقّة منه تقلب الترتيب — نفرز على الساعات الخام. */
        sortingFn: (a, b) => Number(a.original.ageHours ?? 0) - Number(b.original.ageHours ?? 0),
        cell: ({ row }) => {
          const ageHours = Number(row.original.ageHours ?? 0);
          return (
            <div className="inline-flex items-center gap-1">
              <span className={cn("rounded-md border px-1.5 py-0.5 text-2xs font-black", DELIVERY_AGE_CLS[deliveryAgeLevel(ageHours)])} dir="ltr">
                {formatDeliveryAge(ageHours)}
              </span>
              {ageHours >= DELIVERY_AGE_ESCALATE_HOURS && (
                <span className="rounded bg-[var(--sem-danger-bg)] px-1 py-px text-2xs font-bold text-[var(--sem-danger)]" title="طرد متصعَّد لركوده">تصعيد</span>
              )}
            </div>
          );
        },
      },
      {
        id: "nextAction",
        header: "الإجراء التالي",
        enableSorting: false,
        meta: { kind: "actions", align: "start", width: "wide", wrap: true },
        cell: ({ row }) => {
          const r = row.original, rowId = Number(r.id);
          const phone = (r.recipientPhone ?? "").trim();
          if (r.shipmentLeaderConsignmentId != null) {
            const shipmentDue = D((r as { shipmentCollectibleDue?: string | number | null }).shipmentCollectibleDue ?? r.codDue);
            const showCollect = canCollect && shipmentDue.gt(0) && ["DELIVERED_AWAITING_REMIT", "ASSIGNED", "AWAITING_STATEMENT", "IN_TRANSIT"].includes(r.viewKey);
            return (
              <div className="flex flex-wrap items-center gap-1">
                <Button size="sm" variant="outline" onClick={() => setDrawerId(r.shipmentLeaderConsignmentId!)}>الشحنة · {r.shipmentInvoiceCount} فواتير</Button>
                {showCollect && <Button size="sm" variant="default" className="font-bold gap-1" onClick={() => setCollectTarget(r)}><Wallet aria-hidden className="size-3" /> سجّل التحصيل</Button>}
              </div>
            );
          }
          return (
            <div className="flex flex-wrap items-center gap-1">
              {/* الإجراء التالي حسب الحالة */}
              {canStaffHandover &&
                (r.viewKey === "ASSIGNED" || r.viewKey === "AWAITING_STATEMENT") && (
                <Button size="sm" variant="outline" title="سلّمتُه للمندوب — يبدأ رحلة التوصيل" disabled={staffHandover.isPending} onClick={() => void singleHandover(rowId)}>
                  <Send aria-hidden className="size-3" /> أعطيتُه للمندوب
                </Button>
              )}
              {/*
                ٢٣/٨ — «تم التسليم» بيد الكاشير: للحالة اليوميّة الشائعة (اتصال المندوب/رسالة)
                — لا يحتاج انتظار كشف الشركة ولا موافقة المدير. سلطةٌ متوسّطة توثَّق باسمك.
              */}
              {canStaffConfirm && (r.viewKey === "ASSIGNED" || r.viewKey === "AWAITING_STATEMENT" || r.viewKey === "IN_TRANSIT") && (
                <Button size="sm" variant="default" title="أخبرَني المندوب أنه سلّمه للزبون" disabled={staffConfirm.isPending} onClick={() => setStaffConfirmTarget(r)}>
                  <CheckCircle2 aria-hidden className="size-3" /> تم التسليم
                </Button>
              )}
              {canMarkFailed &&
                (r.viewKey === "ASSIGNED" || r.viewKey === "AWAITING_STATEMENT" || r.viewKey === "IN_TRANSIT") && (
                <Button size="sm" variant="outline" title="لم يستلمه الزبون — نحتاج إعادة محاولة أو إرجاع" disabled={staffMarkFailed.isPending} onClick={() => setFailTarget({ ids: [rowId] })}>
                  <XCircle aria-hidden className="size-3" /> لم يُسلَّم
                </Button>
              )}
              {/*
                ٢٣/٨ — الجسر المفقود: الطرد سُلِّم لكن نقده لم يُورَّد بعد ⇒ زرٌّ واحد
                يفتح نافذة التحصيل والتوريد الفوري وتصفير الذمة مع إمكانية طباعة السند،
                مع خيار الانتقال المباشر لتبويب التسوية.
              */}
              {r.viewKey === "PARTIAL_RETURN_PENDING" && <PartialDeliverySettlementButton consignmentId={rowId} />}
              {canCollect && r.viewKey === "DELIVERED_AWAITING_REMIT" && (
                <>
                  <Button
                    size="sm"
                    variant="default"
                    className="font-bold gap-1"
                    title="قبض النقد من المندوب وإصدار سند التوريد فوراً"
                    onClick={() => setCollectTarget(r)}
                  >
                    <Wallet aria-hidden className="size-3" /> سجّل التحصيل
                  </Button>
                  <Button size="sm" variant="ghost" asChild title="الانتقال إلى تسوية الجهة بالكامل">
                    <Link href={`/delivery?tab=settlement&party=${r.partyId}`}>
                      تسوية الجهة
                    </Link>
                  </Button>
                  {isManager && Number(r.collectedAmount ?? 0) === 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      title="التراجع الذري عن تأكيد التسليم إذا أُكّد بالخطأ قبل أي توريد"
                      disabled={undoDeliveryMut.isPending}
                      onClick={async () => {
                        const ok = await confirm({
                          variant: "danger",
                          title: `التراجع عن تأكيد تسليم ${r.consignmentNumber ?? rowId}`,
                          description:
                            "سيتم عكس تبرئة ذمة العميل وعهدة المندوب واستحقاق الأجرة ذرياً وإعادة الطرد لحالة «قيد التوصيل».",
                          confirmText: "تأكيد التراجع عن التسليم",
                        });
                        if (!ok) return;
                        undoDeliveryMut.mutate({
                          consignmentId: rowId,
                          reason: "تأكيد تسليم بالخطأ — الطرد لا يزال لدى المندوب",
                          clientRequestId: crypto.randomUUID(),
                        });
                      }}
                    >
                      تراجع عن التسليم
                    </Button>
                  )}
                </>
              )}
              {/* إلغاء إسناد الطرد قبل قبوله أو عند تعذّره لإعادته للمخزن أو إعادة التوجيه */}
              {canCancelAssignment &&
                (r.viewKey === "ASSIGNED" || r.viewKey === "AWAITING_STATEMENT" || r.viewKey === "IN_TRANSIT" || r.viewKey === "FAILED") &&
                Number(r.collectedAmount ?? 0) === 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive hover:text-destructive hover:bg-destructive/10"
                  title="إلغاء إسناد الطرد للمندوب وتحرير العهدة وإعادته للفرز"
                  onClick={() => setCancelTarget({ id: rowId, number: r.consignmentNumber ?? String(rowId) })}
                >
                  <Ban aria-hidden className="size-3" /> إلغاء الإسناد
                </Button>
              )}
              {canDeclareReturn &&
                r.viewKey === "FAILED" &&
                r.returnDeclaredAt == null && (
                <Button size="sm" variant="outline" title="الشركة أخبرتنا أنّ الطرد راجعٌ إلينا" disabled={declareReturn.isPending} onClick={() => void askDeclareReturn(r)}>
                  <Undo2 aria-hidden className="size-3" /> الشركة تُرجعه
                </Button>
              )}
              {canDeclareReturn && r.viewKey === "RETURN_DECLARED" && r.parcelStatus !== "RETURNED" && (
                <Button
                  size="sm"
                  variant="ghost"
                  title="التراجع عن إعلان الرجوع إذا أُعلن بالخطأ قبل وصول الطرد"
                  disabled={retractDeclaredMut.isPending}
                  onClick={async () => {
                    const ok = await confirm({
                      variant: "warning",
                      title: `التراجع عن إعلان رجوع ${r.consignmentNumber ?? rowId}`,
                      description:
                        "ستُستعاد عهدة وتعرّض الإرسالية ويعود الطرد لدورة التوصيل لإعادة المحاولة أو التسليم.",
                      confirmText: "تأكيد التراجع عن إعلان الرجوع",
                    });
                    if (!ok) return;
                    retractDeclaredMut.mutate({
                      consignmentId: rowId,
                      ...((r.shipmentInvoiceCount != null && Number(r.shipmentInvoiceCount) > 1) ||
                      r.shipmentLeaderConsignmentId != null
                        ? { wholeShipment: true }
                        : {}),
                      reason: "إعلان رجوع بالخطأ — المندوب سيعيد المحاولة",
                      clientRequestId: crypto.randomUUID(),
                    });
                  }}
                >
                  تراجع عن إعلان الرجوع
                </Button>
              )}
              {canReceiveReturn &&
                (r.viewKey === "FAILED" || r.viewKey === "RETURN_DECLARED") && (
                <Button size="sm" variant="outline" title={r.returnDeclaredAt != null ? "وصلت البضاعة للمكتبة وفُحصت — أُعيدها للمخزون" : "وصلت البضاعة للمكتبة — أُعيدها للمخزون"} disabled={returnCn.isPending} onClick={() => void askReceiveReturn(r)}>
                  <RotateCcw aria-hidden className="size-3" /> استلمتُ الرجعة
                </Button>
              )}
              {/*
                ٢٢/٨ (Codex P2 #1): إثبات يدويّ يمرّ عبر `confirmConsignmentDelivery`
                الذي يرتدّ `alreadyDelivered` فوراً على أيّ طردٍ سبق ختمُه.
                ٢٣/٨: تصنيف السلطة صار: كاشير («تم التسليم») → مدير («تأكيد بموافقة مدير»).
                يظهر زرّ المدير كسلطةٍ أعلى لحالاتٍ تحتاج دليلاً مكتوباً موسَّعاً.
              */}
              {isManager && (r.viewKey === "ASSIGNED" || r.viewKey === "AWAITING_STATEMENT" || r.viewKey === "IN_TRANSIT") && (
                <Button size="sm" variant="outline" title="سلطةٌ استثنائية للمدير — بدليلٍ مكتوبٍ في التدقيق" disabled={manualProof.isPending} onClick={() => setManualProofTarget(r)}>
                  <ShieldCheck aria-hidden className="size-3" /> تأكيد المدير
                </Button>
              )}
              {phone && (
                <>
                  <Button size="sm" variant="ghost" asChild aria-label="اتصال بالمستلم" title="اتصال بالمستلم">
                    <a href={`tel:${phone}`} aria-label="اتصال بالمستلم"><Phone aria-hidden className="size-3" /></a>
                  </Button>
                  <WhatsAppStageActionsMenu
                    data={{
                      consignmentNumber: r.consignmentNumber,
                      orderNumber: r.orderNumber ?? r.invoiceNumber,
                      customerName: r.recipientName ?? r.customerName,
                      customerPhone: phone,
                      deliveryAddress: r.address,
                      courierName: r.partyName,
                      codAmount: r.codDue,
                    }}
                    target="customer"
                    size="sm"
                    variant="ghost"
                    iconOnly
                    label="رسائل واتساب للمستلم"
                  />
                </>
              )}
              <Button size="sm" variant="ghost" asChild aria-label="فتح جهة التوصيل وتسويتها" title="فتح جهة التوصيل وتسويتها">
                <Link href={`/delivery?tab=parties-hub&detail=${r.partyId}`} aria-label="فتح جهة التوصيل وتسويتها"><Wallet aria-hidden className="size-3" /></Link>
              </Button>
              <Button size="sm" variant="ghost" aria-label="خط زمن الطرد" title="خط زمن الطرد" onClick={() => setDrawerId(rowId)}>
                <History aria-hidden className="size-3" />
              </Button>
            </div>
          );
        },
      },
    ],
    [
      canFulfil,
      canStaffHandover,
      canStaffConfirm,
      canMarkFailed,
      canCollect,
      canCancelAssignment,
      canDeclareReturn,
      canReceiveReturn,
      isManager,
      staffHandover.isPending,
      staffMarkFailed.isPending,
      staffConfirm.isPending,
      declareReturn.isPending,
      returnCn.isPending,
      manualProof.isPending,
    ],
  );

  if (rows.isError) return <ErrorState onRetry={() => void rows.refetch()} />;

  return (
    <div className="space-y-4">
      {/* ─── الشريط العلوي: عدّادات صادقة + تعرّض مضاعف + بحث + إجراءات جماعية ─── */}
      <div className="flex flex-wrap items-center gap-2">
        {Boolean((me.data as { isOwner?: boolean } | undefined)?.isOwner) && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => setReconcileArOpen(true)}
            className="gap-1.5"
          >
            تسوية ذمم التوصيل العالقة
          </Button>
        )}
        <div
          className="inline-flex min-h-10 max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
          aria-label="حالة الطرد"
        >
          <button
            type="button"
            role="tab"
            aria-selected={stateFilter === "ALL"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            onClick={() => setStateFilter("ALL")}
            className={cn(
              "inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-lg border px-2.5 text-xs font-black transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)]",
              stateFilter === "ALL"
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            الكل{" "}
            <span className="ms-1 tabular-nums opacity-70">{rowsWithView.length}</span>
          </button>
          {CONSIGNMENT_VIEW_ORDER.filter((k) => k !== "CLOSED" && (counts.get(k) ?? 0) > 0).map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={stateFilter === k}
              onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
              onClick={() => setStateFilter(k)}
              className={cn(
                "inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-lg border px-2.5 text-xs font-black transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)]",
                stateFilter === k
                  ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {CONSIGNMENT_VIEW_AR[k]}{" "}
              <span className="ms-1 tabular-nums opacity-70">{counts.get(k) ?? 0}</span>
            </button>
          ))}
        </div>
        <UnifiedSearchInput
          value={query}
          onChange={setQuery}
          placeholder="بحث برقم الهاتف، اسم الزبون، رقم الفاتورة أو الإرسالية…"
          aria-label="بحث في طرود قيد التوصيل"
          className="h-10 max-w-md"
        />
        <div className="ms-auto flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded-md border bg-muted/40 px-2 py-1 font-bold" title="طرودٌ لم تُغلَق ماليّاً بعد (بالطريق أو مُسلَّمة بلا توريد نقدها)">
            طرود مفتوحة: <span className="tabular-nums">{list.length}</span>
          </span>
          <span className="rounded-md border border-[var(--sem-warn)]/45 bg-[var(--sem-warn-bg)] px-2 py-1 font-bold text-[var(--sem-warn)]" title="مبالغُ COD المطلوب تحصيلها من العملاء (لا تشمل الأجور)">
            قيد التحصيل من العملاء:{" "}
            <span className="tabular-nums" dir="ltr">{fmt(totals.codDue)}</span>{" "}
            د.ع
          </span>
          <span className="rounded-md border border-[var(--sem-info)]/45 bg-[var(--sem-info-bg)] px-2 py-1 font-bold text-[var(--sem-info)]">
            قيمة البضاعة المفتوحة:{" "}
            <span className="tabular-nums" dir="ltr">{fmt(totals.goodsValue)}</span>{" "}
            د.ع
          </span>
        </div>
      </div>

      {/* ─── شريط الإجراءات الجماعية (يظهر حين يوجد محدَّد) ─── */}
      {selectedIds.size > 0 && canFulfil && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-primary/40 bg-primary/5 p-2 text-sm">
          <span className="font-bold">
            المحدد المعروض:{" "}
            <span className="tabular-nums">{selectedList.length}</span> · المخفي
            المحفوظ: {selectedIds.size - selectedList.length}
          </span>
          {canStaffHandover &&
            eligibleForHandoverIds.filter((id) => selectedIds.has(id)).length > 0 && (
            <Button size="sm" variant="outline" disabled={staffHandover.isPending} onClick={bulkHandover}>
              <Send aria-hidden className="size-3.5" /> خرج مع المندوب ({selectedList.filter((r) => r.viewKey === "ASSIGNED" || r.viewKey === "AWAITING_STATEMENT").length})
            </Button>
          )}
          {(() => {
            const pIds = Array.from(new Set(selectedList.map((r) => Number(r.partyId)).filter(Boolean)));
            return pIds.length === 1 ? (
              <DeliveryManifestButton
                partyId={pIds[0]!}
                partyName={selectedList[0]?.partyName ?? "جهة توصيل"}
                onlyConsignmentIds={selectedList.map((r) => Number(r.id))}
              />
            ) : (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const ok = printReportDoc({
                    title: "قائمة الطرود المحددة",
                    orientation: "landscape",
                    headerExtra: [{ label: "عدد الطرود", value: String(selectedList.length) }],
                    columns: [
                      { key: "ref", label: "الإرسالية / الفاتورة" },
                      { key: "party", label: "جهة التوصيل" },
                      { key: "customer", label: "العميل" },
                      { key: "phone", label: "الهاتف" },
                      { key: "cod", label: "مبلغ التحصيل", align: "left", numeric: true },
                      { key: "status", label: "الحالة", align: "center" },
                    ],
                    rows: selectedList.map((r) => ({
                      ref: `${r.consignmentNumber ?? `#${r.id}`}${r.invoiceNumber ? ` / ${r.invoiceNumber}` : ""}`,
                      party: r.partyName ?? "—",
                      customer: r.customerName ?? "—",
                      phone: r.customerPhone ?? "—",
                      cod: fmt(r.codDue ?? r.codAmount ?? 0),
                      status: CONSIGNMENT_VIEW_AR[r.viewKey] ?? r.viewKey,
                    })),
                  });
                  if (!ok) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
                }}
              >
                <Printer aria-hidden className="size-3.5" /> طباعة المحدد A4 ({selectedList.length})
              </Button>
            );
          })()}
          <Button
            size="sm"
            variant="outline"
            disabled={
              !canMarkFailed ||
              staffMarkFailed.isPending ||
              bulkFailurePending ||
              selectedList.length === 0
            }
            onClick={() => setFailTarget({ ids: selectedList.map((row) => Number(row.id)) })}
          >
            <XCircle aria-hidden className="size-3.5" /> علّم المعروض متعذّراً (
            {selectedList.length})
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSelectedIds(new Set())}>مسح التحديد</Button>
        </div>
      )}

      {/*
        * موجة الجداول (٢/٩/٢٦): `pageSize={Infinity}` **شرطٌ لا زينة** — Codex P1 #1 أعلاه:
        * إخفاءُ صفوفٍ خلف ترقيمٍ يجعل «تحديد الكل» ينسى طروداً فيخرج إجراءُ الدُفعة ناقصاً.
        * والبحث والفلاتر في الشريط العلويّ ⇒ `searchable={false}` مع `externalFiltersActive`.
        */}
      <DataTable<TransitRow, number>
        columns={transitColumns}
        data={list}
        getRowId={(r) => Number(r.id)}
        selection={
          canFulfil
            ? {
                selected: selectedIds,
                toggle: toggleOne,
                isSelected: (id) => selectedIds.has(id),
                count: selectedIds.size,
                setMany: setManySelected,
              }
            : undefined
        }
        pageSize={Infinity}
        searchable={false}
        externalFiltersActive={stateFilter !== "ALL" || query.trim() !== ""}
        loading={rows.isLoading}
        emptyState={
          <EmptyState
            icon={Truck}
            title="لا طرود بالطريق"
            description="كل ما أُسنِد للمناديب إمّا سُلّم وسُوّي أو أُرجع."
          />
        }
        emptyFilteredState={
          <EmptyState
            icon={Truck}
            title={stateFilter === "ALL" ? "لا نتائج مطابقة" : `لا طرود في «${CONSIGNMENT_VIEW_AR[stateFilter]}»`}
            description={stateFilter === "ALL" ? "لا طرود مطابقة لبحثك." : "طابور فارغ لهذا الفلتر — قد يكون هذا الوضع الطبيعيّ."}
          />
        }
      />

      {/* ─── درج الخط الزمنيّ (يفتح بنقر رقم الإرسالية أو أيقونة التاريخ) ─── */}
      <ConsignmentTimelineDrawer consignmentId={drawerId} onClose={() => setDrawerId(null)} />

      {/* ─── حوار التعذّر (مفرد أو جماعي) ─── */}
      {failTarget && (
        <FailReasonDialog
          count={failTarget.ids.length}
          pending={staffMarkFailed.isPending || bulkFailurePending}
          onCancel={() => setFailTarget(null)}
          onConfirm={async (reason) => {
            if (bulkFailurePending) return;
            setBulkFailurePending(true);
            try {
            const results = await Promise.allSettled(
              failTarget.ids.map((id) => staffMarkFailed.mutateAsync({
                consignmentId: id,
                reason,
                clientRequestId: crypto.randomUUID(),
              })),
            );
            const ok = results.filter((r) => r.status === "fulfilled").length;
            const err = results.length - ok;
            if (err === 0) notify.ok(`وُسم ${ok} طرداً متعذّراً`);
            else notify.err(`نجح ${ok} وفشل ${err}`);
            const successfulIds = new Set(failTarget.ids.filter((_, index) => results[index].status === "fulfilled"));
            setSelectedIds((previous) => new Set(Array.from(previous).filter((id) => !successfulIds.has(id))));
            const failedIds = failTarget.ids.filter((id) => !successfulIds.has(id));
            setFailTarget(failedIds.length ? { ...failTarget, ids: failedIds } : null);
            invalidateAll();
            } finally { setBulkFailurePending(false); }
          }}
        />
      )}

      {/* ─── حوار إعلان الرجوع (بديل window.prompt) ─── */}
      {declareTarget && (
        <DeclareReturnDialog
          row={declareTarget}
          pending={declareReturn.isPending}
          onCancel={() => setDeclareTarget(null)}
          onConfirm={(reason, statementNumber) => {
            declarePrintRef.current = { win: preopenDocumentWindow(), row: declareTarget, reason };
            declareReturn.mutate({
              consignmentId: declareTarget.id,
              ...((declareTarget.shipmentInvoiceCount != null && Number(declareTarget.shipmentInvoiceCount) > 1) ||
              declareTarget.shipmentLeaderConsignmentId != null
                ? { wholeShipment: true }
                : {}),
              reason,
              ...(statementNumber ? { statementNumber } : {}),
              clientRequestId: crypto.randomUUID(),
            });
          }}
        />
      )}

      {/* ─── حوار إرجاع الطرد (يحمل منتقي درج الردّ / الخزينة ومصير طلب المتجر) ─── */}
      <ReturnConsignmentDialog
        target={returnTarget}
        pending={returnCn.isPending}
        onClose={() => setReturnTarget(null)}
        onConfirm={({
          consignmentId,
          refundShiftId,
          cashBucket,
          returnReason,
          workOrderDisposition,
          onlineOrderDisposition,
          courierReturnTripFee,
        }) => {
          const row = rowsWithView.find((x) => Number(x.id) === Number(consignmentId));
          returnPrintRef.current = { win: preopenDocumentWindow(), row, consignmentId };
          returnCn.mutate({
            consignmentId,
            clientRequestId: crypto.randomUUID(),
            refundShiftId,
            ...(cashBucket ? { cashBucket } : {}),
            ...(returnReason ? { returnReason } : {}),
            ...(workOrderDisposition ? { workOrderDisposition } : {}),
            ...(onlineOrderDisposition ? { onlineOrderDisposition } : {}),
            ...(courierReturnTripFee ? { courierReturnTripFee } : {}),
          });
        }}
      />
      <ReconcileDeliveryArDialog
        open={reconcileArOpen}
        onOpenChange={setReconcileArOpen}
      />

      {/* ─── حوار «تم التسليم» (كاشير) ─── */}
      {staffConfirmTarget && (
        <StaffConfirmDialog
          row={staffConfirmTarget}
          pending={staffConfirm.isPending}
          onCancel={() => setStaffConfirmTarget(null)}
          onConfirm={(collectedAmount, evidence, shortfallReason, handshakeOtp) => {
            confirmPrintRef.current = { win: preopenDocumentWindow(), row: staffConfirmTarget, collectedAmount, reference: evidence };
            staffConfirm.mutate({
              consignmentId: staffConfirmTarget.id,
              collectedAmount,
              evidence,
              clientRequestId: crypto.randomUUID(),
              ...(shortfallReason ? { shortfallReason } : {}),
              ...(handshakeOtp ? { handshakeOtp } : {}),
            });
          }}
        />
      )}

      {/* ─── حوار الإثبات اليدوي (مدير فقط) ─── */}
      {manualProofTarget && (
        <ManualProofDialog
          row={manualProofTarget}
          pending={manualProof.isPending}
          onCancel={() => setManualProofTarget(null)}
          onConfirm={(collectedAmount, evidence, shortfallReason) => {
            confirmPrintRef.current = { win: preopenDocumentWindow(), row: manualProofTarget, collectedAmount, reference: evidence };
            manualProof.mutate({
              consignmentId: manualProofTarget.id,
              collectedAmount,
              evidence,
              clientRequestId: crypto.randomUUID(),
              ...(shortfallReason ? { shortfallReason } : {}),
            });
          }}
        />
      )}

      {/* ─── حوار قبض النقد وتوريد العهدة (مفرد أو كامل الذمة) ─── */}
      <CollectConsignmentDialog
        consignment={
          collectTarget
            ? {
                id: Number(collectTarget.id),
                consignmentNumber: collectTarget.consignmentNumber,
                partyId: Number(collectTarget.partyId),
                partyName: collectTarget.partyName,
                orderNumber: collectTarget.orderNumber,
                invoiceNumber: collectTarget.invoiceNumber,
                customerName: collectTarget.recipientName ?? collectTarget.customerName,
                recipientPhone: collectTarget.recipientPhone,
                codDue: collectTarget.codDue,
                codAmount: collectTarget.codDue,
                collectedAmount: collectTarget.collectedAmount,
                parcelStatus: collectTarget.parcelStatus,
                shipmentLeaderConsignmentId: collectTarget.shipmentLeaderConsignmentId,
                shipmentInvoiceCount: collectTarget.shipmentInvoiceCount,
                shipmentNumber: collectTarget.shipmentNumber,
                shipmentTrackingRef: collectTarget.shipmentTrackingRef,
              }
            : null
        }
        open={collectTarget != null}
        onOpenChange={(open) => {
          if (!open) setCollectTarget(null);
        }}
        onCompleted={() => {
          setCollectTarget(null);
          invalidateAll();
        }}
      />

      {/* ─── حوار إلغاء إسناد الإرسالية وتحرير العهدة ─── */}
      <CancelDeliveryAssignmentDialog
        consignment={cancelTarget}
        open={cancelTarget != null}
        onOpenChange={(open) => {
          if (!open) setCancelTarget(null);
        }}
        onCompleted={() => {
          setCancelTarget(null);
          invalidateAll();
        }}
      />
    </div>
  );
}
