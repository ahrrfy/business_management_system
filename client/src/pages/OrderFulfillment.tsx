import { OrderDispatchDialog, type DispatchOrder } from "@/components/store-admin/OrderDispatchDialog";
import { OrderRowQuickActions } from "@/components/store-admin/OrderRowQuickActions";
/**
 * OrderFulfillment — الجهة الإدارية لطلبات المتجر الإلكترونية (لوحة تنفيذ بنمط Kanban خفيف).
 *
 * الموظف: يرى الطلبات الواردة (وارد) ← يثبّتها ← يطبع ملصق الطلب على طابعة الملصقات (بضغطة،
 * صفر إدخال يدوي = منع الخطأ) ← **يُرسلها لمندوب** (نقطة العرض = نقطة الفرض: هنا تُنشأ فاتورة COD
 * حقيقية + يُخصم المخزون + قيد دفتر عبر orders.dispatch) ← تُسلَّم. عزل الفرع خادمياً.
 * الإرسال مديريّ فقط (يُقرّ ائتمان COD المؤقّت للزبون النقدي) — يُخفى زرّه عن غير المدير.
 */
import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { useSearch } from "wouter";
import { AlertTriangle, CheckCircle2, Eye, Info, MapPin, PackageCheck, RefreshCw, Store, Trophy, Truck, UserCheck, Volume2, VolumeX } from "lucide-react";
import { ReceptionCommandAlert } from "@/components/reception/ReceptionCommandAlert";
import { ReceptionDuplicateAlertView } from "@/components/reception/ReceptionDuplicateAlert";
import { canCheckReceptionDuplicates, type ReceptionDuplicateResult } from "@shared/receptionDuplicateOrders";
import { resolveOnlineDuplicateReference } from "@/lib/receptionDuplicatePreflight";
import { StrictCancelOrderDialog } from "@/components/store-admin/StrictCancelOrderDialog";
const EditOnlineOrderDialog = lazy(() =>
  import("@/components/store-admin/EditOnlineOrderDialog").then((m) => ({ default: m.EditOnlineOrderDialog }))
);
import { OrderSlaBadge } from "@/components/store-admin/OrderSlaBadge";
import { OrderContactCell, type ContactStatus } from "@/components/store-admin/OrderContactCell";
import { OrderQuickViewDrawer } from "@/components/store-admin/OrderQuickViewDrawer";
import { OrderLifecycleStatus } from "@/components/store-admin/OrderLifecycleStatus";
import { OrderLeaderboardModal } from "@/components/store-admin/OrderLeaderboardModal";
import {
  OrderCustomizationAssets,
  formatOrderGovernorate,
  resolveOrderShippingAddressAndNotes,
} from "@/components/store-admin/OrderCustomizationAssets";
import {
  AUDIO_FEEDBACK_CHANGE_EVENT,
  isAudioFeedbackEnabled,
  playAudioFeedback,
  setAudioFeedbackEnabled,
} from "@/lib/audioFeedback";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { D, fmtInt } from "@/lib/money";
import { resolveShippingLabelPaymentState } from "@/lib/printing/shippingLabel";
import { notify } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { hasModuleAccess, isStoreOrderAlertRecipientUser, moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { canUserAutoPrintStoreOrders } from "@/components/store-admin/GlobalStoreOrderAutoPrint";
import { StoreOrderAutoPrintBar } from "@/components/store-admin/StoreOrderAutoPrintBar";
import { lifecycleActionAllowed } from "@/lib/lifecycleActionPermission";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  ONLINE_ORDER_STATUSES,
  orderStatusLabel,
  orderStatusLabelForCustomer,
  type OnlineOrderStatus,
} from "@shared/onlineOrderStatus";
import { PageHeader } from "@/components/PageHeader";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { ListToolbar } from "@/components/list/ListToolbar";
import { Input } from "@/components/ui/input";
import { ShippingLabelSizeSelect } from "@/components/ShippingLabelSizeSelect";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { preopenShippingLabelWindow, printShippingLabel } from "@/lib/printing/shippingLabel";
import { preopenDocumentWindow, printDoc } from "@/lib/printing/print";
import { useWorkflowDocumentPrinter } from "@/hooks/useWorkflowDocumentPrinter";
import { printOrderCancellationReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { reservePrintWindow, releaseReservedPrintWindow } from "@/lib/printing/brand";
import { buildOnlineOrderThermalDoc, printOnlineOrderPreparationA4, printOnlineOrderThermal, printOnlineOrderInvoiceA4 } from "@/lib/printing/onlineOrder";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { storefrontUrl } from "@/lib/siteHosts";
import { useRealtimeEvent } from "@/lib/realtime";
import { REALTIME_EVENT_TYPES, type StorefrontOrderPlacedPayload } from "@shared/realtimeEvents";

// حالات الطلب + خرائط العرض/الانتقال ⇐ shared/onlineOrderStatus.ts (مصدر الحقيقة الوحيد).
// كانت مُعرَّفةً محلياً هنا (وفي Storefront/StoreDashboard/StoreAnalytics) بألوانٍ متفاوتة —
// التوحيد قرارٌ حاسمٌ من تدقيق ٢٨/٨/٢٦ لمنع انجراف قواميس المتجر.

const FILTERS: { value: OnlineOrderStatus | null; label: string }[] = [
  { value: null, label: "الكل" },
  { value: "PENDING", label: "وارد" },
  { value: "CONFIRMED", label: "مثبَّت" },
  { value: "PROCESSING", label: "قيد التجهيز" },
  { value: "SHIPPED", label: "مع المندوب" },
  { value: "DELIVERED", label: "سُلّم" },
  { value: "CANCELLED", label: "ملغى" },
];

function money(v: string | number | null | undefined): string {
  return v == null || v === "" ? "0" : fmtInt(v);
}

/** حالة الطلب كما يفهمها القاموس المشترك — أيّ قيمة غريبة تُقرأ «وارد» (السلوك القائم). */
function normalizeOrderStatus(status: string): OnlineOrderStatus {
  return (ONLINE_ORDER_STATUSES as readonly string[]).includes(status) ? (status as OnlineOrderStatus) : "PENDING";
}


type Row = RouterOutputs["storeAdmin"]["orders"]["list"][number];
type OrderDetailPayload = NonNullable<RouterOutputs["storeAdmin"]["orders"]["detail"]>;

export function toShippingLabelPayload(d: OrderDetailPayload) {
  const resolved = resolveOrderShippingAddressAndNotes(d);
  const dueAtDoorDec = D(d.amountDueAtDoor ?? d.total ?? 0);
  return {
    orderNumber: d.orderNumber,
    customerName: d.customerName,
    customerPhone: d.customerPhone,
    governorate: d.governorate,
    addressText: resolved.shippingAddress || null,
    notes: resolved.notes || null,
    latitude: d.latitude,
    longitude: d.longitude,
    total: dueAtDoorDec.toFixed(2),
    paymentState: resolveShippingLabelPaymentState(dueAtDoorDec.toNumber()),
    deliveryPartyName: d.deliveryPartyName,
    freeShippingPromo: d.deliveryFree === true,
    waivedShippingAmount: d.deliveryWaivedAmount ?? null,
    createdAt: d.createdAt,
    items: d.items.map((it) => ({
      productName: [it.productName, it.variantLabel].filter(Boolean).join(" — "),
      unitName: it.unitName,
      quantity: it.quantity,
    })),
    qrUrl: `${storefrontUrl()}?order=${encodeURIComponent(d.orderNumber)}&token=${encodeURIComponent(d.labelToken)}`,
  };
}

// حجم صفحة الطلبات — نفس الافتراضي التاريخي (كان سقفاً صامتاً)، الآن صفحة أولى من ترقيم حقيقي.
const PAGE_SIZE = 200;

export default function OrderFulfillment() {
  const search = useSearch();
  const searchParams = useMemo(() => new URLSearchParams(search), [search]);
  const linkedOrderId = Number(searchParams.get("orderId"));
  const urlSearchQuery = (searchParams.get("search") ?? "").trim();
  const [filter, setFilter] = useState<OnlineOrderStatus | null>(null);
  const [query, setQuery] = useState(() => urlSearchQuery);
  const debouncedQuery = useDebouncedValue(query.trim(), 250);
  // مدى تاريخ الطلب (إنشاء الطلب) — محفوظ في querystring (يعيش مع الرجوع من التفاصيل، يُشارَك رابطاً).
  const [f, setF, resetF] = useUrlFilters({ from: "", to: "" });
  const [printingId, setPrintingId] = useState<number | null>(null);
  const [dispatchTarget, setDispatchTarget] = useState<DispatchOrder | null>(null);
  const [cancelTarget, setCancelTarget] = useState<{
    id: number;
    orderNumber: string;
    customerName?: string | null;
    customerPhone?: string | null;
  } | null>(null);
  const [editOrderId, setEditOrderId] = useState<number | null>(null);
  const [quickViewOrderId, setQuickViewOrderId] = useState<number | null>(
    Number.isSafeInteger(linkedOrderId) && linkedOrderId > 0 ? linkedOrderId : null,
  );
  const [duplicateReview, setDuplicateReview] = useState<{
    orderId: number;
    result: ReceptionDuplicateResult | null;
    detail: OrderDetailPayload | null;
  } | null>(null);
  const duplicateReviewRef = useRef<HTMLElement | null>(null);
  const [checkingDuplicateId, setCheckingDuplicateId] = useState<number | null>(null);
  const duplicateActionRef = useRef<(() => void) | null>(null);
  const duplicateCheckEpoch = useRef(0);
  const [leaderboardOpen, setLeaderboardOpen] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(() => isAudioFeedbackEnabled());
  const [myOrdersOnly, setMyOrdersOnly] = useState(false);
  const prevUnclaimedCountRef = useRef(0);
  const utils = trpc.useUtils();
  useEffect(() => {
    if (Number.isSafeInteger(linkedOrderId) && linkedOrderId > 0) setQuickViewOrderId(linkedOrderId);
  }, [linkedOrderId]);
  useEffect(() => {
    if (urlSearchQuery) {
      setQuery(urlSearchQuery);
      setFilter(null);
    }
  }, [urlSearchQuery]);
  useEffect(() => {
    if (!duplicateReview) return;
    duplicateReviewRef.current?.scrollIntoView({ block: "nearest" });
    duplicateReviewRef.current?.focus({ preventScroll: true });
  }, [duplicateReview]);

  useRealtimeEvent<StorefrontOrderPlacedPayload>(
    REALTIME_EVENT_TYPES.STOREFRONT_ORDER_PLACED,
    (event) => {
      void utils.storeAdmin.orders.invalidate();
      playAudioFeedback("notification");
      const p = event.payload as StorefrontOrderPlacedPayload;
      notify.info(`طلب متجر جديد: ${p?.orderNumber ?? ""} بمبلغ ${money(p?.totalAmount)} د.ع`);
    },
  );

  const me = trpc.auth.me.useQuery();
  const workflowPrinter = useWorkflowDocumentPrinter(dispatchTarget?.branchId ?? me.data?.branchId);
  const dispatchWinsRef = useRef<{ pack: Window | null; label: Window | null; branchId: number | null } | null>(null);
  const cancelSnapRef = useRef<{ win: Window | null; orderNumber: string; customerName?: string | null; customerPhone?: string | null } | null>(null);
  const canDispatch = lifecycleActionAllowed(
    me.data,
    "storeAdmin.orders.dispatch",
    !!me.data?.role && moduleAccessAllowed(me.data.role as RoleKey, (me.data.permissionsOverride ?? null) as PermissionMap | null, "store", "FULL", ["cashier", "manager"]),
  );
  const canFulfill = lifecycleActionAllowed(
    me.data,
    "storeAdmin.orders.setStatus",
    !!me.data?.role && hasModuleAccess(me.data.role as RoleKey, (me.data.permissionsOverride ?? null) as PermissionMap | null, "store", "FULL"),
  );
  const canAutoPrintAlerts = canUserAutoPrintStoreOrders(me.data);
  const canReadDeliveryTimeline = lifecycleActionAllowed(me.data, "delivery.consignmentTimeline", !!me.data?.role
    && hasModuleAccess(me.data.role as RoleKey, (me.data.permissionsOverride ?? null) as PermissionMap | null, "store", "READ"));
  const canCheckDuplicates = !!me.data?.role && canCheckReceptionDuplicates(
    me.data.role,
    (me.data.permissionsOverride ?? null) as PermissionMap | null,
  );

  async function reviewBeforePreparation(orderId: number, proceed: () => void) {
    if (!canCheckDuplicates) { proceed(); return true; }
    const epoch = ++duplicateCheckEpoch.current;
    setCheckingDuplicateId(orderId);
    setDuplicateReview(null);
    duplicateActionRef.current = null;
    let loadedDetail: OrderDetailPayload | null = null;
    try {
      const reference = await resolveOnlineDuplicateReference(orderId, async () => {
        loadedDetail = await utils.storeAdmin.orders.detail.fetch({ id: orderId });
        return loadedDetail;
      });
      const result = await utils.reception.duplicateOrders.fetch(reference, { staleTime: 0 });
      if (epoch !== duplicateCheckEpoch.current) return false;
      if (result.matches.length || result.truncated) {
        duplicateActionRef.current = proceed;
        setDuplicateReview({ orderId, result, detail: loadedDetail });
        return false;
      }
      proceed();
      return true;
    } catch {
      if (epoch !== duplicateCheckEpoch.current) return false;
      duplicateActionRef.current = proceed;
      setDuplicateReview({ orderId, result: null, detail: loadedDetail });
      return false;
    } finally {
      if (epoch === duplicateCheckEpoch.current) setCheckingDuplicateId(null);
    }
  }

  function continueAfterDuplicateReview() {
    const proceed = duplicateActionRef.current;
    duplicateActionRef.current = null;
    setDuplicateReview(null);
    proceed?.();
  }

  const countsQ = trpc.storeAdmin.orders.counts.useQuery(undefined, {
    refetchInterval: 30_000,
  });
  // ترقيم حقيقي بالمؤشّر (كان يُحمَّل ٢٠٠ صفّاً فقط بلا مؤشّر ولا لافتة — اقتطاعٌ صامت). orders.list
  // يبقى مصفوفة مسطّحة (عقدٌ يشاركه StoreDashboard.tsx خارج نطاق هذه الشاشة) ⇒ hasMore heuristic
  // بطول الصفحة (نمط BoardColumn في TasksHub.tsx)، لا حقل hasMore صريح من الخادم.
  const listQ = trpc.storeAdmin.orders.list.useInfiniteQuery(
    { status: filter, q: debouncedQuery || undefined, from: f.from || undefined, to: f.to || undefined, limit: PAGE_SIZE },
    {
      getNextPageParam: (last) => (last.length === PAGE_SIZE ? last[last.length - 1]?.id : undefined),
      refetchInterval: 30_000,
      refetchOnWindowFocus: true,
    },
  );
  const setStatusM = trpc.storeAdmin.orders.setStatus.useMutation({
    onMutate: (input) => {
      if (input.status === "CANCELLED" && cancelTarget) {
        cancelSnapRef.current = { win: preopenDocumentWindow(), orderNumber: cancelTarget.orderNumber, customerName: cancelTarget.customerName, customerPhone: cancelTarget.customerPhone };
      } else {
        cancelSnapRef.current = null;
      }
    },
    onSuccess: (res, input) => {
      const snap = cancelSnapRef.current; cancelSnapRef.current = null;
      notify.ok(`تم تحديث الطلب إلى «${orderStatusLabel(res.to)}»`);
      setCancelTarget(null);
      void utils.storeAdmin.orders.invalidate();
      if (res.to === "CANCELLED" && snap) {
        void printOrderCancellationReceipt({
          documentNumber: snap.orderNumber, orderKind: "ONLINE_ORDER", customerName: snap.customerName, customerPhone: snap.customerPhone,
          refundedAmount: "0", reason: input.cancelReason ?? null, cashierName: me.data?.name ?? null,
        }, { into: snap.win });
      } else if (snap?.win && !snap.win.closed) snap.win.close();
    },
    onError: (e) => {
      const snap = cancelSnapRef.current; cancelSnapRef.current = null;
      if (snap?.win && !snap.win.closed) snap.win.close();
      notify.err(e);
    },
  });
  const dispatchM = trpc.storeAdmin.orders.dispatch.useMutation({
    onMutate: () => {
      dispatchWinsRef.current = { pack: preopenDocumentWindow(), label: preopenShippingLabelWindow(), branchId: dispatchTarget?.branchId ?? me.data?.branchId ?? null };
    },
    onSuccess: (res) => {
      const wins = dispatchWinsRef.current; dispatchWinsRef.current = null;
      notify.ok(`تم إنشاء الفاتورة ${res.invoiceNumber} وإسناد الطلب للمندوب`);
      setDispatchTarget(null);
      void utils.storeAdmin.orders.invalidate();
      if (res.consignmentId && wins?.branchId) {
        void workflowPrinter.printShipmentAndLabel(res.consignmentId, wins.pack, wins.label, wins.branchId);
      } else {
        void printDualDocuments(res.orderId, wins ? { pack: wins.pack, label: wins.label } : undefined);
      }
    },
    onError: (e) => {
      const wins = dispatchWinsRef.current; dispatchWinsRef.current = null;
      if (wins?.pack && !wins.pack.closed) wins.pack.close();
      if (wins?.label && !wins.label.closed) wins.label.close();
      notify.err(e);
    },
  });
  const completeCounterPickupM = trpc.storeAdmin.orders.completeCounterPickup.useMutation({
    onSuccess: (res) => {
      notify.ok(`تم تسليم الطلب مباشرة من المكتبة وإصدار الفاتورة ${res.invoiceNumber}`);
      void utils.storeAdmin.orders.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const claimM = trpc.storeAdmin.orders.claim.useMutation({
    onSuccess: () => {
      notify.ok("تم استلام الطلب وتثبيت اسمك مسؤولاً عن تجهيزه");
      void utils.storeAdmin.orders.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const updateContactM = trpc.storeAdmin.orders.updateContact.useMutation({
    onSuccess: () => {
      notify.ok("تم تحديث حالة التواصل مع العميل");
      void utils.storeAdmin.orders.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const markPreparedM = trpc.storeAdmin.orders.markPrepared.useMutation({
    onSuccess: () => {
      notify.ok("تم إتمام تجهيز الطلب واحتساب نقاط وسرعة الإنجاز");
      void utils.storeAdmin.orders.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const reactivateAndConfirmM = trpc.storeAdmin.orders.reactivateAndConfirm.useMutation({
    onSuccess: (res) => {
      notify.ok(`تم فحص التوفر وتأكيد الطلب #${res.orderNumber} بنجاح`);
      void utils.storeAdmin.orders.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  const counts = countsQ.data ?? {};
  const orders = useMemo(() => (listQ.data?.pages ?? []).flatMap((p) => p), [listQ.data]);

  // الطلبات الواردة غير المستلمة — تُطلق تنبيهاً صوتياً وتشغيلياً عاجلاً
  const unclaimedPendingOrders = useMemo(() => {
    return orders.filter((o) => normalizeOrderStatus(o.status) === "PENDING" && !o.claimedByUserId);
  }, [orders]);

  useEffect(() => {
    const onAudioPrefChange = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      setSoundEnabled(detail ?? isAudioFeedbackEnabled());
    };
    window.addEventListener(AUDIO_FEEDBACK_CHANGE_EVENT, onAudioPrefChange);
    return () => window.removeEventListener(AUDIO_FEEDBACK_CHANGE_EVENT, onAudioPrefChange);
  }, []);

  useEffect(() => {
    if (!soundEnabled || unclaimedPendingOrders.length === 0) {
      prevUnclaimedCountRef.current = unclaimedPendingOrders.length;
      return;
    }

    // رنين فوري فقط عند وصول طلب جديد (زيادة في عدد الطلبات غير المستلمة)
    if (unclaimedPendingOrders.length > prevUnclaimedCountRef.current) {
      playAudioFeedback("order_alert");
    }
    prevUnclaimedCountRef.current = unclaimedPendingOrders.length;

    // تذكير صوتي دوري هادئ كل 45 ثانية إذا استمر وجود طلبات لم يستلمها أحد
    const interval = setInterval(() => {
      playAudioFeedback("order_alert");
    }, 45000);
    return () => clearInterval(interval);
  }, [soundEnabled, unclaimedPendingOrders.length]);

  const currentUserId = me.data?.id;
  const visibleOrders = useMemo(() => {
    if (myOrdersOnly && currentUserId) {
      return orders.filter(
        (o) => o.claimedByUserId === currentUserId || o.preparedByUserId === currentUserId,
      );
    }
    return orders;
  }, [orders, myOrdersOnly, currentUserId]);

  const activeFilterCount = (filter ? 1 : 0) + (f.from || f.to ? 1 : 0) + (myOrdersOnly ? 1 : 0);

  // أعمدة الطلبات — داخل المكوّن لأنّ عمود الإجراءات يستدعي الطباعة والطفرات وحالة الصلاحية.
  const orderColumns = useMemo<ColumnDef<Row, unknown>[]>(() => [
    {
      id: "orderNumber",
      header: "رقم الطلب والتوقيت",
      accessorFn: (o) => o.orderNumber,
      meta: { kind: "code", width: "id" },
      cell: ({ row }) => {
        const o = row.original;
        const st = normalizeOrderStatus(o.status);
        return (
          <div className="flex flex-col items-start gap-1">
            <span className="font-bold tracking-wider">{o.orderNumber}</span>
            <OrderSlaBadge
              createdAt={o.createdAt}
              status={st}
              reservationExpiresAt={o.reservationExpiresAt}
              fulfillmentDurationMinutes={o.fulfillmentDurationMinutes}
            />
          </div>
        );
      },
    },
    {
      id: "customer",
      header: "العميل والتواصل",
      accessorFn: (o) => o.customerName ?? "—",
      cell: ({ row }) => {
        const o = row.original;
        return (
          <OrderContactCell
            order={o}
            onUpdateContact={async (status: ContactStatus, notes?: string) => {
              await updateContactM.mutateAsync({ id: o.id, contactStatus: status, contactNotes: notes });
            }}
            isUpdating={updateContactM.isPending}
          />
        );
      },
    },
    {
      id: "governorate",
      header: "المحافظة والعنوان",
      accessorFn: (o) => formatOrderGovernorate(o.governorate) ?? "—",
      cell: ({ row }) => {
        const o = row.original;
        return (
          <div className="flex flex-col gap-0.5">
            <span>{formatOrderGovernorate(o.governorate) ?? "—"}</span>
            {o.latitude && o.longitude && (
              <a
                href={`https://maps.google.com/?q=${encodeURIComponent(`${o.latitude},${o.longitude}`)}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-2xs font-bold text-primary hover:underline"
                title="فتح موقع العميل على خرائط Google"
              >
                <MapPin className="size-3" />
                الموقع على الخريطة
              </a>
            )}
          </div>
        );
      },
    },
    {
      id: "itemCount",
      header: "الأصناف",
      accessorFn: (o) => o.itemCount,
      meta: { kind: "number", align: "center" },
      cell: ({ row }) => {
        const o = row.original;
        return (
          <button
            type="button"
            onClick={() => setQuickViewOrderId(o.id)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-xs font-semibold hover:bg-accent transition"
            title="معاينة تفاصيل وأصناف الطلب"
          >
            <Eye className="size-3.5 text-muted-foreground" />
            <span>{o.itemCount} صنف</span>
          </button>
        );
      },
    },
    {
      id: "total",
      header: "الإجمالي (عند التسليم)",
      accessorFn: (o) => `${money(o.total)} د.ع`,
      meta: { kind: "money" },
      sortDescFirst: true,
      sortingFn: (a, b) => D(a.original.total ?? 0).cmp(D(b.original.total ?? 0)),
      cell: ({ row }) => {
        const o = row.original;
        return (
          <div className="flex flex-col items-start gap-1">
            <span className="font-bold">{money(o.total)} د.ع</span>
            {o.deliveryFree && (
              <span
                className="inline-flex items-center gap-1 rounded-md border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] px-1.5 py-0.5 text-2xs font-bold text-[var(--sem-pos)]"
                title={`توصيل مجاني — المتجر يتحمل ${money(o.deliveryWaivedAmount)} د.ع`}
              >
                <Truck aria-hidden className="size-3" />
                توصيل مجاني
              </span>
            )}
          </div>
        );
      },
    },
    {
      id: "fulfillment",
      header: "مسؤولية التجهيز",
      accessorFn: (o) => o.preparedByName ?? o.claimedByName ?? "غير مستلم",
      cell: ({ row }) => {
        const o = row.original;
        const st = normalizeOrderStatus(o.status);
        const isCancelled = st === "CANCELLED";
        const isDelivered = st === "DELIVERED";
        const isShipped = st === "SHIPPED";

        if (o.preparedByUserId) {
          return (
            <div className="flex flex-col items-start gap-1">
              <span className="inline-flex items-center gap-1 text-xs font-bold text-[var(--sem-pos)]">
                <CheckCircle2 className="size-3.5" />
                جهّزه: {o.preparedByName ?? "موظف"}
              </span>
              {o.fulfillmentDurationMinutes != null && (
                <span className="text-2xs text-muted-foreground">
                  استغرق {o.fulfillmentDurationMinutes} دقيقة
                </span>
              )}
            </div>
          );
        }

        if (o.claimedByUserId) {
          return (
            <div className="flex flex-col items-start gap-1.5">
              <span className="inline-flex items-center gap-1 text-xs font-medium text-primary">
                <UserCheck className="size-3.5" />
                استلمه: {o.claimedByName ?? "موظف"}
              </span>
              {canFulfill && (o.status === "CONFIRMED" || o.status === "PROCESSING") && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-2xs font-bold text-[var(--sem-pos)] border-[var(--sem-pos)]/40 hover:bg-[var(--sem-pos-bg)] gap-1"
                  onClick={() => void reviewBeforePreparation(o.id, () => markPreparedM.mutate({ id: o.id }))}
                  disabled={markPreparedM.isPending || checkingDuplicateId === o.id}
                >
                  <PackageCheck className="size-3.5" />
                  إتمام التجهيز
                </Button>
              )}
            </div>
          );
        }

        if (isCancelled || isDelivered || isShipped || !canFulfill) {
          return <span className="text-xs text-muted-foreground">—</span>;
        }

        return (
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2.5 text-xs font-bold gap-1 text-[var(--sem-warn)] border-[var(--sem-warn)]/40 hover:bg-[var(--sem-warn-bg)]"
            onClick={() => claimM.mutate({ id: o.id })}
            disabled={claimM.isPending}
          >
            <UserCheck className="size-3.5" />
            استلام الطلب
          </Button>
        );
      },
    },
    {
      id: "status",
      header: "الحالة",
      accessorFn: (o) => o.lifecycle?.label ?? orderStatusLabel(normalizeOrderStatus(o.status)),
      meta: { kind: "status", wrap: true },
      cell: ({ row }) => {
        const o = row.original;
        const st = normalizeOrderStatus(o.status);
        const isAutoExpired =
          st === "CANCELLED" &&
          Boolean(o.cancelReason && o.cancelReason.includes("مهلة حجز"));
        return (
          <div className="flex flex-col items-center gap-1">
            {isAutoExpired ? (
              <span className="inline-block rounded-full px-2.5 py-0.5 text-xs font-bold border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]">
                حجز منتهي تلقائياً
              </span>
            ) : (
              <OrderLifecycleStatus status={st} lifecycle={o.lifecycle} showLatestMovement />
            )}
            {isAutoExpired && canFulfill ? (
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-2xs font-bold gap-1 text-[var(--sem-pos)] border-[var(--sem-pos)]/40 hover:bg-[var(--sem-pos-bg)]"
                onClick={() => reactivateAndConfirmM.mutate({ id: o.id })}
                disabled={reactivateAndConfirmM.isPending}
                title="فحص توفر المخزون تلقائياً وإعادة تأكيد وحجز الطلب"
              >
                <RefreshCw className={`size-3 ${reactivateAndConfirmM.isPending ? "animate-spin" : ""}`} />
                فحص التوفر وإحياء الطلب
              </Button>
            ) : (
              st === "CANCELLED" && o.cancelReason && (
                <span className="max-w-[12rem] truncate text-2xs text-muted-foreground" title={o.cancelReason}>{o.cancelReason}</span>
              )
            )}
          </div>
        );
      },
    },
    {
      id: "actions",
      header: "الإجراءات",
      enableSorting: false,
      meta: { kind: "actions", stickyActions: true },
      cell: ({ row }) => {
        const o = row.original;
        const st = normalizeOrderStatus(o.status);
        const canPrintPreparation = st === "CONFIRMED" || st === "PROCESSING";
        const isBusy = setStatusM.isPending || printingId === o.id || checkingDuplicateId === o.id;
        return (
          <OrderRowQuickActions
            order={o}
            status={st}
            canDispatch={canDispatch}
            canFulfill={canFulfill}
            isBusy={isBusy}
            printingId={printingId}
            dispatchPending={dispatchM.isPending}
            preparation={{
              disabled: isBusy || !canPrintPreparation,
              disabledReason: !canPrintPreparation ? "ثبّت الطلب أولاً قبل طباعة ورقة التجهيز" : "هناك عملية جارية على الطلب",
            }}
            onPrintDual={(id) => void printDualDocuments(id)}
            onPrintLabel={printLabel}
            onPrintThermal={printThermal}
            onPrintPreparationA4={printPreparationA4}
            onPrintInvoiceA4={printInvoiceA4Action}
            onDispatch={() =>
              setDispatchTarget({
                id: o.id,
                branchId: o.branchId,
                orderNumber: o.orderNumber,
                governorate: o.governorate,
                total: o.total,
                amountDueAtDoor: o.amountDueAtDoor,
                customerName: o.customerName,
                deliveryFree: o.deliveryFree,
                deliveryWaivedAmount: o.deliveryWaivedAmount,
              })
            }
            onCounterPickup={() => {
              void (async () => {
                const rawGoodsDue = D(o.total).minus(
                  o.deliveryFree ? 0 : D(o.deliveryFee ?? 0),
                );
                const goodsDueD = rawGoodsDue.gt(0) ? rawGoodsDue : D(0);
                const ok = await confirm({
                  title: `تسليم مباشر من المكتبة للطلب ${o.orderNumber}؟`,
                  description: `سيتم إصدار الفاتورة وتحصيل قيمة البضاعة فقط (${money(goodsDueD.toFixed(2))} د.ع بدون أجور توصيل) نقداً وإنهاء الطلب كمُسلَّم مباشرة.`,
                  confirmText: "تأكيد التسليم النقدي",
                });
                if (ok) completeCounterPickupM.mutate({ id: o.id, paymentMethod: "CASH" });
              })();
            }}
            onEdit={setEditOrderId}
            onAdvance={advance}
            onCancel={setCancelTarget}
          />
        );
      },
    },
  ], [canDispatch, canFulfill, printingId, setStatusM.isPending, dispatchM.isPending, claimM.isPending, updateContactM.isPending, markPreparedM.isPending, checkingDuplicateId, canCheckDuplicates]);

  // تصدير/طباعة «الكل»: نمشي بمؤشّر id حتى تنضب الصفحات المطابقة للفلاتر
  async function fetchAllOrders(): Promise<Row[]> {
    const out: Row[] = [];
    let cursor: number | undefined;
    for (let i = 0; i < 100; i++) { // صمّام أمان: حتى ٣٠ ألف طلب
      const page = await utils.storeAdmin.orders.list.fetch({ status: filter, q: debouncedQuery || undefined, from: f.from || undefined, to: f.to || undefined, cursor, limit: 300 });
      const matched = (myOrdersOnly && currentUserId)
        ? page.filter((o) => o.claimedByUserId === currentUserId || o.preparedByUserId === currentUserId)
        : page;
      out.push(...matched);
      if (page.length < 300) break;
      const lastId = page[page.length - 1]?.id;
      if (lastId == null) break;
      cursor = lastId;
    }
    return out;
  }

  // نصّ التأكيد يستعمل رقم الطلب الظاهر للمستخدم (orderNumber) لا معرّفه الداخلي (id).
  async function advance(order: { id: number; orderNumber: string }, to: OnlineOrderStatus, label: string) {
    const proceed = async () => {
      const ok = await confirm({ title: `${label}؟`, description: `الطلب رقم ${order.orderNumber}` });
      if (ok) setStatusM.mutate({ id: order.id, status: to });
    };
    if (to === "CONFIRMED" || to === "PROCESSING") {
      await reviewBeforePreparation(order.id, () => void proceed());
    } else {
      await proceed();
    }
  }
  async function printLabel(id: number) {
    setPrintingId(id);
    const labelWin = preopenShippingLabelWindow();
    try {
      const d = await utils.storeAdmin.orders.detail.fetch({ id });
      if (!d) { labelWin?.close(); notify.err("تعذّر جلب تفاصيل الطلب"); return; }
      const res = await printShippingLabel(toShippingLabelPayload(d), { into: labelWin });
      notify.ok(res.ok ? "فُتحت نافذة طباعة ملصق الشحن" : "افسح مانع النوافذ المنبثقة لطباعة الملصق");
    } catch (e) { labelWin?.close(); notify.err(e); }
    finally { setPrintingId(null); }
  }

  async function printThermal(id: number) {
    reservePrintWindow("width=420,height=760");
    setPrintingId(id);
    try {
      const d = await utils.storeAdmin.orders.detail.fetch({ id });
      if (!d) { notify.err("تعذر جلب تفاصيل الطلب"); return; }
      await printOnlineOrderThermal(d);
      notify.ok("أُرسل الطلب إلى طابعة الإيصالات");
    } catch (e) { notify.err(e); }
    finally { releaseReservedPrintWindow(); setPrintingId(null); }
  }

  async function printDualDocuments(id: number, preopened?: { pack: Window | null; label: Window | null }) {
    if (!preopened) reservePrintWindow("width=420,height=760");
    const labelWin = preopened ? preopened.label : preopenShippingLabelWindow();
    setPrintingId(id);
    try {
      const d = await utils.storeAdmin.orders.detail.fetch({ id });
      if (!d) { preopened?.pack?.close(); labelWin?.close(); notify.err("تعذّر جلب تفاصيل الطلب"); return; }
      if (preopened) await printDoc(buildOnlineOrderThermalDoc(d), { into: preopened.pack });
      else await printOnlineOrderThermal(d);
      const res = await printShippingLabel(toShippingLabelPayload(d), { into: labelWin });
      notify.ok(res.ok ? "تم إرسال الإيصال الحراري وفتح ملصق الشحن" : "أُرسل الإيصال الحراري — تحقّق من مانع النوافذ للملصق");
    } catch (e) { preopened?.pack?.close(); labelWin?.close(); notify.err(e); }
    finally { if (!preopened) releaseReservedPrintWindow(); setPrintingId(null); }
  }

  async function printPreparationA4(id: number, reviewed = false) {
    if (!reservePrintWindow()) return notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
    setPrintingId(id);
    try {
      const d = await utils.storeAdmin.orders.detail.fetch({ id });
      if (!d) { releaseReservedPrintWindow(); notify.err("تعذر جلب تفاصيل الطلب"); return; }
      if (d.status !== "CONFIRMED" && d.status !== "PROCESSING") {
        releaseReservedPrintWindow();
        notify.warn("تغيّرت حالة الطلب", "راجع الحالة الحالية قبل طباعة ورقة التجهيز.");
        return;
      }
      if (reviewed) { printOnlineOrderPreparationA4(d); return; }
      let deferred = false;
      const proceeded = await reviewBeforePreparation(id, () => {
        if (deferred) void printPreparationA4(id, true);
        else printOnlineOrderPreparationA4(d);
      });
      if (!proceeded) { releaseReservedPrintWindow(); deferred = true; }
    } catch (e) { releaseReservedPrintWindow(); notify.err(e); }
    finally { setPrintingId(null); }
  }

  async function printInvoiceA4Action(id: number) {
    if (!reservePrintWindow()) return notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
    setPrintingId(id);
    try {
      const d = await utils.storeAdmin.orders.detail.fetch({ id });
      if (!d) { releaseReservedPrintWindow(); notify.err("تعذر جلب تفاصيل الطلب"); return; }
      await printOnlineOrderInvoiceA4(d);
      notify.ok("فُتحت نافذة طباعة الفاتورة الموحدة A4");
    } catch (e) { releaseReservedPrintWindow(); notify.err(e); }
    finally { setPrintingId(null); }
  }

  // طباعة قائمة الطلبات على A4 بهوية المستند بدل window.print() (كان يطبع الشاشة ببطاقات
  // الحالة وشريط الأدوات ولافتة «تحميل المزيد» وقوائم الإجراءات). الصفوف هي المعروضة نفسها
  // (الصفحات المحمَّلة بعد البحث) بلا استعلامٍ جديد — ولافتةُ «قد توجد طلبات أقدم» تنتقل
  // إلى الرأس كي لا تُقرأ الورقة على أنّها كلّ الطلبات.
  function printOrdersList() {
    printReportDoc({
      title: "قائمة طلبات الموقع",
      headerExtra: [
        {
          label: "النطاق",
          value: `${visibleOrders.length.toLocaleString("ar-IQ-u-nu-latn")} طلباً معروضاً${listQ.hasNextPage ? " — قد توجد طلبات أقدم غير محمَّلة" : ""}`,
        },
        { label: "الحالة", value: FILTERS.find((o) => o.value === filter)?.label ?? "الكل" },
        { label: "تاريخ الطلب", value: f.from || f.to ? `${f.from || "البداية"} — ${f.to || "اليوم"}` : "كل الفترات" },
        { label: "البحث", value: query.trim() || "بلا بحث" },
      ],
      columns: [
        { key: "orderNumber", label: "رقم الطلب" },
        { key: "customerName", label: "العميل" },
        { key: "customerPhone", label: "الهاتف" },
        { key: "governorate", label: "المحافظة" },
        { key: "itemCount", label: "أصناف", align: "center" },
        { key: "total", label: "الإجمالي (عند التسليم)", align: "left" },
        { key: "status", label: "الحالة", align: "center" },
      ],
      rows: visibleOrders.map((o) => {
        const st = normalizeOrderStatus(o.status);
        return {
          orderNumber: o.orderNumber,
          customerName: o.customerName ?? "—",
          customerPhone: o.customerPhone ?? "—",
          governorate: formatOrderGovernorate(o.governorate) ?? "—",
          itemCount: String(o.itemCount),
          total: `${money(o.total)} د.ع`,
          // سبب الإلغاء يظهر تحت شارة الحالة على الشاشة — يبقى ملازماً لها على الورق.
          status: `${[o.lifecycle?.label ?? orderStatusLabel(st), o.lifecycle?.collectionLabel, o.lifecycle?.remittanceLabel].filter(Boolean).join(" · ")}${st === "CANCELLED" && o.cancelReason ? ` — ${o.cancelReason}` : ""}`,
        };
      }),
      emptyText: "لا طلبات مطابقة.",
    });
  }

  const totalCountAll = useMemo(
    () =>
      (counts.PENDING ?? 0) +
      (counts.CONFIRMED ?? 0) +
      (counts.PROCESSING ?? 0) +
      (counts.SHIPPED ?? 0) +
      (counts.DELIVERED ?? 0) +
      (counts.CANCELLED ?? 0),
    [counts],
  );
  const workflowCustomerHint = `إشعار العميل: «${orderStatusLabelForCustomer("CONFIRMED")}» بعد التثبيت · «${orderStatusLabelForCustomer("SHIPPED")}» عند الإسناد؛ ويؤكّد المندوب التسليم والتحصيل من «توصيلاتي».`;

  return (
    <div className="space-y-2">
      <PageHeader
        title="طلبات الموقع"
        icon={<Store aria-hidden className="size-5" />}
        actions={
          <div className="flex items-center gap-2">
            <span
              role="img"
              className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 text-muted-foreground"
              title={workflowCustomerHint}
              aria-label={workflowCustomerHint}
            >
              <Info aria-hidden className="size-4" />
            </span>
            <Button
              variant={soundEnabled ? "outline" : "ghost"}
              size="sm"
              onClick={() => {
                const next = !soundEnabled;
                setSoundEnabled(next);
                setAudioFeedbackEnabled(next);
                if (next) playAudioFeedback("order_alert");
              }}
              className="gap-1.5 text-xs font-semibold"
              title={soundEnabled ? "كتم التنبيهات الصوتية للطلبات الواردة" : "تفعيل التنبيهات الصوتية للطلبات الواردة"}
            >
              {soundEnabled ? <Volume2 className="size-4 text-primary" /> : <VolumeX className="size-4 text-muted-foreground" />}
              <span className="hidden sm:inline">{soundEnabled ? "صوت التنبيه مفعّل" : "الصوت مكتوم"}</span>
            </Button>

            <Button
              variant="outline"
              size="sm"
              onClick={() => setLeaderboardOpen(true)}
              className="gap-1.5 text-xs font-semibold text-primary border-primary/30 hover:bg-primary/10"
              title="لوحة أبطال التجهيز ومنافسة الموظفين"
            >
              <Trophy className="size-4 text-primary" />
              <span>أبطال التجهيز</span>
            </Button>

            <ShippingLabelSizeSelect />
          </div>
        }
      />

      <StoreOrderAutoPrintBar defaultRecipient={isStoreOrderAlertRecipientUser(me.data)} canAutoPrint={canAutoPrintAlerts} />
      <ReceptionCommandAlert />
      {duplicateReview && (
        <section ref={duplicateReviewRef} tabIndex={-1} className="space-y-2" aria-label="مراجعة تشابه الطلب قبل التجهيز">
          <p className="text-sm font-bold">
            مراجعة {visibleOrders.find((order) => order.id === duplicateReview.orderId)?.orderNumber ?? `طلب #${duplicateReview.orderId}`}
          </p>
          {duplicateReview.detail && (() => {
            const { shippingAddress, notes } = resolveOrderShippingAddressAndNotes(duplicateReview.detail);
            const customItems = duplicateReview.detail.items.filter(
              (it) => it.hasCustomization || it.previewAssetUrl || it.logoAssetUrl,
            );
            if (!shippingAddress && !notes && customItems.length === 0) return null;
            return (
              <Card className="p-3 text-xs space-y-1.5 shadow-none">
                {shippingAddress && (
                  <div className="text-muted-foreground">
                    <span className="font-bold text-foreground">العنوان: </span>
                    {duplicateReview.detail.governorate ? `${formatOrderGovernorate(duplicateReview.detail.governorate)} — ` : ""}
                    {shippingAddress}
                  </div>
                )}
                {notes && (
                  <div className="text-muted-foreground">
                    <span className="font-bold text-foreground">ملاحظات العميل: </span>
                    {notes}
                  </div>
                )}
                {customItems.map((it, idx) => (
                  <div key={it.id ?? idx} className="pt-1 border-t border-border/60">
                    <div className="font-semibold text-foreground">{it.productName}</div>
                    {it.customizationSummary && (
                      <div className="text-2xs text-muted-foreground">{it.customizationSummary}</div>
                    )}
                    <OrderCustomizationAssets
                      previewAssetUrl={it.previewAssetUrl}
                      logoAssetUrl={it.logoAssetUrl}
                      productName={it.productName}
                      compact
                    />
                  </div>
                ))}
              </Card>
            );
          })()}
          {duplicateReview.result ? (
            <ReceptionDuplicateAlertView
              result={duplicateReview.result}
              inputKey={String(duplicateReview.orderId)}
              onContinue={continueAfterDuplicateReview}
              onVerify={() => {
                duplicateActionRef.current = null;
                setQuickViewOrderId(duplicateReview.orderId);
                setDuplicateReview(null);
              }}
            />
          ) : (
            <div role="status" className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--sem-warn)] bg-[var(--sem-warn-bg)] p-3 text-sm">
              <span>تعذّر فحص التشابه. اختر المتابعة أو التأكد من الطلب أولاً.</span>
              <Button type="button" size="sm" onClick={continueAfterDuplicateReview}>إكمال التجهيز</Button>
              <Button type="button" size="sm" variant="outline" onClick={() => {
                duplicateActionRef.current = null;
                setQuickViewOrderId(duplicateReview.orderId);
                setDuplicateReview(null);
              }}>التأكد أولاً</Button>
            </div>
          )}
        </section>
      )}

      {/* شريط الحالة المدمج — يعمل كفلتر مباشر واحد بلا تكرار الرقاقات */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="تصفية حسب حالة الطلب"
          className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {FILTERS.map((opt) => {
            const active = filter === opt.value;
            const cnt = opt.value == null ? totalCountAll : (counts[opt.value] ?? 0);
            return (
              <button
                key={opt.label}
                type="button"
                role="tab"
                aria-selected={active}
                onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
                onClick={() => setFilter(active && opt.value != null ? null : opt.value)}
                className={`inline-flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1 text-xs font-bold transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)] ${
                  active
                    ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>{opt.label}</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-2xs tabular-nums ${
                    active ? "bg-primary/15 font-bold text-primary" : "bg-muted text-foreground/80"
                  }`}
                >
                  {fmtInt(cnt)}
                </span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          aria-pressed={myOrdersOnly}
          onClick={() => setMyOrdersOnly((v) => !v)}
          className={`inline-flex min-h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-bold transition-colors ${
            myOrdersOnly
              ? "border-primary bg-primary/10 text-primary"
              : "border-border/70 bg-background text-muted-foreground hover:text-foreground"
          }`}
          title="تصفية الطلبات التي استلمتها أو جهزتها بنفسك"
        >
          <UserCheck aria-hidden className="size-3.5" />
          طلباتي فقط
        </button>
      </div>

      <ListToolbar
        title="قائمة الطلبات"
        count={visibleOrders.length}
        loading={listQ.isLoading}
        search={{ value: query, onChange: setQuery, placeholder: "رقم الطلب، العميل، الهاتف أو المحافظة…" }}
        activeFilterCount={activeFilterCount}
        onResetFilters={() => { setQuery(""); setFilter(null); resetF(); setMyOrdersOnly(false); }}
        onRefresh={() => { void listQ.refetch(); void countsQ.refetch(); }}
        refreshing={listQ.isFetching || countsQ.isFetching}
        onPrint={printOrdersList}
        printDisabled={visibleOrders.length === 0}
        exportSpec={{
          filename: "طلبات-المتجر",
          sheetName: "الطلبات",
          rows: visibleOrders,
          fetchAll: fetchAllOrders,
          formats: ["xlsx", "csv"],
          columns: [
            { key: "orderNumber", header: "رقم الطلب" },
            { key: "customerName", header: "العميل" },
            { key: "customerPhone", header: "الهاتف" },
            { key: "governorate", header: "المحافظة", map: (r) => formatOrderGovernorate(r.governorate) ?? "" },
            { key: "itemCount", header: "عدد الأصناف" },
            { key: "total", header: "الإجمالي (عند التسليم)", money: true },
            { key: "claimedByName", header: "المستلم" },
            { key: "preparedByName", header: "المجهّز" },
            { key: "status", header: "الحالة", map: (r) => [r.lifecycle?.label ?? orderStatusLabel(r.status), r.lifecycle?.collectionLabel, r.lifecycle?.remittanceLabel].filter(Boolean).join(" · ") },
          ],
        }}
        filters={
          <div className="flex items-center gap-1">
            <Input type="date" value={f.from} onChange={(e) => setF({ from: e.target.value })} className="h-8 w-[8.5rem]" aria-label="من تاريخ الطلب" max={f.to || undefined} />
            <span className="text-xs text-muted-foreground">إلى</span>
            <Input type="date" value={f.to} onChange={(e) => setF({ to: e.target.value })} className="h-8 w-[8.5rem]" aria-label="إلى تاريخ الطلب" min={f.from || undefined} />
          </div>
        }
      />

      {/* لافتة حقيقية بدل الاقتطاع الصامت: الصفحة المحمَّلة الأخيرة بلغت السقف ⇒ قد توجد طلبات
          إضافية أقدم — لا نُخفي ذلك، ونعرض «تحميل المزيد» صراحةً. */}
      {listQ.hasNextPage && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-xs font-medium text-[var(--sem-warn)]">
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle aria-hidden className="size-3.5 shrink-0" />
            معروض {orders.length} طلباً — قد توجد طلبات أقدم غير محمَّلة بعد.
          </span>
          <button
            type="button"
            onClick={() => listQ.fetchNextPage()}
            disabled={listQ.isFetchingNextPage}
            className="shrink-0 rounded-lg border border-[var(--sem-warn)]/60 bg-transparent px-3 py-1.5 text-xs font-bold text-[var(--sem-warn)] transition hover:bg-[var(--sem-warn-bg)] disabled:opacity-50"
          >
            {listQ.isFetchingNextPage ? ACTION_LABELS.loading : "تحميل المزيد"}
          </button>
        </div>
      )}

      {/* الجدول — البحث والفلاتر في `ListToolbar` أعلاه (تغذّي visibleOrders) ⇒ لا بحثَ داخليّ. */}
      <DataTable<Row>
        columns={orderColumns}
        data={visibleOrders}
        searchable={false}
        externalFiltersActive={activeFilterCount > 0 || query.trim() !== ""}
        loading={listQ.isLoading}
        errorState={{ isError: listQ.isError, message: listQ.error?.message, onRetry: () => void listQ.refetch() }}
        emptyText="لا توجد طلبات"
        viewKey="store-order-fulfillment"
      />

      {dispatchTarget && (
        <OrderDispatchDialog
          order={dispatchTarget}
          pending={dispatchM.isPending}
          onCancel={() => !dispatchM.isPending && setDispatchTarget(null)}
          onConfirm={({ partyId, assignedUserId, externalTrackingRef }) => dispatchM.mutate({
            id: dispatchTarget.id,
            partyId,
            assignedUserId,
            externalTrackingRef: externalTrackingRef || undefined,
          })}
        />
      )}

      {cancelTarget && (
        <StrictCancelOrderDialog
          order={cancelTarget}
          pending={setStatusM.isPending}
          onClose={() => !setStatusM.isPending && setCancelTarget(null)}
          onConfirm={(reason, approval) =>
            setStatusM.mutate({
              id: cancelTarget.id,
              status: "CANCELLED",
              cancelReason: reason || undefined,
              managerApproval: approval,
            })
          }
        />
      )}

      <Suspense fallback={null}>
        <EditOnlineOrderDialog
          orderId={editOrderId}
          open={editOrderId != null}
          onOpenChange={(open) => !open && setEditOrderId(null)}
        />
      </Suspense>

      <OrderQuickViewDrawer
        orderId={quickViewOrderId}
        open={quickViewOrderId != null}
        onOpenChange={(open) => !open && setQuickViewOrderId(null)}
        onDispatch={(o) => {
          setQuickViewOrderId(null);
          setDispatchTarget(o);
        }}
        onPrintLabel={(id) => void printLabel(id)}
        onPrintThermal={(id) => void printThermal(id)}
        onPrintPreparationA4={(id) => void printPreparationA4(id)}
        canDispatch={canDispatch}
        canReadDeliveryTimeline={canReadDeliveryTimeline}
      />

      <OrderLeaderboardModal
        open={leaderboardOpen}
        onOpenChange={setLeaderboardOpen}
      />
    </div>
  );
}
