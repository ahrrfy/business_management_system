import { ACTION_LABELS } from "@shared/actionLabels";
import { WO_PROGRESS_STAGES, workOrderStatusLabel } from "@shared/workOrderStatus";
import { ChannelMark } from "@/components/ChannelBadge";
import { receptionChannelLabel } from "@shared/receptionChannel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ErrorState, LoadingState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { Banknote, CalendarDays, Check, Undo2, CheckCircle2, ChevronRight, ClipboardList, CornerDownLeft, Layers, MapPin, Phone, Ruler, Truck, Timer as TimerIcon, UserRound } from "lucide-react";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { WhatsAppIcon, WhatsAppShare } from "@/components/WhatsAppShare";
import { confirm } from "@/lib/confirm";
import { fmtDate, fmtDateTime } from "@/lib/date";
import { fmtAr, fmtInt, formatQuantity, positiveDiff } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { buildWorkOrderStatusMessage } from "@/lib/whatsapp";
import { normalizeSearchText } from "@shared/searchNormalize";
import { useEffect, useMemo, useState } from "react";
import { PageHeader } from "@/components/PageHeader";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import { paymentMethodCompact } from "@shared/terms";
import { printWoFromCard, printWoThermalFromCard, printWoShippingLabel } from "@/components/workOrders/workOrderTypes";
import { variantDescriptor, variantDisplayName } from "@shared/variantDisplay";
import { Package, Printer } from "lucide-react";
import { useRealtimeEvent } from "@/lib/realtime";
import {
  REALTIME_EVENT_TYPES,
  type WorkOrderClaimedPayload,
  type WorkOrderCreatedPayload,
  type WorkOrderStatusChangedPayload,
} from "@shared/realtimeEvents";

/**
 * محطة فني التنفيذ — `/work-orders/station` (دور print_operator + الكاشير/المدير).
 *
 * الغرض: ينفّذ الفني أوامره المُسنَدة إليه فقط، ويسحب من الطابور العام المشترك، مع كل تفاصيل
 * العميل والتنفيذ والتسليم والدفع التشغيلية. تبقى تكاليف المواد/العمالة الداخلية محجوبة خادمياً
 * عن غير المخوّلين عبر canSeeCost.
 *
 * السلامة: الإجراء النهائي هنا = «جاهز للتسليم» (markReady). التسليم وإصدار الفاتورة وقبض النقد
 * يبقيان للكاشير/المدير (cashierProcedure) — أقلّ امتياز، فلا يُصدر الفني فواتير ولا يمسّ الصندوق.
 *
 * المؤقّت: مشتقّ من سجلّ التدقيق (حدث workOrder.start → workOrder.markReady) بلا عمود جديد ولا هجرة.
 */

type WO = RouterOutputs["workOrders"]["list"][number];
/** صفُّ مادّة مطلوبة من المخزون — مشتقٌّ من عقد `workOrders.get` (بلا تكلفة: مُخفاة عن الفني). */
type WorkOrderMaterialRow = NonNullable<NonNullable<RouterOutputs["workOrders"]["get"]>["materials"]>[number];

const materialColumns: ColumnDef<WorkOrderMaterialRow, unknown>[] = [
  {
    id: "product",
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
    meta: { width: "wide", wrap: true },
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
  },
  { id: "sku", header: "رمز الصنف", accessorFn: (m) => m.sku ?? "—", meta: { kind: "code" }, cell: ({ row }) => <span className="text-xs">{row.original.sku ?? "—"}</span> },
  { id: "baseQuantity", header: "الكمية (أساس)", accessorFn: (m) => formatQuantity(m.baseQuantity), meta: { kind: "number", align: "center" }, sortingFn: (a, b) => Number(a.original.baseQuantity ?? 0) - Number(b.original.baseQuantity ?? 0), cell: ({ row }) => formatQuantity(row.original.baseQuantity) },
];

const PRIORITIES: Record<string, { label: string; cls: string }> = {
  URGENT: { label: "عاجل", cls: "badge-stock-out border-transparent" },
  NORMAL: { label: "عادي", cls: "badge-status-pending border-transparent" },
  LOW: { label: "منخفض", cls: "badge-status-active border-transparent" },
};
// وصلُ برنامج v2 §٦ ق٦ (٤/٩/٢٦): تسميةُ طريقة الدفع من `shared/terms.ts` مباشرة — كان
// قاموساً محلّياً بأربعة مفاتيح ينجرف مع نسخ الشاشات الأخرى. حارس `check:vocabulary`.
const STAGE_INDEX: Record<string, number> = { RECEIVED: 0, IN_PROGRESS: 1, READY: 2, DELIVERED: 3 };

function pad2(n: number) { return String(n).padStart(2, "0"); }
function fmtElapsed(ms: number): string {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`;
}

/** مؤقّت تنفيذ حيّ كَبير — يَدقّ كل ثانية أثناء التنفيذ، ويَتجمّد عند «جاهز».
 *  لون أَخضر مُتَوَهّج مع نَبضة عند الحَياة per spec §5.3 «مؤقّت تَنفيذ حيّ». */
function ElapsedTimer({ startAt, endAt }: { startAt: Date | null; endAt: Date | null }) {
  const live = startAt != null && endAt == null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);
  if (!startAt) {
    return (
      <div className="text-center py-2">
        <div className="text-4xl font-extrabold tabular-nums text-muted-foreground/50" dir="ltr">--:--:--</div>
        <div className="text-xs text-muted-foreground mt-1">لم يَبدأ بَعد</div>
      </div>
    );
  }
  const ms = (endAt ? endAt.getTime() : now) - startAt.getTime();
  return (
    <div className={`text-center py-2 rounded-lg ${live ? "badge-status-active" : ""}`}>
      <div className="flex items-center justify-center gap-2">
        {live && <span className="inline-block w-3 h-3 rounded-full bg-[var(--status-active)] animate-pulse" aria-hidden />}
        <div
          className={`text-4xl font-extrabold tabular-nums leading-none ${live ? "text-money-positive" : "text-foreground"}`}
          dir="ltr"
        >
          {fmtElapsed(ms)}
        </div>
      </div>
      <div className={`text-xs mt-1.5 font-medium ${live ? "text-money-positive" : "text-muted-foreground"}`}>
        {live ? "يَعمل الآن" : "زَمن التَنفيذ الإجمالي"}
      </div>
    </div>
  );
}

/** يَستخرج الحُقول المُنسَّقة `[Tag] value` من customizationText الذي تَكتبه Reception
 *  عبر composeCustomizationText، أو WorkOrderNew.tsx (طريقة التسليم). يَدعم: المقاس، الخامة،
 *  توصيل (العنوان)، طريقة التسليم (استلام من المحل/توصيل للعميل/شحن سريع). */
function parseCustomSpecs(text: string | null | undefined): { size: string | null; material: string | null; delivery: string | null; deliveryMethod: string | null; raw: string } {
  if (!text) return { size: null, material: null, delivery: null, deliveryMethod: null, raw: "" };
  const lines = text.split(/\r?\n/);
  const get = (tag: string) => {
    for (const ln of lines) {
      const m = ln.match(/^\[([^\]]+)\]\s*(.+)$/);
      if (m && m[1].trim() === tag) return m[2].trim();
    }
    return null;
  };
  return {
    size: get("المقاس"),
    material: get("الخامة"),
    delivery: get("توصيل"),
    deliveryMethod: get("طريقة التسليم"),
    // raw يُبقي الأَسطر بَلا الـtag prefix كَمُلاحظات حُرّة (لِعَرضها في كَتلة منفصلة).
    raw: lines.filter((ln) => !/^\[[^\]]+\]/.test(ln)).join("\n").trim(),
  };
}

function OrderRow({ o, active, onClick, mine }: { o: WO; active: boolean; onClick: () => void; mine?: boolean }) {
  const chLabel = receptionChannelLabel(o.receptionChannel);
  const pri = PRIORITIES[o.priority ?? "NORMAL"] ?? PRIORITIES.NORMAL;
  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full text-right rounded-lg border p-2.5 transition-colors ${active ? "border-primary bg-primary/5" : "hover:bg-accent"}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-xs text-muted-foreground" dir="ltr">{o.orderNumber}</span>
        <Badge variant="outline" className={`text-2xs ${pri.cls}`}>{pri.label}</Badge>
      </div>
      <div className="font-medium text-sm mt-0.5 line-clamp-1">{o.title}</div>
      <div className="flex items-center justify-between mt-1 text-xs text-muted-foreground">
        <span title={chLabel} className="inline-flex min-w-0 items-center gap-1"><ChannelMark channel={o.receptionChannel} className="size-3.5" /> <span className="truncate">{o.customerName ?? "عميل نقدي"}</span></span>
        {mine ? <span>{workOrderStatusLabel(o.status)}</span> : <span className="text-stock-low">سحب ←</span>}
      </div>
    </button>
  );
}

function StationDetail({ id, onChanged, canOperateWorkOrders }: { id: number; onChanged: () => void; canOperateWorkOrders: boolean }) {
  const me = trpc.auth.me.useQuery();
  const canClaim = canLifecycleOperation(me.data, "workOrders.claim", canOperateWorkOrders);
  const canStart = canLifecycleOperation(me.data, "workOrders.start", canOperateWorkOrders);
  const canMarkReady = canLifecycleOperation(me.data, "workOrders.markReady", canOperateWorkOrders);
  const canRelease = canLifecycleOperation(me.data, "workOrders.release", canOperateWorkOrders);
  const canReadDetail = canLifecycleOperation(me.data, "workOrders.get", true);
  const canReadTimeline = canLifecycleOperation(me.data, "workOrders.timeline", true);
  const detail = trpc.workOrders.get.useQuery({ workOrderId: id }, { enabled: canReadDetail });
  const timeline = trpc.workOrders.timeline.useQuery({ workOrderId: id }, { enabled: canReadDetail && canReadTimeline });
  const utils = trpc.useUtils();
  const [lightbox, setLightbox] = useState<string | null>(null);

  const invalidate = () => Promise.all([
    utils.workOrders.list.invalidate(),
    utils.workOrders.get.invalidate({ workOrderId: id }),
    utils.workOrders.timeline.invalidate({ workOrderId: id }),
    utils.inventory.movements.invalidate(),
    utils.delivery.readyForDispatch.invalidate(),
  ]).then(onChanged);

  const claim = trpc.workOrders.claim.useMutation({
    onSuccess: () => { notify.ok("تم سحب الأمر", "أضيف إلى قائمة «أوامري» — يمكنك البدء بتنفيذه الآن."); invalidate(); },
    onError: (e) => notify.err(e),
  });
  const start = trpc.workOrders.start.useMutation({
    onSuccess: () => { notify.warn("بدأ التنفيذ", "خُصمت المواد المطلوبة من المخزون."); invalidate(); },
    onError: (e) => notify.err(e),
  });
  const markReady = trpc.workOrders.markReady.useMutation({
    onSuccess: () => {
      notify.ok(
        "جاهز للتسليم",
        detail.data?.hasDelivery ? "أصبح جاهزاً لإسناده من إدارة التوصيل." : "سلّمه للكاشير للتسليم وإصدار الفاتورة.",
      );
      invalidate();
    },
    onError: (e) => notify.err(e),
  });
  /**
   * طريق خروج الفني قبل البدء. يجب أن يبقى هذا الـHook قبل كل حالات return الخاصة بالتحميل/الفشل؛
   * وإلا يتغير عدد الـHooks بين أول render وrender نجاح الاستعلام فتنهار الصفحة.
   */
  const release = trpc.workOrders.release.useMutation({
    onSuccess: () => {
      notify.ok("أُعيد الأمر إلى الطابور العام");
      void utils.workOrders.list.invalidate();
      void utils.workOrders.get.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const unblockKanban = trpc.workOrders.setKanbanState.useMutation({
    onSuccess: () => {
      notify.ok("تم رفع الايقاف عن امر الشغل");
      void invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const busy = claim.isPending || start.isPending || markReady.isPending || unblockKanban.isPending;

  const d = detail.data ?? null;

  // المؤقّت — يَستعمل أَعمدة workOrders الجَديدة (workStartedAt + workSeconds) من شَريحة #4.
  // مَرجع واحد على ساعة DB ⇒ صِفر انجراف بين متَصفّحات/فُروع. fallback لِسَجلّ التَدقيق لِلأَوامر
  // القَديمة قبل الهَجرة (workStartedAt = NULL) فلا يَفقد المؤقّت ظهوره.
  const { startAt, endAt } = useMemo(() => {
    // المسار الجَديد: قراءة من الأَعمدة الصَريحة.
    if (d?.workStartedAt) {
      const startAt = new Date(d.workStartedAt as unknown as string);
      if (d.status === "IN_PROGRESS") return { startAt, endAt: null };
      if (d.workSeconds != null) {
        const endAt = new Date(startAt.getTime() + Number(d.workSeconds) * 1000);
        return { startAt, endAt };
      }
      // IN_PROGRESS انتقل لـREADY/DELIVERED قبل الهَجرة ⇒ نَعرض البَدء فَقط مُجمَّداً عليه.
      return { startAt, endAt: startAt };
    }
    // المسار القَديم (fallback): اشتقاق من سَجلّ التَدقيق للأَوامر قبل الهَجرة.
    const rows = canReadTimeline ? timeline.data ?? [] : [];
    const s = rows.find((r) => r.action === "workOrder.start");
    const e = rows.find((r) => r.action === "workOrder.markReady" || r.action === "workOrder.deliver");
    const startAt = s?.createdAt ? new Date(s.createdAt as unknown as string) : null;
    let endAt: Date | null = e?.createdAt ? new Date(e.createdAt as unknown as string) : null;
    // قيد التنفيذ بلا حدث جاهزية ⇒ حيّ (endAt = null).
    if (d?.status === "IN_PROGRESS") endAt = null;
    return { startAt, endAt };
  }, [d?.workStartedAt, d?.workSeconds, d?.status, timeline.data, canReadTimeline]);

  if (me.isLoading) return <LoadingState message="جارٍ تحميل الصلاحيات…" />;
  if (!canReadDetail) return <div className="p-4 text-muted-foreground">يتطلب عرض تفاصيل الأمر تفويض عرض أمر الشغل.</div>;
  if (detail.isLoading) return <LoadingState message="جارٍ تحميل تفاصيل أمر الشغل…" />;
  if (detail.isError) {
    const errCode = (detail.error as { data?: { code?: string } } | null)?.data?.code;
    const detailErrorMessage =
      errCode === "FORBIDDEN"
        ? "لا تملك صلاحية عرض أمر الشغل هذا (خارج فرعك أو نطاق صلاحيتك)."
        : errCode === "NOT_FOUND"
          ? "أمر الشغل المطلوب غير موجود أو تم أرشفته."
          : detail.error?.message || "تعذّر تحميل تفاصيل أمر الشغل؛ لم نفترض أن الأمر غير موجود — أعد المحاولة.";
    return (
      <ErrorState
        message={detailErrorMessage}
        onRetry={errCode === "FORBIDDEN" || errCode === "NOT_FOUND" ? undefined : () => { void detail.refetch(); }}
      />
    );
  }
  if (!d) {
    return <div className="grid place-items-center h-full text-muted-foreground">أمر الشغل غير موجود.</div>;
  }
  if (canReadTimeline && !d.workStartedAt && timeline.isLoading) {
    return <LoadingState message="جارٍ تحميل سجل الأمر القديم…" />;
  }
  if (canReadTimeline && !d.workStartedAt && timeline.isError) {
    return (
      <ErrorState
        message="تعذّر تحميل سجل الأمر اللازم لحساب زمن التنفيذ."
        onRetry={() => { void timeline.refetch(); }}
      />
    );
  }

  const chLabel = receptionChannelLabel(d.receptionChannel);
  const pri = PRIORITIES[d.priority ?? "NORMAL"] ?? PRIORITIES.NORMAL;
  const cur = STAGE_INDEX[d.status] ?? 0;
  const remainingDue = positiveDiff(d.salePrice, d.deposit ?? 0);
  const contactMessage = buildWorkOrderStatusMessage({
    orderNumber: d.orderNumber,
    title: d.title,
    status: d.status,
    customerName: d.customerName,
    quantity: d.quantity,
    dueDate: d.dueDate ? String(d.dueDate) : null,
    amountDue: d.status === "READY" ? remainingDue.toString() : null,
    hasDelivery: Boolean(d.hasDelivery),
    deliveryFee: d.deliveryCost ?? "0",
    deliveryFeeCollection: d.deliveryFeeCollection ?? "COURIER",
  });

  async function doStart() {
    if (!canStart) return;
    const hasNoMaterials = (d!.materials ?? []).length === 0;
    if (!(await confirm({
      variant: "warning",
      title: hasNoMaterials ? "تأكيد بدء خدمة بلا خامات مخزنية" : "بدء التنفيذ",
      description: hasNoMaterials
        ? `لا توجد خامات مخزنية محدّدة على أمر «${d!.title}» (${d!.orderNumber}). هل تؤكّد أن الأمر خدمة خالصة بلا استهلاك خامات وتريد بدء التنفيذ بتكلفة مواد صفرية؟`
        : `بدء تنفيذ «${d!.title}» يخصم المواد المطلوبة من المخزون تلقائياً. متابعة؟`,
      confirmText: hasNoMaterials ? "تأكيد خدمة بلا خامات" : "بدء التنفيذ",
      cancelText: "تراجع",
    }))) return;
    start.mutate(hasNoMaterials ? { workOrderId: d!.id, confirmZeroMaterials: true } : { workOrderId: d!.id });
  }
  async function doReady() {
    if (!canMarkReady) return;
    if (!(await confirm({ variant: "info", title: "وضع علامة: جاهز للتسليم", description: `وضع «${d!.title}» جاهزاً للتسليم. سيُسلّمه الكاشير ويُصدر الفاتورة. متابعة؟`, confirmText: "جاهز للتسليم", cancelText: "تراجع" }))) return;
    markReady.mutate({ workOrderId: d!.id });
  }

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4">
      {d.kanbanState === "BLOCKED" && d.status !== "DELIVERED" && d.status !== "CANCELLED" && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] px-3.5 py-2.5 text-xs text-[var(--sem-warn)]" role="alert">
          <div>
            <p className="font-extrabold">أمر الشغل موقوف مؤقتاً</p>
            <p className="mt-0.5 text-foreground/85">{d.blockedReason?.trim() || "توجد ملاحظة او تحديث تصميم يتطلب المراجعة ورفع الايقاف قبل المتابعة."}</p>
          </div>
          {(canStart || canMarkReady) && (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => unblockKanban.mutate({ workOrderId: Number(d.id), kanbanState: "NORMAL" })}>
              {unblockKanban.isPending ? ACTION_LABELS.processing : "رفع الايقاف ومتابعة التنفيذ"}
            </Button>
          )}
        </div>
      )}
      {/* رأس */}
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <div className="font-mono text-xs text-muted-foreground" dir="ltr">{d.orderNumber}</div>
          <h2 className="flex items-center gap-2 text-xl font-bold"><ChannelMark channel={d.receptionChannel} className="size-5" /> {d.title}</h2>
          <div className="flex items-center gap-2 mt-1 text-sm text-muted-foreground">
            <Badge variant="outline" className={pri.cls}>{pri.label}</Badge>
            <span>{chLabel}{d.channelHandle ? ` · ${d.channelHandle}` : ""}</span>
            <span>· {d.customerName ?? "عميل نقدي"}</span>
          </div>
        </div>
        <div className="text-left">
          <div className="text-xs text-muted-foreground">الاستحقاق</div>
          <div className="font-medium" dir="ltr">{fmtDate(d.dueDate)}</div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* المحتوى */}
        <div className="lg:col-span-2 space-y-4">
          <Card className="border-primary/20 shadow-sm">
            <CardHeader className="pb-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="inline-flex items-center gap-2 text-sm">
                  <ClipboardList aria-hidden className="size-4 text-primary" />
                  بيانات العميل والأمر
                </CardTitle>
                <WhatsAppShare
                  phone={d.customerPhone}
                  alternativePhones={[d.deliveryPhone]}
                  message={contactMessage}
                  label="مراسلة العميل"
                  appearance="solid"
                  disabledReason="لا يوجد رقم صالح للعميل أو مستلم التوصيل"
                />
              </div>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                <div className="rounded-lg border bg-muted/20 p-3">
                  <div className="inline-flex items-center gap-1 text-xs text-muted-foreground"><UserRound aria-hidden className="size-3.5" /> العميل</div>
                  <div className="mt-1 font-bold">{d.customerName ?? "عميل نقدي"}</div>
                </div>
                <div className="rounded-lg border bg-muted/20 p-3">
                  <div className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Phone aria-hidden className="size-3.5" /> هاتف التواصل</div>
                  <div className="mt-1 font-bold" dir="ltr">{d.customerPhone ?? d.deliveryPhone ?? "—"}</div>
                </div>
                <div className="rounded-lg border bg-muted/20 p-3">
                  <div className="inline-flex items-center gap-1 text-xs text-muted-foreground"><UserRound aria-hidden className="size-3.5" /> استلم الطلب</div>
                  <div className="mt-1 font-bold">{d.createdByName ?? "—"}</div>
                  <div className="mt-0.5 text-xs text-muted-foreground">{fmtDateTime(d.createdAt)}</div>
                </div>
                <div className="rounded-lg border bg-muted/20 p-3">
                  <div className="inline-flex items-center gap-1 text-xs text-muted-foreground"><UserRound aria-hidden className="size-3.5" /> الفني المنفذ</div>
                  <div className="mt-1 font-bold">{d.assigneeName ?? "غير مُسنَد"}</div>
                </div>
                <div className="rounded-lg border bg-muted/20 p-3">
                  <div className="inline-flex items-center gap-1 text-xs text-muted-foreground"><ChannelMark channel={d.receptionChannel} className="size-3.5" /> قناة الاستلام</div>
                  <div className="mt-1 font-bold">{chLabel}</div>
                  {d.channelHandle && <div className="mt-0.5 text-xs text-muted-foreground" dir="ltr">{d.channelHandle}</div>}
                </div>
                <div className="rounded-lg border bg-muted/20 p-3">
                  <div className="inline-flex items-center gap-1 text-xs text-muted-foreground"><CalendarDays aria-hidden className="size-3.5" /> موعد التسليم</div>
                  <div className="mt-1 font-bold">{fmtDate(d.dueDate)}</div>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* مواصفات التنفيذ — شَبكة 2×2 per spec §5.3: المقاس/الخامة/الكمية/التسليم.
              المقاس والخامة والتوصيل تُستخرَج من customizationText المُنسَّق (Reception)؛
              الكَمية من العَمود المُخصَّص؛ نصّ المُلاحظات الحُرّ (إن وُجد) كَتلةٌ مُنفصلة. */}
          {(() => {
            const specs = parseCustomSpecs(d.customizationText);
            return (
              <Card>
                <CardHeader className="pb-2"><CardTitle className="text-sm">مواصفات التَنفيذ</CardTitle></CardHeader>
                <CardContent className="space-y-3">
                  <div className="grid grid-cols-2 gap-3 text-sm">
                    <div className="rounded-lg border bg-muted/20 p-3">
                      <div className="text-xs text-muted-foreground inline-flex items-center gap-1"><Ruler aria-hidden className="size-3.5" /> المقاس</div>
                      <div className="font-bold text-base mt-1">{specs.size ?? "—"}</div>
                    </div>
                    <div className="rounded-lg border bg-muted/20 p-3">
                      <div className="text-xs text-muted-foreground inline-flex items-center gap-1"><Layers aria-hidden className="size-3.5" /> الخامة</div>
                      <div className="font-bold text-base mt-1">{specs.material ?? "—"}</div>
                    </div>
                    <div className="rounded-lg border bg-muted/20 p-3">
                      <div className="text-xs text-muted-foreground inline-flex items-center gap-1"><Layers aria-hidden className="size-3.5" /> الكَمية</div>
                      <div className="font-bold text-base mt-1 tabular-nums">{formatQuantity(d.quantity)}</div>
                    </div>
                    <div className="rounded-lg border bg-muted/20 p-3">
                      <div className="text-xs text-muted-foreground inline-flex items-center gap-1"><Truck aria-hidden className="size-3.5" /> التَسليم</div>
                      <div className={`font-bold text-base mt-1 ${d.hasDelivery || specs.delivery || specs.deliveryMethod ? "text-[var(--status-pending)]" : ""}`}>
                        {d.hasDelivery ? "توصيل للعميل" : (specs.deliveryMethod ?? "استلام من المَطبعة")}
                      </div>
                      {(d.deliveryAddress || specs.delivery) && <div className="text-xs text-muted-foreground mt-0.5">{d.deliveryAddress ?? specs.delivery}</div>}
                    </div>
                  </div>
                  {specs.raw && (
                    <div>
                      <div className="text-xs text-muted-foreground mb-1">نَصّ إضافي / مُلاحظات</div>
                      <div className="rounded-md border bg-muted/30 p-2 text-sm whitespace-pre-wrap">{specs.raw}</div>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })()}

          {d.hasDelivery && (
            <Card className="border-[var(--sem-warn)]/30 bg-[var(--sem-warn-bg)]">
              <CardHeader className="pb-2">
                <CardTitle className="inline-flex items-center gap-2 text-sm">
                  <Truck aria-hidden className="size-4 text-[var(--sem-warn)]" />
                  تفاصيل التوصيل
                </CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                <div>
                  <div className="inline-flex items-center gap-1 text-xs text-muted-foreground"><MapPin aria-hidden className="size-3.5" /> العنوان</div>
                  <div className="mt-1 whitespace-pre-wrap font-bold">{d.deliveryAddress ?? "—"}</div>
                </div>
                <div>
                  <div className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Phone aria-hidden className="size-3.5" /> هاتف المستلم</div>
                  <div className="mt-1 font-bold" dir="ltr">{d.deliveryPhone ?? d.customerPhone ?? "—"}</div>
                </div>
                {d.consignmentNumber && (
                  <div className="sm:col-span-2 rounded-lg border bg-card p-2.5">
                    <span className="text-muted-foreground">الإرسالية: </span>
                    <span className="font-bold" dir="ltr">{d.consignmentNumber}</span>
                    {d.deliveryPartyName ? <span> · {d.deliveryPartyName}</span> : null}
                    {d.consignmentStatus ? <span className="text-muted-foreground"> · {d.consignmentStatus}</span> : null}
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {/* صور نموذج العمل */}
          {d.images && d.images.length > 0 && (
            <Card>
              <CardHeader className="pb-2"><CardTitle className="text-sm">نموذج العمل — صور العميل ({d.images.length})</CardTitle></CardHeader>
              <CardContent>
                <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                  {d.images.map((im, idx) => (
                    <button
                      key={im.id}
                      type="button"
                      aria-label={im.caption?.trim() ? `معاينة صورة العميل: ${im.caption.trim()}` : `معاينة صورة العميل ${idx + 1}`}
                      onClick={() => setLightbox(im.url)}
                      className="aspect-square rounded-md overflow-hidden border hover:ring-2 hover:ring-primary"
                    >
                      <img src={im.url} alt={im.caption?.trim() || `صورة نموذج العمل ${idx + 1}`} className="w-full h-full object-cover" />
                    </button>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {/* المواد المطلوبة من المخزون (بلا تكلفة — مُخفاة عن الفني) */}
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-sm">المواد المطلوبة من المخزون</CardTitle></CardHeader>
            <CardContent className="p-0">
              {/* مُضمَّن: العنوان في رأس البطاقة، والمواد قائمة قصيرة تُقرأ كاملةً بلا ترقيم. */}
              <DataTable<WorkOrderMaterialRow>
                embedded
                searchable={false}
                bounded={false}
                pageSize={Infinity}
                columns={materialColumns}
                data={d.materials ?? []}
                emptyText="لا مواد محدّدة — خدمة تخصيص بلا استهلاك مخزون."
              />
            </CardContent>
          </Card>

          <Card className="border-[color-mix(in_oklch,var(--brand-whatsapp)_35%,transparent)] bg-[color-mix(in_oklch,var(--brand-whatsapp)_4%,transparent)]">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm inline-flex items-center gap-2">
                <WhatsAppIcon className="size-5 text-[var(--brand-whatsapp)]" />
                التواصل بشأن أمر الشغل
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-wrap items-center justify-between gap-3 text-sm">
              <div>
                <div className="font-bold">{d.customerName ?? "العميل"}</div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  القناة الأصلية: <span className="inline-flex items-center gap-1"><ChannelMark channel={d.receptionChannel} className="size-3.5" /> {chLabel}</span>
                  {d.channelHandle ? <span dir="ltr"> · {d.channelHandle}</span> : null}
                </div>
              </div>
              <WhatsAppShare
                phone={d.customerPhone}
                alternativePhones={[d.deliveryPhone]}
                message={contactMessage}
                label="فتح واتساب"
                appearance="solid"
                disabledReason="لا يوجد رقم صالح للعميل أو مستلم التوصيل"
              />
            </CardContent>
          </Card>
        </div>

        {/* العمود الجانبي: المؤقّت + المراحل + الإجراء */}
        <div className="space-y-4">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="inline-flex items-center gap-2 text-sm">
                <Banknote aria-hidden className="size-4 text-primary" />
                الحساب والدفع
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <div className="flex items-center justify-between gap-3"><span className="text-muted-foreground">إجمالي الطلب</span><span className="font-bold tabular-nums" dir="ltr">{fmtAr(d.salePrice)} د.ع</span></div>
              <div className="flex items-center justify-between gap-3"><span className="text-muted-foreground">العربون</span><span className="font-bold tabular-nums text-money-positive" dir="ltr">{fmtAr(d.deposit ?? 0)} د.ع</span></div>
              <div className="flex items-center justify-between gap-3 border-t pt-2"><span className="font-bold">المتبقّي</span><span className="font-extrabold tabular-nums" dir="ltr">{fmtAr(remainingDue.toString())} د.ع</span></div>
              {Number(d.deposit ?? 0) > 0 && (
                <div className="rounded-lg border bg-muted/20 p-2.5 text-xs">
                  <div><span className="text-muted-foreground">طريقة الدفع: </span><span className="font-bold">{paymentMethodCompact(d.paymentMethod)}</span></div>
                  {d.paymentReference && <div className="mt-1"><span className="text-muted-foreground">المرجع: </span><span className="font-mono" dir="ltr">{d.paymentReference}</span></div>}
                </div>
              )}
              {d.paymentReceiptUrl && (
                <a href={d.paymentReceiptUrl} target="_blank" rel="noreferrer" className="block rounded-lg border p-2 transition-colors hover:border-primary">
                  <div className="mb-1.5 text-xs font-bold text-muted-foreground">إيصال العربون — اضغط للتكبير</div>
                  <img src={d.paymentReceiptUrl} alt="إيصال دفع العربون" className="max-h-40 w-full rounded-md object-contain" />
                </a>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm inline-flex items-center gap-2">
                <TimerIcon aria-hidden className="size-4 text-muted-foreground" />
                مؤقّت التَنفيذ
              </CardTitle>
            </CardHeader>
            <CardContent className="pt-0">
              {/* المؤقّت نَفسه يَعرض الحالة (يَعمل / لم يَبدأ / إجمالي) بنَصّ ثانوي. */}
              <ElapsedTimer startAt={startAt} endAt={endAt} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-sm">المراحل</CardTitle></CardHeader>
            <CardContent className="space-y-2">
              {WO_PROGRESS_STAGES.map((s, i) => (
                <div key={s.key} className="flex items-center gap-2">
                  <div className={`w-5 h-5 rounded-md grid place-items-center text-2xs text-white ${i < cur ? "bg-[var(--status-active)]" : i === cur ? "bg-primary" : "bg-muted-foreground/30"}`}>{i < cur ? <Check aria-hidden className="size-3" /> : i + 1}</div>
                  <span className={`text-sm ${i === cur ? "font-semibold" : "text-muted-foreground"}`}>{s.label}</span>
                </div>
              ))}
            </CardContent>
          </Card>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-4">
            <Button type="button" variant="outline" size="sm" onClick={() => printWoThermalFromCard(d as unknown as WO, { hidePrices: true })}>
              <Printer aria-hidden className="me-1 size-4" />
              ورشة 80مم
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => printWoThermalFromCard(d as unknown as WO)}>
              <Printer aria-hidden className="me-1 size-4" />
              زبون 80مم
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => printWoFromCard(d as unknown as WO)}>
              <Printer aria-hidden className="me-1 size-4" />
              ورقة A4
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => printWoShippingLabel(d)}>
              <Package aria-hidden className="me-1 size-4" />
              ليبل شحن
            </Button>
          </div>

          {/* زر الإجراء المتدرّج */}
          {(canClaim || canStart || canRelease) && d.status === "RECEIVED" && (
            <div className="space-y-2">
              {canClaim && d.assignedTo == null && (
                <Button variant="secondary" className="w-full h-11 text-base" disabled={busy} onClick={() => claim.mutate({ workOrderId: Number(d.id) })}>
                  سحب الأمر إلى قائمتي
                </Button>
              )}
              {canStart && <Button className="w-full h-12 text-base" disabled={busy || d.kanbanState === "BLOCKED"} onClick={doStart}>
                <ChevronRight aria-hidden className="size-4 me-1" /> بدء التنفيذ (خصم المواد)
              </Button>}
              {/* ش٣: المخرجُ المشروع قبل البدء — بعده يرفضه الخادم ويُوجّه إلى النقل بسبب. */}
              {canRelease && d.assignedTo != null && Number(d.assignedTo) === Number(me.data?.id) && (
                <Button
                  variant="outline"
                  className="w-full"
                  disabled={busy || release.isPending}
                  onClick={() => release.mutate({ workOrderId: Number(d.id) })}
                >
                  <Undo2 aria-hidden className="size-4 me-1" /> أعِد إلى الطابور
                </Button>
              )}
            </div>
          )}
          {canMarkReady && d.status === "IN_PROGRESS" && (
            <Button
              className="w-full h-12 text-base bg-[var(--status-done)] hover:opacity-90 text-white"
              disabled={busy || d.kanbanState === "BLOCKED"}
              onClick={doReady}
            >
              <Check aria-hidden className="size-4 me-1" />
              وضع علامة: جاهز
            </Button>
          )}
          {d.status === "READY" && (
            <div className="rounded-lg border border-[var(--status-active)]/40 badge-status-active p-3 text-center text-sm inline-flex items-center justify-center gap-1.5 w-full">
              <CheckCircle2 aria-hidden className="size-4 text-money-positive" /> جاهز للتسليم — سلّمه للكاشير للتسليم وإصدار الفاتورة.
            </div>
          )}
          {(d.status === "DELIVERED" || d.status === "CANCELLED") && (
            <div className="rounded-lg border bg-muted/30 p-3 text-center text-sm text-muted-foreground">{workOrderStatusLabel(d.status)}</div>
          )}
        </div>
      </div>

      {/* lightbox الصورة */}
      {lightbox && (
        <div className="fixed inset-0 z-50 bg-black/80 grid place-items-center p-6" onClick={() => setLightbox(null)}>
          <img src={lightbox} alt="" className="max-w-full max-h-full rounded-lg" />
        </div>
      )}
    </div>
  );
}

// الحالات النشطة — مرآة WO_ACTIVE_STATUSES في workOrderRouter (الحالات غير النهائية).
const ACTIVE_STATUSES = ["RECEIVED", "IN_PROGRESS", "READY"] as const;

export default function WorkOrderStation() {
  const me = trpc.auth.me.useQuery();
  const utils = trpc.useUtils();
  const legacyOperateWorkOrders = !!me.data?.role && moduleAccessAllowed(
    me.data.role as RoleKey,
    (me.data.permissionsOverride ?? null) as PermissionMap | null,
    "workorders",
    "FULL",
    ["cashier", "manager", "print_operator"],
  );
  const canOperateWorkOrders = canLifecycleOperation(me.data, "workOrders.list", legacyOperateWorkOrders);
  const canClaim = canLifecycleOperation(me.data, "workOrders.claim", legacyOperateWorkOrders);
  const [selId, setSelId] = useState<number | null>(null);

  // ترشيح **خادميّ** لقائمتَي المحطة بدل تصفية نافذةٍ مقتطعة في المتصفّح.
  // كان: list({limit:200}) ثمّ filter محلّي ⇒ الأوامر تُرتَّب desc(id) والمُسلَّمة/الملغاة تتراكم
  // بلا سقف، فتمتلئ نافذة الـ٢٠٠ بالتاريخ ويسقط **عملٌ نشط** من الشاشة بصمت (أمرٌ في الطابور
  // لا يراه الفنّي = ضرر تشغيليّ). الآن كل قائمة استعلامها الخاصّ المُرشَّح ⇒ كاملة دائماً
  // وصغيرة بطبيعتها (العمل النشط محدود، بخلاف التاريخ).
  const mineQ = trpc.workOrders.list.useQuery(
    { statuses: [...ACTIVE_STATUSES], assignedToMe: true, limit: 200 },
    { enabled: canOperateWorkOrders },
  );
  const queueQ = trpc.workOrders.list.useQuery(
    { statuses: ["RECEIVED"], unassignedOnly: true, limit: 200 },
    { enabled: canOperateWorkOrders },
  );

  const mineAll = mineQ.data ?? [];
  const queueAll = queueQ.data ?? [];

  // بحث محلي سريع بقائمتَي المحطة (رقم الأمر/العنوان/العميل) — القائمتان محدودتان بطبيعتهما
  // (عمل نشط فقط) فالفلترة المحلية كافية بلا جولة خادم إضافية.
  const [search, setSearch] = useState("");
  const nq = normalizeSearchText(search.trim());
  const matches = (o: WO) => !nq || normalizeSearchText(`${o.orderNumber} ${o.title} ${o.customerName ?? ""}`).includes(nq);
  const mine = useMemo(() => mineAll.filter(matches), [mineAll, nq]);
  const queue = useMemo(() => queueAll.filter(matches), [queueAll, nq]);

  useEffect(() => {
    if (selId == null && mine.length) setSelId(mine[0].id);
  }, [mine, selId]);

  const [claimedLocks, setClaimedLocks] = useState<Record<number, number>>({});

  useRealtimeEvent<WorkOrderCreatedPayload>(
    REALTIME_EVENT_TYPES.WORK_ORDER_CREATED,
    () => {
      void queueQ.refetch();
    },
  );

  useRealtimeEvent<WorkOrderClaimedPayload>(
    REALTIME_EVENT_TYPES.WORK_ORDER_CLAIMED,
    (ev) => {
      const { workOrderId, claimedByUserId } = ev.payload;
      if (claimedByUserId == null) {
        setClaimedLocks((prev) => {
          const next = { ...prev };
          delete next[workOrderId];
          return next;
        });
      } else if (claimedByUserId !== me.data?.id) {
        setClaimedLocks((prev) => ({ ...prev, [workOrderId]: claimedByUserId }));
      }
      void Promise.all([mineQ.refetch(), queueQ.refetch()]);
    },
  );

  useRealtimeEvent<WorkOrderStatusChangedPayload>(
    REALTIME_EVENT_TYPES.WORK_ORDER_STATUS_CHANGED,
    (ev) => {
      void Promise.all([mineQ.refetch(), queueQ.refetch()]);
      if (selId === ev.payload.workOrderId) {
        void utils.workOrders.get.invalidate({ workOrderId: selId });
        void utils.workOrders.timeline.invalidate({ workOrderId: selId });
      }
    },
  );

  const claim = trpc.workOrders.claim.useMutation({
    onSuccess: (r) => { notify.ok("سُحب الأمر إلى قائمتك"); setSelId(r.workOrderId); utils.workOrders.list.invalidate(); },
    onError: (e) => notify.err(e),
  });

  if (me.isLoading) return <LoadingState message="جارٍ التحقق من صلاحية محطة التنفيذ…" />;
  if (me.isError) {
    return (
      <ErrorState
        message="تعذّر التحقق من صلاحيات محطة التنفيذ."
        onRetry={() => { void me.refetch(); }}
      />
    );
  }
  if (!canOperateWorkOrders) {
    return <ErrorState message="لا تملك صلاحية تشغيل أوامر الشغل في هذه المحطة." />;
  }
  if (mineQ.isLoading || queueQ.isLoading) {
    return <LoadingState message="جارٍ تحميل أوامر محطة التنفيذ…" />;
  }
  if (mineQ.isError || queueQ.isError) {
    return (
      <ErrorState
        message="تعذّر تحميل أوامر المحطة. لا يمكن افتراض أن قوائم العمل فارغة."
        onRetry={() => { void Promise.all([mineQ.refetch(), queueQ.refetch()]); }}
      />
    );
  }

  return (
    <div className="flex flex-col lg:flex-row gap-3 h-[calc(100dvh-6.5rem)]">
      {/* القائمة الجانبية */}
      <div className="lg:w-[270px] lg:flex-none flex flex-col gap-2.5 overflow-y-auto">
        <PageHeader variant="workspace" title="محطة التنفيذ" backHref="/work-orders" backLabel="اللوحة" />

        <UnifiedSearchInput
          barcode={false}
          dir="auto"
          debounceMs={0}
          value={search}
          onChange={setSearch}
          placeholder="ابحث برقم الأمر/العنوان/العميل…"
          inputClassName="h-8"
        />

        <div>
          <div className="text-xs font-bold text-muted-foreground mb-1">أوامري ({mine.length})</div>
          <div className="space-y-1.5">
            {mine.map((o) => <OrderRow key={o.id} o={o} mine active={selId === o.id} onClick={() => setSelId(o.id)} />)}
            {mine.length === 0 && (
              <div className="text-xs text-muted-foreground border rounded-lg p-2.5 text-center">
                {mineAll.length === 0 ? "لا أوامر مُسنَدة إليك — اسحب من الطابور العام أدناه." : "لا نتائج مطابقة للبحث."}
              </div>
            )}
          </div>
        </div>

        <div>
          <div className="text-xs font-bold text-muted-foreground mb-1 inline-flex items-center gap-1"><CornerDownLeft aria-hidden className="size-3" /> الطابور العام — مشترك للجميع ({queue.length})</div>
          <div className="space-y-1.5">
            {queue.map((o) => {
              const isLockedByOther =
                claimedLocks[o.id] != null && claimedLocks[o.id] !== me.data?.id;
              return (
                <div key={o.id} className="relative">
                  <OrderRow o={o} active={selId === o.id} onClick={() => setSelId(o.id)} />
                  <Button
                    size="sm"
                    variant={isLockedByOther ? "outline" : "secondary"}
                    className="absolute bottom-1.5 left-1.5 h-7 text-xs px-2.5"
                    disabled={!canClaim || claim.isPending || isLockedByOther}
                    onClick={(e) => { e.stopPropagation(); claim.mutate({ workOrderId: o.id }); }}
                  >
                    {isLockedByOther ? "محجوز لزميل" : "سحب"}
                  </Button>
                </div>
              );
            })}
            {queue.length === 0 && (
              <div className="text-xs text-muted-foreground border rounded-lg p-2.5 text-center">
                {queueAll.length === 0 ? "الطابور فارغ." : "لا نتائج مطابقة للبحث."}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* لوحة التفاصيل */}
      <div className="flex-1 min-w-0 border rounded-xl bg-card overflow-hidden">
        {selId != null ? (
          <StationDetail id={selId} canOperateWorkOrders={canOperateWorkOrders} onChanged={() => { /* القوائم تُبطَّل داخلياً */ }} />
        ) : (
          <div className="grid place-items-center h-full text-muted-foreground text-xs">اختر أمراً من القائمة لبدء التنفيذ.</div>
        )}
      </div>
    </div>
  );
}
