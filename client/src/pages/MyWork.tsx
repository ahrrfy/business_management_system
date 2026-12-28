/**
 * **مطلوب منّي الآن** — الصندوق الموحّد المبنيّ من سجلّ القرارات (م٧ ق٢: «الفعل في مكانه»).
 *
 * كان هذا السطح يقرأ `superApp.approvalInbox` (ستّة أنواع) ويرسل المعتمِد إلى شاشةٍ أخرى
 * ليقرّر. صار يقرأ `decisions.inbox` — كلَّ الطوابير الموصولة بـ`shared/decisionRegistry.ts`
 * (المشتريات التسعة أوّلاً) — ويعرض في كلّ صفٍّ **ما يُقرَّر عليه** (الطرف · المبلغ · الأصناف
 * بكمّياتها وأسعارها · السبب) ويحسم في مكانه بنتيجةٍ مُهيكَلة (`<DecisionRow>`).
 *
 * **قراءةٌ محضة على مستوى الصفحة**: الحسمُ نفسه يقع داخل الصفّ عبر `decisions.decide` الذي
 * يوجّهه الخادم إلى دالّة الحسم الأصلية بحرّاسها. الإعلاناتُ والإشعاراتُ تبقى سجلّاً لا طابورَ
 * فعل (لا مسار كتابةٍ يُبطلها حين ينفّذ غيرُك الإجراء).
 *
 * **شريطُ الفرز السريع**: حين تتدفّق إلى هنا كلُّ الطوابير، تصير القائمةُ المسطّحة صعبةَ الفرز.
 * فشريطُ الشرائح يُظهر عدّادَ كلّ نوعٍ معلَّقٍ الآن (والمتأخّرَ) ويُصفّيه **محلّياً وفوريّاً** —
 * والخادمُ يُصفّي الفرعَ والعمر وحدهما كي يبقى العدّادُ كاملاً مهما كان الفلتر.
 */
import * as React from "react";
import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Bell,
  CheckCircle2,
  ExternalLink,
  Megaphone,
  RefreshCw,
  RotateCcw,
  ShoppingBag,
} from "lucide-react";
import { Link, useLocation, useSearch } from "wouter";
import { DecisionRow } from "@/components/decision/DecisionRow";
import { PageHeader } from "@/components/PageHeader";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { fmtDateTime } from "@/lib/date";
import { fmtInt } from "@/lib/money";
import { errMsg } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useRealtimeEvent } from "@/lib/realtime";
import { REALTIME_EVENT_TYPES } from "@shared/realtimeEvents";
import { ACTION_LABELS } from "@shared/actionLabels";
import { orderStatusLabel } from "@shared/onlineOrderStatus";
import { hasModuleAccess, type PermissionMap } from "@shared/permissions";
import {
  decisionSpec,
  type DecisionDecideResult,
  type DecisionRowModel,
} from "@shared/decisionRegistry";

/** صفٌّ حُسم للتوّ: يُحفَظ مع نتيجته كي لا تختفي النتيجةُ المُهيكَلة حين يُعاد تحميل المعلَّق. */
type DecidedRow = { row: DecisionRowModel; result: DecisionDecideResult };
const rowKey = (r: Pick<DecisionRowModel, "kind" | "id">) =>
  `${r.kind}-${r.id}`;

/** فلاتر العمر — بالساعات؛ الصفر = الكلّ. */
const AGE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "0", label: "كل الأعمار" },
  { value: "24", label: "أقدم من يوم" },
  { value: "72", label: "أقدم من 3 أيام" },
  { value: "168", label: "أقدم من أسبوع" },
];

/** شريحةُ فرزٍ سريعة (نوعٌ أو «الكل») — نمطٌ موحَّد مع حالة التفعيل. */
const CHIP_BASE =
  "inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-2xs font-bold transition-all";
const chipCls = (active: boolean) =>
  `${CHIP_BASE} ${active ? "border-[#0A6B53] bg-[#0A6B53] text-white shadow-2xs" : "border-border/70 bg-background/80 text-muted-foreground hover:bg-muted hover:text-foreground"}`;

export type MyWorkTab = "decisions" | "updates";

const MY_WORK_TABS: ReadonlyArray<{
  value: MyWorkTab;
  label: string;
  description: string;
  icon: typeof CheckCircle2;
}> = [
  {
    value: "decisions",
    label: "قرارات",
    description: "اعتمادات تنتظر حسمك",
    icon: CheckCircle2,
  },
  {
    value: "updates",
    label: "تحديثات",
    description: "الإعلانات والإشعارات",
    icon: Bell,
  },
];

const MY_WORK_TAB_VALUES = new Set<MyWorkTab>(
  MY_WORK_TABS.map((tab) => tab.value),
);

/**
 * عقد URL للصفحة. التبويب الصريح الصحيح يسبق الهاش القديم، بينما
 * `/my-work#announcements` يبقى رابطاً صالحاً إلى تحديثات الإعلانات.
 */
export function resolveMyWorkTab(
  search: string,
  hash: string,
): {
  tab: MyWorkTab;
  invalidTab: string | null;
  focusAnnouncements: boolean;
} {
  const requested = new URLSearchParams(search).get("tab");
  const normalizedHash = hash.replace(/^#/, "");
  if (requested && MY_WORK_TAB_VALUES.has(requested as MyWorkTab)) {
    const tab = requested as MyWorkTab;
    return {
      tab,
      invalidTab: null,
      focusAnnouncements:
        tab === "updates" && normalizedHash === "announcements",
    };
  }
  if (requested) {
    return {
      tab: "decisions",
      invalidTab: requested,
      focusAnnouncements: false,
    };
  }
  if (normalizedHash === "announcements") {
    return { tab: "updates", invalidTab: null, focusAnnouncements: true };
  }
  return { tab: "decisions", invalidTab: null, focusAnnouncements: false };
}

/** يبقي أي معاملاتٍ أخرى في الرابط ويكتب التبويب صراحةً كي يعمل refresh/back. */
export function buildMyWorkTabHref(
  pathname: string,
  search: string,
  tab: MyWorkTab,
): string {
  const params = new URLSearchParams(search);
  params.set("tab", tab);
  const cleanPath = pathname.split(/[?#]/, 1)[0] || "/my-work";
  return `${cleanPath}?${params.toString()}`;
}

export type SourcePanelState = "loading" | "error" | "empty" | "ready";

/** الخطأ يسبق الفراغ عمداً: فشل المصدر لا يعني أن نتيجته صفر. */
export function sourcePanelState(input: {
  isLoading: boolean;
  isError: boolean;
  count: number;
}): SourcePanelState {
  if (input.isError) return "error";
  if (input.isLoading) return "loading";
  return input.count === 0 ? "empty" : "ready";
}

function currentHash(): string {
  return typeof window === "undefined" ? "" : window.location.hash;
}

function useBrowserHash(locationKey: string): string {
  const [hash, setHash] = useState(currentHash);
  useEffect(() => {
    // `history.pushState` لا يطلق hashchange؛ مزامنة مفتاح wouter تغطي تنقّل التبويبات نفسه.
    setHash(currentHash());
  }, [locationKey]);
  useEffect(() => {
    const sync = () => setHash(currentHash());
    const events = [
      "hashchange",
      "popstate",
      "pushState",
      "replaceState",
    ] as const;
    for (const event of events) window.addEventListener(event, sync);
    return () => {
      for (const event of events) window.removeEventListener(event, sync);
    };
  }, []);
  return hash;
}

export default function MyWork() {
  const [pathname, navigate] = useLocation();
  const search = useSearch();
  const hash = useBrowserHash(`${pathname}?${search}`);
  const tabState = resolveMyWorkTab(search, hash);
  const activeTab = tabState.tab;
  const decisionsActive = activeTab === "decisions";
  const updatesActive = activeTab === "updates";
  const announcementsRef = React.useRef<HTMLDivElement>(null);

  const [kind, setKind] = useState("");
  const [branchId, setBranchId] = useState("");
  const [minAge, setMinAge] = useState("0");
  type InboxPageCursor = NonNullable<RouterOutputs["decisions"]["inbox"]["nextPageCursor"]>;
  const [pageCursor, setPageCursor] = useState<InboxPageCursor>();
  const [pageHistory, setPageHistory] = useState<Array<InboxPageCursor | undefined>>([]);
  const [pageNumber, setPageNumber] = useState(1);
  const [sourceCursor, setSourceCursor] = useState<RouterOutputs["decisions"]["inbox"]["truncatedSources"][number]["cursor"]>();
  const [breachedOnly, setBreachedOnly] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [decided, setDecided] = useState<DecidedRow[]>([]);
  const [allClearImgFallback, setAllClearImgFallback] = useState(false);
  function resetPages() { setPageCursor(undefined); setPageHistory([]); setPageNumber(1); }
  useEffect(() => { resetPages(); setSourceCursor(undefined); }, [kind, branchId, minAge]);

  const branches = trpc.branches.list.useQuery(undefined, {
    enabled: decisionsActive,
  });
  const inbox = trpc.decisions.inbox.useQuery(
    {
      kind: kind || undefined,
      branchId: branchId ? Number(branchId) : undefined,
      minAgeHours: Number(minAge) > 0 ? Number(minAge) : undefined,
      limit: 200,
      pageCursor: pageCursor?.branchId === (branchId ? Number(branchId) : null) && pageCursor?.kind === (kind || null) &&
        pageCursor?.minAgeHours === (Number(minAge) > 0 ? Number(minAge) : null) ? pageCursor : undefined,
      sourceCursor: sourceCursor?.branchId === (branchId ? Number(branchId) : null) && sourceCursor?.kind === (kind || null) &&
        sourceCursor?.minAgeHours === (Number(minAge) > 0 ? Number(minAge) : null) ? sourceCursor : undefined,
    },
    { enabled: decisionsActive, staleTime: 15_000 },
  );
  // عند تصفية النوع خادمياً (لحفظ دقة الترقيم فوق 200 صف)، نحافظ على شرائح جميع الأنواع من الاستعلام غير المصفّى بالنوع.
  const inboxChips = trpc.decisions.inbox.useQuery(
    {
      branchId: branchId ? Number(branchId) : undefined,
      minAgeHours: Number(minAge) > 0 ? Number(minAge) : undefined,
      limit: 200,
    },
    { enabled: decisionsActive && Boolean(kind), staleTime: 15_000 },
  );
  const notifications = trpc.notifications.list.useQuery(
    { limit: 20, unreadOnly },
    { enabled: updatesActive, staleTime: 30_000 },
  );
  const announcements = trpc.announcements.mine.useQuery(
    { limit: 20 },
    { enabled: updatesActive, staleTime: 30_000 },
  );
  const me = trpc.auth?.me?.useQuery?.();
  const role = me?.data?.role ?? "";
  const override = (me?.data?.permissionsOverride ?? null) as PermissionMap | null;
  const canViewStore = Boolean(role && hasModuleAccess(role, override, "store", "READ"));

  const myOrders = trpc.storeAdmin.orders.myOrders.useQuery(undefined, {
    enabled: canViewStore,
    staleTime: 30_000,
  });
  const assignedOrders = useMemo(() => {
    return (myOrders.data ?? []).filter(
      (o) => o.status === "PENDING" || o.status === "CONFIRMED" || o.status === "PROCESSING"
    );
  }, [myOrders.data]);
  const utils = trpc.useUtils?.();

  // تحديث فوري لطابور القرارات والإشعارات والإعلانات عند وقوع الأحداث اللحظية
  useRealtimeEvent(
    [
      REALTIME_EVENT_TYPES.PENDING_APPROVAL_CREATED,
      REALTIME_EVENT_TYPES.APPROVAL_RESOLVED,
      REALTIME_EVENT_TYPES.STOREFRONT_ORDER_PLACED,
    ],
    () => {
      void utils?.decisions?.inbox?.invalidate?.();
      void utils?.storeAdmin?.orders?.myOrders?.invalidate?.();
    },
  );

  useRealtimeEvent(REALTIME_EVENT_TYPES.NOTIFICATION_INSERTED, () => {
    void utils?.notifications?.list?.invalidate?.();
  });

  useRealtimeEvent(REALTIME_EVENT_TYPES.ANNOUNCEMENT_PUBLISHED, () => {
    void utils?.announcements?.mine?.invalidate?.();
  });

  const markRead = trpc.notifications.markRead.useMutation({
    onSuccess: () => void notifications.refetch(),
  });
  const markAnnouncementRead = trpc.announcements.markRead.useMutation({
    onSuccess: () => void announcements.refetch(),
  });
  const acknowledgeAnnouncement = trpc.announcements.acknowledge.useMutation({
    onSuccess: () => void announcements.refetch(),
  });

  useEffect(() => {
    if (!tabState.focusAnnouncements || activeTab !== "updates") return;
    const frame = window.requestAnimationFrame(() => {
      announcementsRef.current?.focus({ preventScroll: true });
      announcementsRef.current?.scrollIntoView({
        block: "start",
        behavior: "smooth",
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeTab, tabState.focusAnnouncements]);

  // الصفوفُ المحسومة للتوّ تبقى ظاهرةً بنتيجتها فوق المعلَّق، ويُستبعَد نظيرُها من المعلَّق
  // إن بقي فيه (مثل STALE على طلبٍ لا يزال قائماً).
  const decidedKeys = useMemo(
    () => new Set(decided.map((d) => rowKey(d.row))),
    [decided],
  );
  // الخادمُ يُصفّي الفرعَ والعمر؛ النوعُ والمتأخّرُ يُصفَّيان هنا كي يبقى شريطُ الفرز كاملاً وفوريّاً.
  const allPending = useMemo(
    () => (inbox.data?.rows ?? []).filter((r) => !decidedKeys.has(rowKey(r))),
    [inbox.data?.rows, decidedKeys],
  );
  const total = inbox.data?.total ?? 0;
  const totalIsExact = inbox.data?.totalIsExact ?? true;
  const truncatedSources = inbox.data?.truncatedSources ?? [];
  const failed = inbox.data?.failedSources ?? [];
  // الخادمُ قصَّ الطابورَ (أكثر من الحدّ) — لا مجرّدُ تصفيةٍ محلّية.
  const loadedCapped = inbox.data?.hasMore || pageNumber > 1;
  // عدّادُ كلّ نوعٍ له معلَّقٌ الآن من الاستعلام غير المصفّى بالنوع كي لا تختفي شرائح الأنواع عند الفلترة.
  const chipPending = useMemo(
    () =>
      ((kind ? inboxChips.data?.rows : inbox.data?.rows) ?? inbox.data?.rows ?? []).filter(
        (r) => !decidedKeys.has(rowKey(r)),
      ),
    [kind, inboxChips.data?.rows, inbox.data?.rows, decidedKeys],
  );
  const kindCounts = useMemo(() => {
    const m = new Map<string, { title: string; count: number }>();
    for (const r of chipPending) {
      const prev = m.get(r.kind);
      if (prev) prev.count += 1;
      else
        m.set(r.kind, {
          title: decisionSpec(r.kind)?.title ?? r.kind,
          count: 1,
        });
    }
    return Array.from(m.entries())
      .map(([k, v]) => ({ kind: k, title: v.title, count: v.count }))
      .sort(
        (a, b) => b.count - a.count || a.title.localeCompare(b.title, "ar"),
      );
  }, [chipPending]);
  const breached = allPending.filter((r) => r.sla?.breached).length;
  const gatedKinds = (kind ? inboxChips.data?.kinds : inbox.data?.kinds)?.length ?? inbox.data?.kinds?.length ?? 0;
  // الخادمُ صفّى النوع بالفعل؛ نُبقي التصفية الاحتياطية للمتأخّر وللتوافق الفوري أثناء التحديث.
  const rows = allPending.filter(
    (r) => (!kind || r.kind === kind) && (!breachedOnly || r.sla?.breached),
  );

  const notesData = notifications.data;
  const notes = Array.isArray(notesData) ? notesData : (notesData?.rows ?? []);
  const unread = Array.isArray(notesData) ? 0 : (notesData?.unreadCount ?? 0);
  const announcementRows = announcements.data?.rows ?? [];
  const unreadAnnouncements = announcements.data?.unreadCount ?? 0;
  const hasFilters =
    kind !== "" || branchId !== "" || minAge !== "0" || breachedOnly;
  const announcementState = sourcePanelState({
    isLoading: announcements.isLoading,
    isError: announcements.isError,
    count: announcementRows.length,
  });
  const notificationState = sourcePanelState({
    isLoading: notifications.isLoading,
    isError: notifications.isError,
    count: notes.length,
  });
  const activeIsFetching = decisionsActive
    ? inbox.isFetching
    : notifications.isFetching || announcements.isFetching;

  function selectTab(tab: MyWorkTab) {
    if (
      tab === activeTab &&
      tabState.invalidTab === null &&
      !tabState.focusAnnouncements
    )
      return;
    navigate(buildMyWorkTabHref(pathname, search, tab));
  }

  function refetchActiveTab() {
    if (canViewStore) void myOrders.refetch();
    if (decisionsActive) {
      void inbox.refetch();
      return;
    }
    void Promise.all([notifications.refetch(), announcements.refetch()]);
  }

  const totalUnreadUpdates = unread + unreadAnnouncements;

  function clearDecisionFilters() {
    setKind("");
    setBranchId("");
    setMinAge("0");
    setBreachedOnly(false);
  }

  return (
    <div className="mx-auto w-full max-w-[1180px] space-y-2.5 px-3 py-2.5">
      <PageHeader
        title="مطلوب منّي الآن"
        icon={
          <img
            src="/icons/home/myWork.webp"
            alt=""
            aria-hidden
            draggable={false}
            className="h-6 w-6 object-contain"
          />
        }
        actions={
          <Button
            size="sm"
            variant="outline"
            onClick={refetchActiveTab}
            disabled={activeIsFetching}
          >
            <RefreshCw
              aria-hidden
              className={`size-3.5 me-1 ${activeIsFetching ? "animate-spin" : ""}`}
            />{" "}
            {ACTION_LABELS.refresh}
          </Button>
        }
      />

      {/* شريط التحكم الأفقي الموحد بنمط macOS Segmented Control + الفلاتر المدمجة في صف واحد */}
      <div
        data-workspace-bar
        className="flex flex-wrap items-center gap-2 rounded-2xl border border-border/80 bg-card/86 p-1.5 shadow-2xs backdrop-blur-xl"
      >
        <div
          className="inline-flex max-w-full shrink-0 flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/80 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
          aria-label="أقسام مطلوب مني الآن"
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            const idx = MY_WORK_TABS.findIndex((t) => t.value === activeTab);
            if (idx < 0 || MY_WORK_TABS.length < 2) return;
            e.preventDefault();
            const delta = e.key === "ArrowLeft" ? 1 : -1;
            const nextIdx = (idx + delta + MY_WORK_TABS.length) % MY_WORK_TABS.length;
            const nextTab = MY_WORK_TABS[nextIdx];
            if (nextTab) {
              selectTab(nextTab.value);
              const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
              tabs[nextIdx]?.focus();
            }
          }}
        >
          {MY_WORK_TABS.map((tab) => {
            const Icon = tab.icon;
            const selected = tab.value === activeTab;
            const tabCount =
              tab.value === "decisions" ? total : totalUnreadUpdates;
            return (
              <button
                key={tab.value}
                id={`my-work-tab-${tab.value}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`my-work-panel-${tab.value}`}
                onClick={() => selectTab(tab.value)}
                onFocus={(e) =>
                  e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })
                }
                title={tab.description}
                className={`inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[9px] border px-3 text-xs font-extrabold transition-all duration-150 outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] ${
                  selected
                    ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                    : "border-transparent text-muted-foreground hover:bg-background/50 hover:text-foreground"
                }`}
              >
                <Icon
                  aria-hidden
                  className={`size-3.5 ${selected ? "text-primary" : ""}`}
                />
                <span>{tab.label}</span>
                {tabCount > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-2xs font-black tabular-nums leading-none ${
                      selected
                        ? tab.value === "decisions"
                          ? "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
                          : "bg-[var(--sem-info-bg)] text-[var(--sem-info)]"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {tab.value === "decisions" && !totalIsExact
                      ? `+${tabCount}`
                      : tabCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {decisionsActive && (
          <>
            {/* شرائح التصفية السريعة (الكل / متأخر / حسب النوع) على نفس المحور الأفقي */}
            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="فرز سريع"
            >
              <button
                type="button"
                onClick={() => {
                  setKind("");
                  setBreachedOnly(false);
                }}
                aria-pressed={kind === "" && !breachedOnly}
                className={chipCls(kind === "" && !breachedOnly)}
              >
                الكل{" "}
                <span className="tabular-nums opacity-90">
                  {allPending.length}
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setBreachedOnly((v) => !v);
                  setKind("");
                }}
                aria-pressed={breachedOnly}
                title="القرارات المتجاوزة لسقف الوقت"
                className={`${CHIP_BASE} ${
                  breachedOnly
                    ? "border-[var(--sem-danger)] bg-[var(--sem-danger)] text-background shadow-2xs"
                    : breached > 0
                      ? "border-[var(--sem-danger)]/35 bg-[var(--sem-danger-bg)] text-[var(--sem-danger)] hover:brightness-95"
                      : "border-border/70 bg-background/80 text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                <AlertCircle aria-hidden className="size-3" />
                <span>متأخر</span>
                <span className="tabular-nums">{breached}</span>
              </button>
              {kindCounts.map((k) => (
                <button
                  key={k.kind}
                  type="button"
                  onClick={() => {
                    setKind((cur) => (cur === k.kind ? "" : k.kind));
                    setBreachedOnly(false);
                  }}
                  aria-pressed={kind === k.kind}
                  className={chipCls(kind === k.kind)}
                >
                  <span>{k.title}</span>
                  <span className="tabular-nums opacity-90">{k.count}</span>
                </button>
              ))}
            </div>

            {/* قوائم النوع والفرع والعمر بعرض أفقي مدمج بجانب التبويبات دون تكديس عمودي */}
            <div className="ms-auto flex flex-wrap items-center gap-1.5">
              <div className="w-44 shrink-0">
                <AppSelect
                  size="sm"
                  className="h-8 rounded-lg border-border/75 bg-background/90 text-xs font-semibold"
                  value={kind}
                  onValueChange={setKind}
                  aria-label="نوع القرار"
                >
                  <option value="">كل الأنواع</option>
                  {inbox.data?.kinds
                    .filter((value) => !value.endsWith(".reject"))
                    .map((value) => (
                      <option key={value} value={value}>
                        {decisionSpec(value)?.title ?? value}
                      </option>
                    ))}
                </AppSelect>
              </div>
              {(branches.data?.length ?? 0) > 1 && (
                <div className="w-40 shrink-0">
                  <AppSelect
                    size="sm"
                    className="h-8 rounded-lg border-border/75 bg-background/90 text-xs font-semibold"
                    value={branchId}
                    onValueChange={setBranchId}
                    aria-label="الفرع"
                  >
                    <option value="">كل الفروع</option>
                    {branches.data?.map((b) => (
                      <option key={b.id} value={String(b.id)}>
                        {b.name}
                      </option>
                    ))}
                  </AppSelect>
                </div>
              )}
              <div className="w-40 shrink-0">
                <AppSelect
                  size="sm"
                  className="h-8 rounded-lg border-border/75 bg-background/90 text-xs font-semibold"
                  value={minAge}
                  onValueChange={setMinAge}
                  aria-label="العمر"
                >
                  {AGE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </AppSelect>
              </div>
              {hasFilters && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={clearDecisionFilters}
                  className="h-8 px-2 text-2xs font-bold text-muted-foreground hover:text-foreground"
                  title="إلغاء جميع الفلاتر"
                >
                  <RotateCcw aria-hidden className="me-1 size-3" />
                  مسح
                </Button>
              )}
            </div>
          </>
        )}

        {updatesActive && (
          <span className="px-1.5 text-2xs font-semibold text-muted-foreground">
            الإعلانات الإدارية وسجل الإشعارات الواردة لحسابك
          </span>
        )}
      </div>

      {tabState.invalidTab && (
        <Card className="mb-3 gap-0 border-[var(--sem-warn)] py-0">
          <CardContent className="flex items-start gap-2 py-2.5 text-2xs text-[var(--sem-warn)]">
            <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <p>
              قيمة التبويب في الرابط غير صالحة؛ عُرض تبويب القرارات بدلاً منها
              ويمكنك اختيار تبويب آخر من الأعلى.
            </p>
          </CardContent>
        </Card>
      )}

      {/* شريحة طلبات المتجر المسندة للموظف للتجهيز السريع */}
      {canViewStore && assignedOrders.length > 0 && (
        <Card className="mb-3 border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)]/20 shadow-xs">
          <CardContent className="p-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShoppingBag aria-hidden className="size-4 text-[var(--sem-pos)]" />
                <span className="text-xs font-bold text-foreground">
                  طلبات المتجر المسندة إليك للتجهيز ({assignedOrders.length.toLocaleString("ar-IQ-u-nu-latn")})
                </span>
              </div>
              <Link
                href="/store-admin?tab=orders"
                className="inline-flex items-center gap-1 text-xs font-bold text-primary hover:underline"
              >
                <span>شاشة التجهيز الكاملة</span>
                <ExternalLink aria-hidden className="size-3" />
              </Link>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
              {assignedOrders.slice(0, 6).map((ord) => (
                <Card
                  key={ord.id}
                  className="flex flex-row items-center justify-between gap-2 p-2.5 shadow-2xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 font-bold text-xs">
                      <span>#{ord.orderNumber}</span>
                      <span className="rounded-full bg-muted px-1.5 py-0.5 text-2xs font-semibold text-muted-foreground">
                        {orderStatusLabel(ord.status)}
                      </span>
                    </div>
                    <div className="truncate text-xs text-muted-foreground mt-0.5">
                      {ord.customerName ?? "عميل"} · {fmtInt(ord.total)} د.ع
                    </div>
                  </div>
                  <Link
                    href={`/store-admin?tab=orders&orderId=${ord.id}&search=${encodeURIComponent(ord.orderNumber)}`}
                    className="shrink-0 rounded-md border border-primary/30 bg-primary/10 px-2 py-1 text-xs font-bold text-primary hover:bg-primary/20"
                  >
                    تجهيز
                  </Link>
                </Card>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {decisionsActive && (
        <section
          id="my-work-panel-decisions"
          role="tabpanel"
          aria-labelledby="my-work-tab-decisions"
          className="space-y-2.5"
        >

          {failed.length > 0 && (
            <Card>
              <CardContent className="flex items-start gap-2 py-3 text-2xs text-[var(--sem-warn)]">
                <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                <div>
                  <p className="font-bold">
                    تعذّر سرد بعض الطوابير — قد يكون فيها ما ينتظرك:
                  </p>
                  <ul className="mt-1 list-disc ps-4">
                    {failed.map((f) => (
                      <li key={f.key}>
                        {f.key}: {errMsg(f.message)}
                      </li>
                    ))}
                  </ul>
                </div>
              </CardContent>
            </Card>
          )}

          {truncatedSources.length > 0 && (
            <Card>
              <CardContent className="space-y-1 py-3 text-2xs text-[var(--sem-warn)]">
                <p className="font-bold">بعض المصادر بلغت حد التحميل؛ العدد المعروض حد أدنى وقد توجد طلبات أخرى، حتى إن لم تظهر صفوف مؤهلة في هذه الدفعة.</p>
                {truncatedSources.map(source => (
                  <p key={source.key}><Button size="sm" variant="outline" disabled={!source.cursor || inbox.isFetching || inbox.data?.nextPageCursor != null}
                    onClick={() => { setSourceCursor(source.cursor); resetPages(); }}>متابعة {source.title} في الصندوق</Button></p>
                ))}
              </CardContent>
            </Card>
          )}

          {(sourceCursor || pageNumber > 1) && <Button size="sm" variant="outline" onClick={() => { setSourceCursor(undefined); resetPages(); }}>العودة إلى بداية الصندوق</Button>}

          {inbox.isLoading && (
            <Card>
              <CardContent className="py-8 text-center text-sm text-muted-foreground">
                {ACTION_LABELS.loading}
              </CardContent>
            </Card>
          )}
          {inbox.isError && (
            <Card>
              <CardContent className="py-8 text-center text-sm text-[var(--sem-danger)]">
                تعذّر تحميل القرارات: {errMsg(inbox.error)}
                <Button
                  size="sm"
                  variant="outline"
                  className="ms-2"
                  onClick={() => void inbox.refetch()}
                >
                  {ACTION_LABELS.retry}
                </Button>
              </CardContent>
            </Card>
          )}
          {!inbox.isLoading && !inbox.isError && rows.length === 0 && (
            <Card className="border-border/75 bg-gradient-to-b from-card to-muted/25 shadow-2xs">
              <CardContent className="flex flex-col items-center py-10 text-center">
                <div className="mb-3.5 grid size-20 place-items-center rounded-2xl border border-border/75 bg-gradient-to-b from-background to-muted/55 shadow-[0_8px_22px_-8px_rgba(10,107,83,0.18),inset_0_1px_0_rgba(255,255,255,0.8)]">
                  <img
                    src={
                      allClearImgFallback
                        ? "/icons/home/myWork.webp"
                        : "/visuals/all-clear.webp"
                    }
                    onError={() => {
                      if (!allClearImgFallback) setAllClearImgFallback(true);
                    }}
                    alt=""
                    aria-hidden
                    draggable={false}
                    className="h-14 w-14 object-contain drop-shadow-sm"
                  />
                </div>
                <p className="text-sm font-extrabold text-foreground">
                  {!totalIsExact
                    ? "لا صفوف في الدفعة المحملة"
                    : hasFilters
                      ? "لا قرارات مطابقة للفلاتر"
                      : "لا قرارات معلّقة"}
                </p>
                <p className="mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
                  {inbox.data?.scanPage &&
                  !inbox.data.hasMore &&
                  !inbox.data.failedSources.length
                    ? "انتهت قراءة هذا المصدر. ارجع إلى بداية الصندوق لتحديث جميع الطلبات."
                    : !totalIsExact
                      ? "تابع المصادر الموضحة أعلاه أو غيّر الفرع والنوع للوصول إلى الطلبات الأخرى."
                      : hasFilters
                        ? "أزِل فلتراً أو وسّعه لترى بقية القرارات المتاحة."
                        : gatedKinds === 0
                          ? "دورك لا يملك بوّابة اعتمادٍ على أيّ نوعٍ موصول بالصندوق."
                          : "لا شيء ينتظر قرارك الآن في الأنواع التي تملك بوّابتها."}
                </p>
                {hasFilters && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={clearDecisionFilters}
                    className="mt-3.5 h-8 rounded-lg text-xs font-bold"
                  >
                    <RotateCcw aria-hidden className="me-1.5 size-3.5" />
                    عرض كل القرارات
                  </Button>
                )}
              </CardContent>
            </Card>
          )}

          {decided.map(({ row, result }) => (
            <DecisionRow
              key={`decided-${rowKey(row)}`}
              row={row}
              initialResult={result}
              onDismiss={() =>
                setDecided((list) =>
                  list.filter((d) => rowKey(d.row) !== rowKey(row)),
                )
              }
            />
          ))}
          {rows.map((row) => (
            <DecisionRow
              key={rowKey(row)}
              row={row}
              onDecided={(result) => {
                setDecided((list) => [
                  { row, result },
                  ...list.filter((d) => rowKey(d.row) !== rowKey(row)),
                ]);
                void inbox.refetch();
              }}
            />
          ))}
          {loadedCapped && (
            <div className="flex flex-wrap items-center justify-center gap-2 text-2xs text-muted-foreground">
              <span>صفحة {pageNumber} · {inbox.data?.rows?.length ?? 0} طلب · {totalIsExact ? total : `عدد لا يقل عن ${total}`} في نافذة القراءة الحالية</span>
              <Button size="sm" variant="outline" disabled={pageHistory.length === 0 || inbox.isFetching} onClick={() => {
                setPageCursor(pageHistory.at(-1)); setPageHistory(history => history.slice(0, -1)); setPageNumber(number => number - 1);
              }}>السابق</Button>
              <Button size="sm" variant="outline" disabled={!inbox.data?.nextPageCursor || inbox.isFetching} onClick={() => {
                if (!inbox.data?.nextPageCursor) return;
                setPageHistory(history => [...history, pageCursor].slice(-20));
                setPageCursor(inbox.data.nextPageCursor); setPageNumber(number => number + 1);
              }}>التالي</Button>
            </div>
          )}
        </section>
      )}

      {updatesActive && (
        <section
          id="my-work-panel-updates"
          role="tabpanel"
          aria-labelledby="my-work-tab-updates"
          className="grid items-start gap-4 lg:grid-cols-2"
        >
          <Card
            id="announcements"
            ref={announcementsRef}
            tabIndex={-1}
            className="gap-0 py-0 scroll-mt-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <CardContent className="py-4">
              <h2 className="mb-3 flex flex-wrap items-center gap-2 text-sm font-extrabold">
                <Megaphone aria-hidden className="size-4" /> الإعلانات
                {unreadAnnouncements > 0 && (
                  <span className="rounded-full bg-[var(--sem-info-bg)] px-2 py-0.5 text-2xs font-extrabold text-[var(--sem-info)]">
                    {unreadAnnouncements} غير مقروء
                  </span>
                )}
              </h2>
              {announcementState === "loading" && (
                <p className="py-6 text-center text-2xs text-muted-foreground">
                  {ACTION_LABELS.loading}
                </p>
              )}
              {announcementState === "error" && (
                <div className="py-6 text-center text-2xs text-[var(--sem-danger)]">
                  <p>تعذّر تحميل الإعلانات: {errMsg(announcements.error)}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-2"
                    onClick={() => void announcements.refetch()}
                  >
                    {ACTION_LABELS.retry}
                  </Button>
                </div>
              )}
              {announcementState === "empty" && (
                <p className="py-6 text-center text-2xs text-muted-foreground">
                  لا توجد إعلانات موجهة إليك
                </p>
              )}
              {announcementState === "ready" && (
                <ul className="space-y-2">
                  {announcementRows.map((announcement) => (
                    <li key={announcement.id} className="rounded-md border p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-xs font-bold">
                            {announcement.title}
                          </p>
                          <p className="mt-1 whitespace-pre-wrap text-2xs leading-relaxed text-muted-foreground">
                            {announcement.body}
                          </p>
                          <p className="mt-1 text-2xs text-muted-foreground">
                            {fmtDateTime(announcement.createdAt)}
                            {announcement.expiresAt
                              ? ` · ينتهي ${fmtDateTime(announcement.expiresAt)}`
                              : ""}
                          </p>
                        </div>
                        {!announcement.readAt && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              markAnnouncementRead.mutate({
                                id: announcement.id,
                              })
                            }
                          >
                            تعيين كمقروء
                          </Button>
                        )}
                      </div>
                      {announcement.requiresAck &&
                        !announcement.acknowledgedAt && (
                          <Button
                            size="sm"
                            className="mt-2"
                            disabled={acknowledgeAnnouncement.isPending}
                            onClick={() =>
                              acknowledgeAnnouncement.mutate({
                                id: announcement.id,
                              })
                            }
                          >
                            {acknowledgeAnnouncement.isPending
                              ? ACTION_LABELS.processing
                              : "أقرّ بالاطلاع"}
                          </Button>
                        )}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card className="gap-0 py-0">
            <CardContent className="py-4">
              <h2 className="mb-3 flex flex-wrap items-center gap-2 text-sm font-extrabold">
                <Bell aria-hidden className="size-4" /> آخر الإشعارات
                {unread > 0 && (
                  <span className="rounded-full bg-[var(--sem-info-bg)] px-2 py-0.5 text-2xs font-extrabold text-[var(--sem-info)]">
                    {unread} غير مقروء
                  </span>
                )}
                <button
                  type="button"
                  aria-pressed={unreadOnly}
                  onClick={() => setUnreadOnly((value) => !value)}
                  className={`ms-auto rounded-full border px-2 py-0.5 text-2xs font-bold transition-colors ${
                    unreadOnly
                      ? "border-transparent bg-primary text-primary-foreground"
                      : "hover:bg-muted"
                  }`}
                >
                  غير المقروء فقط
                </button>
              </h2>
              <p className="mb-3 rounded-md bg-muted/50 p-2 text-2xs leading-relaxed text-muted-foreground">
                سجلُّ ما وصلك — وقد يكون بعضُه نُفِّذ من شخصٍ آخر. الطابور
                الفعليّ في تبويب «قرارات».
              </p>
              {notificationState === "loading" && (
                <p className="py-6 text-center text-2xs text-muted-foreground">
                  {ACTION_LABELS.loading}
                </p>
              )}
              {notificationState === "error" && (
                <div className="py-6 text-center text-2xs text-[var(--sem-danger)]">
                  <p>تعذّر تحميل الإشعارات: {errMsg(notifications.error)}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-2"
                    onClick={() => void notifications.refetch()}
                  >
                    {ACTION_LABELS.retry}
                  </Button>
                </div>
              )}
              {notificationState === "empty" && (
                <p className="py-6 text-center text-2xs text-muted-foreground">
                  {unreadOnly ? "لا توجد إشعارات غير مقروءة" : "لا إشعارات"}
                </p>
              )}
              {notificationState === "ready" && (
                <ul className="space-y-2">
                  {notes.map((notification) => {
                    const body = (
                      <div className="flex items-start gap-2">
                        {notification.requiresAction ? (
                          <AlertCircle
                            aria-hidden
                            className="mt-0.5 size-3.5 shrink-0 text-[var(--sem-warn)]"
                          />
                        ) : (
                          <Bell
                            aria-hidden
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                          />
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-bold">
                            {notification.title}
                          </p>
                          {notification.body && (
                            <p className="mt-0.5 text-2xs text-muted-foreground">
                              {notification.body}
                            </p>
                          )}
                          <p className="mt-0.5 text-2xs text-muted-foreground">
                            {fmtDateTime(notification.createdAt)}
                          </p>
                        </div>
                        {notification.route && (
                          <ExternalLink
                            aria-hidden
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                          />
                        )}
                      </div>
                    );
                    if (!notification.route) {
                      return (
                        <li
                          key={notification.id}
                          className="rounded-md border p-2"
                        >
                          {body}
                        </li>
                      );
                    }
                    return (
                      <li key={notification.id}>
                        <Link
                          href={notification.route}
                          className="block min-h-11 rounded-md border p-2 transition-colors hover:bg-muted/50"
                          onClick={() => {
                            if (!notification.readAt)
                              markRead.mutate({ id: notification.id });
                          }}
                        >
                          {body}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>
        </section>
      )}
    </div>
  );
}
