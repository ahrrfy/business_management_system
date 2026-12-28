import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isDisconnected, useConnectivity } from "@/lib/offline/connectivity";
import {
  getCachedOfflinePermSnapshotSync,
  getOfflineUnlockedProfile,
  isOfflineUnlocked,
  readCrossTabSessionEpoch,
  resolveOfflinePermSnapshot,
  subscribeOfflineUnlock,
} from "@/lib/offline/pinLock";
import { setActiveOfflineCaptureGrant } from "@/lib/offline/outbox";
import { setMeta } from "@/lib/offline/db";
import { digitalWorkspaceScopes, loadFinancialIntent } from "@/lib/persistedFinancialIntent";
import { Link, useLocation, useSearch } from "wouter";
import {
  Building2,
  CalendarClock,
  Check,
  Home,
  Loader2,
  Lock,
  Palette,
  Printer,
  ReceiptText,
  ShoppingCart,
} from "lucide-react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import {
  buildPosModeUrl,
  isEmbeddedReservationsWorkspace,
  isPosRouteAccessDenied,
  readPosMode,
} from "@/lib/posRoute";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { type PermissionMap, type RoleKey } from "@shared/permissions";
import { canSeeGate } from "@/lib/navVisibility";
import { type Mode, canSeeMode } from "./pos/posModeGates";
import { ACTION_LABELS } from "@shared/actionLabels";
import { QuranHeaderButton } from "@/components/quran/QuranHeaderButton";
import { StoreOrderAutoPrintQuickToggle } from "@/components/store-admin/GlobalStoreOrderAutoPrint";
import { AppSelect } from "@/components/ui/AppSelect";
import { canUserCrossBranches } from "@/components/form/ScopedBranchSelect";
import { receptionOperationAllowed } from "@/lib/receptionOperationAccess";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import { usePOSPrinter } from "@/components/pos/usePOSPrinter";
import { isWebUsbSupported, printShiftOpen } from "@/lib/printing/print";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { notify, notifyPrintFailure } from "@/lib/notify";

/**
 * نقطة البيع المُوحَّدة — Shell واحد لـ٣ أوضاع: تجزئة / خدمات طباعة / استقبال.
 *
 * المرحلة الأولى من شريحة pos-unification (٢٣/٦/٢٦):
 * - URL واحد `/pos` + ?mode=RETAIL|PRINT_SERVICES|RECEPTION
 * - Tab bar علوي مَوحَّد للتَبديل (Ctrl+1/2/3 اختصارات)
 * - بَند تَنقّل واحد بدل ثلاثة في AppLayout
 * - إعادة توجيه المسارات القديمة `/print-pos` و`/work-orders/reception`
 * - الصفحات الداخلية (POS/PrintPOS/Reception) تَبقى كَما هي ⇒ صفر مَخاطر تَراجع وظيفي
 */

const POS = lazyWithRetry(() => import("@/pages/POS"));
const PrintPOS = lazyWithRetry(() => import("@/pages/PrintPOS"));
const Reception = lazyWithRetry(() => import("@/pages/Reception"));
const ReservationsWorkspace = lazyWithRetry(() =>
  import("@/pages/ReservationsHub").then((m) => ({ default: () => <m.default embedded /> })),
);
const RESERVATION_READ_ROLES = ["admin", "manager", "accountant", "cashier", "warehouse", "sales_rep", "auditor"] as const;

const MODES: {
  v: Mode;
  label: string;
  subtitle: string;
  Icon: typeof ShoppingCart;
  activeCls: string;
}[] = [
  {
    v: "RETAIL",
    label: "تجزئة",
    subtitle: "كاشير القرطاسية والمبيعات",
    Icon: ShoppingCart,
    activeCls:
      "bg-background text-[#0A6B53] shadow-xs ring-1 ring-[#0A6B53]/30 dark:text-[#34D399]",
  },
  {
    v: "PRINT_SERVICES",
    label: "خدمات طباعة",
    subtitle: "نسخ • تجليد • طباعة فورية",
    Icon: Printer,
    activeCls:
      "bg-background text-[var(--sem-info)] shadow-xs ring-1 ring-[var(--sem-info)]/30",
  },
  {
    v: "RECEPTION",
    label: "خدمة العملاء",
    subtitle: "بيع • طلبات • حجوزات",
    Icon: Palette,
    activeCls:
      "bg-background text-[var(--sem-info)] shadow-xs ring-1 ring-[var(--sem-info)]/30",
  },
];

const STATION_SHIFT_META: Record<
  Mode,
  {
    badge: string;
    description: string;
    balanceLabel: string;
    departmentName?: string;
    cashierFallback: string;
    showInvoicesInHeader: boolean;
    usesUrlBranch: boolean;
  }
> = {
  RETAIL: {
    badge: "كاشير التجزئة",
    description: "أدخل الرصيد الافتتاحي لدرج الكاشير لبدء البيع المباشر بالباركود وطباعة الإيصالات.",
    balanceLabel: "الرصيد الافتتاحي لدرج الكاشير (د.ع)",
    cashierFallback: "كاشير",
    showInvoicesInHeader: true,
    usesUrlBranch: false,
  },
  PRINT_SERVICES: {
    badge: "خدمات الطباعة",
    description: "أدخل الرصيد الافتتاحي لدرج خدمات الطباعة والنسخ والتجليد الفوري.",
    balanceLabel: "الرصيد الافتتاحي لدرج الكاشير (د.ع)",
    departmentName: "خدمات طباعة",
    cashierFallback: "كاشير",
    showInvoicesInHeader: true,
    usesUrlBranch: false,
  },
  RECEPTION: {
    badge: "خدمة العملاء",
    description: "أدخل المبلغ الموجود في درج النقدية لبدء استقبال العملاء والأوامر وتسليم الطلبات.",
    balanceLabel: "الرصيد الافتتاحي لدرج الكاشير (د.ع)",
    cashierFallback: "موظف الخدمة",
    showInvoicesInHeader: false,
    usesUrlBranch: true,
  },
};

export default function PointOfSale() {
  const [, navigate] = useLocation();
  const search = useSearch();
  const requestedMode = useMemo(() => readPosMode(search), [search]);
  const invalidMode = requestedMode == null;
  const activeMode: Mode = requestedMode ?? "RETAIL";
  const reservationsWorkspace = useMemo(
    () => new URLSearchParams(search).get("workspace") === "reservations",
    [search],
  );

  const connState = useConnectivity();
  const offline =
    isDisconnected(connState) ||
    (typeof navigator !== "undefined" && !navigator.onLine);
  const offlineUnlocked = useSyncExternalStore(
    subscribeOfflineUnlock,
    isOfflineUnlocked,
    isOfflineUnlocked,
  );
  const me = trpc.auth.me.useQuery(undefined, {
    enabled: !(offline && offlineUnlocked),
    retry: offline ? false : undefined,
  });
  const offlineProfile =
    !me.data && offline && offlineUnlocked ? getOfflineUnlockedProfile() : null;
  const offlinePermSnap = useSyncExternalStore(
    subscribeOfflineUnlock,
    () => getCachedOfflinePermSnapshotSync(offlineProfile?.userId ?? null),
    () => getCachedOfflinePermSnapshotSync(offlineProfile?.userId ?? null),
  );
  useEffect(() => {
    if (offlineProfile?.userId && !offlinePermSnap) {
      void resolveOfflinePermSnapshot(offlineProfile.userId).catch(() => null);
    }
  }, [offlineProfile?.userId, offlinePermSnap]);
  const myRole = (
    me.data
      ? (me.data.isOwner ? "admin" : me.data.role)
      : (offlineProfile && activeMode === "RETAIL" && offlinePermSnap?.canCreateRetailSale
          ? offlinePermSnap.role
          : undefined)
  ) as RoleKey | undefined;
  const myPerms = (
    me.data
      ? (me.data.isOwner ? null : (me.data.permissionsOverride ?? null))
      : (offlinePermSnap?.isOwner ? null : (offlinePermSnap?.permissionsOverride ?? null))
  ) as PermissionMap | null;
  const myOperationPolicy = me.data
    ? (me.data.operationPolicyEnabled && !me.data.isOwner
        ? me.data.resolvedOperationPolicy
        : null)
    : (offlinePermSnap?.operationPolicyEnabled && !offlinePermSnap.isOwner
        ? offlinePermSnap.resolvedOperationPolicy
        : null);
  const meLoading = me.isLoading && !offlineProfile;

  const visibleModes = useMemo(
    () => (meLoading ? [] : MODES.filter((m) => canSeeMode(m.v, myRole, myPerms, myOperationPolicy))),
    [meLoading, myRole, myPerms, myOperationPolicy],
  );
  const activeModeMeta = MODES.find((m) => m.v === activeMode);
  const stationMeta = STATION_SHIFT_META[activeMode];
  const canReadReservations = !meLoading && canSeeGate(
    {
      roles: [...RESERVATION_READ_ROLES],
      module: "reservations",
      level: "READ",
    },
    myRole ?? "user",
    myPerms,
    myOperationPolicy,
  );
  const canSeeActiveMode =
    activeModeMeta != null && canSeeMode(activeModeMeta.v, myRole, myPerms, myOperationPolicy);
  const canSeeReception = canSeeMode("RECEPTION", myRole, myPerms, myOperationPolicy);
  const embeddedReservations = isEmbeddedReservationsWorkspace(
    reservationsWorkspace,
    canSeeReception,
  );
  const accessDenied = !meLoading && isPosRouteAccessDenied({
    invalidMode,
    reservationsWorkspace,
    canReadReservations,
    canSeeReception,
    canSeeActiveMode,
  });

  const setMode = useCallback((next: Mode) => {
    if (next === activeMode && !reservationsWorkspace) return;
    if (meLoading) return;
    const meta = MODES.find((m) => m.v === next);
    if (!meta || !canSeeMode(meta.v, myRole, myPerms, myOperationPolicy)) return;
    const url = buildPosModeUrl(
      {
        search,
        hash: typeof window === "undefined" ? "" : window.location.hash,
      },
      next,
    );
    navigate(url, { replace: true });
  }, [activeMode, meLoading, myOperationPolicy, myPerms, myRole, navigate, reservationsWorkspace, search]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (meLoading) return;
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const idx = e.key === "1" ? 0 : e.key === "2" ? 1 : e.key === "3" ? 2 : -1;
      if (idx < 0) return;
      const target = MODES[idx];
      if (!canSeeMode(target.v, myRole, myPerms, myOperationPolicy)) return;
      e.preventDefault();
      setMode(target.v);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [meLoading, myRole, myPerms, myOperationPolicy, setMode]);

  useEffect(() => {
    if (meLoading || !accessDenied || visibleModes.length === 0) return;
    const first = visibleModes[0];
    navigate(
      buildPosModeUrl(
        {
          search,
          hash: typeof window === "undefined" ? "" : window.location.hash,
        },
        first.v,
      ),
      { replace: true },
    );
  }, [meLoading, accessDenied, visibleModes, navigate, search]);

  // ── بوابة فتح الوردية الموحّدة بنمط macOS (بلا رابط رجوع مكرر في البطاقة) ──
  const utils = trpc.useUtils();
  const canCrossBranches = canUserCrossBranches(me.data);
  const canReadBranches =
    !stationMeta.usesUrlBranch || receptionOperationAllowed(me.data, "branches.list");
  const branchesQ = trpc.branches.list.useQuery(undefined, {
    enabled: !offline && me.data != null && !meLoading && !accessDenied && canReadBranches,
    staleTime: 60_000,
  });

  const urlBranchId = useMemo(() => {
    const raw = Number(new URLSearchParams(search).get("branchId"));
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }, [search]);
  const [pickedBranch, setPickedBranch] = useState<number | null>(null);
  const assignedBranchId = me.data?.branchId != null ? Number(me.data.branchId) : null;
  const effectiveBranchId =
    assignedBranchId ??
    pickedBranch ??
    (canCrossBranches && urlBranchId != null ? urlBranchId : null) ??
    (!stationMeta.usesUrlBranch && (branchesQ.data?.length ?? 0) === 1
      ? Number(branchesQ.data![0].id)
      : null);

  const [hasPendingRetailDigitalIntent, setHasPendingRetailDigitalIntent] = useState(false);
  useEffect(() => {
    if (activeMode !== "RETAIL" || !me.data?.id || !effectiveBranchId) {
      setHasPendingRetailDigitalIntent(false);
      return;
    }
    let cancelled = false;
    void digitalWorkspaceScopes({
      companyId: me.data.companyId ?? null,
      userId: me.data.id,
      branchId: effectiveBranchId,
      operation: "DIGITAL_POS",
      target: "workspace",
    })
      .then((scopes) => {
        if (!cancelled) {
          setHasPendingRetailDigitalIntent(
            scopes.some((scope) => loadFinancialIntent(scope) != null),
          );
        }
      })
      .catch(() => {
        if (!cancelled) setHasPendingRetailDigitalIntent(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeMode, effectiveBranchId, me.data?.companyId, me.data?.id]);

  // عند غياب فرع مسند لحساب إداري متعدد الفروع على RETAIL/PRINT_SERVICES نترك المحطة الداخلية
  // تدير اختيار الفرع المحلي لديها؛ أما المستخدم المسند لفرع (أو الاستقبال الرابط بالـURL) فيمر من البوابة الموحدة.
  const canSynchronizeBranchWithStation =
    assignedBranchId != null ||
    stationMeta.usesUrlBranch ||
    !canCrossBranches ||
    (branchesQ.data != null && branchesQ.data.length <= 1);

  const canQueryStationShift =
    !offline &&
    !meLoading &&
    !accessDenied &&
    !embeddedReservations &&
    !hasPendingRetailDigitalIntent &&
    me.data != null &&
    canSynchronizeBranchWithStation &&
    effectiveBranchId != null &&
    effectiveBranchId > 0 &&
    (!stationMeta.usesUrlBranch || receptionOperationAllowed(me.data, "shifts.current"));

  const shiftQ = trpc.shifts.current.useQuery(
    { branchId: effectiveBranchId ?? -1, shiftType: activeMode },
    {
      enabled: canQueryStationShift,
      refetchOnWindowFocus: !offline,
    },
  );

  const shouldRenderUnifiedShiftGate =
    !offline &&
    !meLoading &&
    !accessDenied &&
    !embeddedReservations &&
    !hasPendingRetailDigitalIntent &&
    me.data != null &&
    canSynchronizeBranchWithStation &&
    (effectiveBranchId == null ||
      ((!stationMeta.usesUrlBranch || receptionOperationAllowed(me.data, "shifts.current")) &&
        !shiftQ.isError &&
        !shiftQ.data));

  const roleSummary = me.data?.customRoleLabel
    ? `الدور: ${me.data.customRoleLabel}`
    : me.data &&
        Object.keys((me.data.permissionsOverride as Record<string, string> | null) ?? {}).length > 0
      ? "صلاحيات مخصّصة"
      : null;

  return (
    <div className="pos-workspace flex h-dvh flex-col overflow-hidden bg-background" dir="rtl" data-pos-mode={activeMode}>
      {/* شريط الأوضاع العلوي — مصمّم ليتسع بوضوح تام على شاشات الكاشير اللمسية 15 بوصة (1024×768) دون قصّ أو تداخل */}
      <div className="pos-modebar flex flex-shrink-0 items-center gap-1.5 border-b border-border/80 bg-card/95 px-2 py-1 backdrop-blur-sm">
        <div
          className="inline-flex max-w-full shrink-0 flex-nowrap items-center gap-0.5 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-0.5 shadow-[var(--macos-trough-shadow)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
          aria-label="أوضاع نقطة البيع"
        >
          {visibleModes.map((m) => {
            const active = m.v === activeMode && !reservationsWorkspace;
            return (
              <button
                key={m.v}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setMode(m.v)}
                className={cn(
                  "inline-flex min-h-[38px] items-center gap-1.5 rounded-lg px-2.5 text-xs font-extrabold transition-all whitespace-nowrap",
                  active
                    ? m.activeCls
                    : "text-muted-foreground hover:bg-background/50 hover:text-foreground",
                )}
                title={`${m.label} — ${m.subtitle} (Ctrl+${MODES.indexOf(m) + 1})`}
              >
                <m.Icon aria-hidden className="size-3.5 shrink-0" />
                <span>{m.label}</span>
              </button>
            );
          })}
          {reservationsWorkspace && (
            <span className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary/12 px-2.5 text-xs font-extrabold text-primary whitespace-nowrap">
              <CalendarClock aria-hidden className="size-3.5 shrink-0" />
              حجوزات خدمة العملاء
            </span>
          )}
        </div>

        <div className="pos-modebar-meta ms-auto flex min-w-0 items-center gap-1.5">
          {me.data?.name && (
            <div
              className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border/60 bg-muted/35 px-2 py-1"
              title={roleSummary ? `المستخدم: ${me.data.name} — ${roleSummary}` : `المستخدم: ${me.data.name}`}
            >
              <span className="grid size-5 shrink-0 place-items-center rounded-full bg-[#0A6B53]/15 text-2xs font-black text-[#0A6B53] dark:text-[#34D399]">
                {me.data.name[0] ?? "م"}
              </span>
              <span className="hidden max-w-[140px] truncate text-xs font-extrabold text-foreground 2xl:block">
                {me.data.name}
              </span>
              {roleSummary && (
                <span className="hidden border-s border-border/80 ps-1.5 text-2xs font-medium text-muted-foreground 2xl:inline">
                  {roleSummary}
                </span>
              )}
            </div>
          )}

          {/* مقبس إجراءات الوردية — مرن بدون قصّ لأزرار الملاحة على عرض 1024px */}
          <div
            id="pos-header-actions"
            className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          />
          <StoreOrderAutoPrintQuickToggle user={me.data} />
          <QuranHeaderButton />
          {stationMeta.showInvoicesInHeader && visibleModes.some((mode) => mode.v === "RETAIL") && (
            <Link
              href="/invoices"
              className="inline-flex h-[var(--ui-control)] shrink-0 items-center gap-1.5 rounded-lg border border-border/75 bg-muted/40 px-2 text-xs font-bold text-foreground transition-colors hover:bg-muted whitespace-nowrap xl:px-2.5"
              title="عرض الفواتير المباعة وإعادة طباعتها"
              aria-label="الفواتير"
            >
              <ReceiptText aria-hidden className="size-3.5 shrink-0" />
              <span className="hidden xl:inline">الفواتير</span>
            </Link>
          )}
          <Link
            href="/"
            className="inline-flex h-[var(--ui-control)] shrink-0 items-center gap-1.5 rounded-lg border border-border/75 bg-muted/40 px-2 text-xs font-bold text-foreground transition-colors hover:bg-muted whitespace-nowrap xl:px-2.5"
            title="العودة إلى الرئيسية"
            aria-label="الرئيسية"
          >
            <Home aria-hidden className="size-3.5 shrink-0" />
            <span className="hidden xl:inline">الرئيسية</span>
          </Link>
        </div>
      </div>

      {/* محتوى الوَضع النشط — h-0 + flex-1 لمَنع تَجاوز height */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {meLoading ? (
          <div className="grid h-full place-items-center text-muted-foreground">
            {ACTION_LABELS.verifyingPermissions}
          </div>
        ) : accessDenied ? (
          <Forbidden mode={activeMode} />
        ) : shouldRenderUnifiedShiftGate ? (
          <PosShiftStationGate
            mode={activeMode}
            user={me.data!}
            branches={branchesQ.data ?? []}
            branchesLoading={branchesQ.isLoading}
            assignedBranchId={assignedBranchId}
            effectiveBranchId={effectiveBranchId}
            canCrossBranches={canCrossBranches}
            canReadBranches={canReadBranches}
            shiftLoading={canQueryStationShift && shiftQ.isLoading}
            onPickBranch={(nextBranchId) => {
              setPickedBranch(nextBranchId);
              if (stationMeta.usesUrlBranch) {
                const params = new URLSearchParams(search);
                if (nextBranchId != null) params.set("branchId", String(nextBranchId));
                else params.delete("branchId");
                const qs = params.toString();
                navigate(qs ? `/pos?${qs}` : "/pos", { replace: true });
              }
            }}
            onShiftOpened={async (openedBranchId) => {
              await utils.shifts.current.invalidate({
                branchId: openedBranchId,
                shiftType: activeMode,
              });
              await shiftQ.refetch();
            }}
          />
        ) : (
          <Suspense
            fallback={
              <div className="grid h-full place-items-center text-muted-foreground">
                جارٍ تحميل وَضع {activeModeMeta?.label}…
              </div>
            }
          >
            {embeddedReservations ? (
              <ReservationsWorkspace />
            ) : (
              <>
                {activeMode === "RETAIL" && <POS />}
                {activeMode === "PRINT_SERVICES" && <PrintPOS />}
                {activeMode === "RECEPTION" && <Reception />}
              </>
            )}
          </Suspense>
        )}
      </div>
    </div>
  );
}

function PosShiftStationGate({
  mode,
  user,
  branches,
  branchesLoading,
  assignedBranchId,
  effectiveBranchId,
  canCrossBranches,
  canReadBranches,
  shiftLoading,
  onPickBranch,
  onShiftOpened,
}: {
  mode: Mode;
  user: NonNullable<RouterOutputs["auth"]["me"]>;
  branches: Array<{ id: number; name: string }>;
  branchesLoading: boolean;
  assignedBranchId: number | null;
  effectiveBranchId: number | null;
  canCrossBranches: boolean;
  canReadBranches: boolean;
  shiftLoading: boolean;
  onPickBranch: (branchId: number | null) => void;
  onShiftOpened: (branchId: number) => Promise<void>;
}) {
  const meta = STATION_SHIFT_META[mode];
  const [opening, setOpening] = useState("0");
  const [stationIconFallback, setStationIconFallback] = useState(false);
  const { printerReady, bridge, connectPrinter } = usePOSPrinter();
  const requestStartedEpochRef = useRef<number>(readCrossTabSessionEpoch());

  useEffect(() => {
    setOpening("0");
  }, [mode]);

  const activeBranchName = useMemo(() => {
    if (effectiveBranchId == null) return null;
    return (
      branches.find((b) => Number(b.id) === effectiveBranchId)?.name ??
      `فرع #${effectiveBranchId}`
    );
  }, [branches, effectiveBranchId]);

  const canOpenShiftPermission = meta.usesUrlBranch
    ? receptionOperationAllowed(user, "shifts.open")
    : canLifecycleOperation(user, "shifts.open", true);
  const unassignedBlocked = assignedBranchId == null && !canCrossBranches;
  const needsBranchSelection =
    assignedBranchId == null && canCrossBranches && effectiveBranchId == null;

  const openShiftM = trpc.shifts.open.useMutation({
    onSuccess: async (res) => {
      if (effectiveBranchId == null) {
        releaseReservedPrintWindow();
        return;
      }
      if (res.offlineCaptureGrant) {
        await setActiveOfflineCaptureGrant(res.offlineCaptureGrant, {
          expectedSessionEpoch: requestStartedEpochRef.current,
          expectedUserId: user.id ?? null,
        });
      }
      void setMeta(
        "lastOpenShift",
        JSON.stringify({ id: res.shiftId, branchId: effectiveBranchId }),
      );
      try {
        await onShiftOpened(effectiveBranchId);
      } catch {
        // استمرار الطباعة حتى لو أُعيد التحميل بالتوازي
      }
      void printShiftOpen({
        shiftId: res.shiftId,
        openingBalance: Number(opening || 0),
        cashierName: user.name ?? meta.cashierFallback,
        branchName: activeBranchName ?? `فرع #${effectiveBranchId}`,
        openedAt: new Date(),
        ...(meta.departmentName ? { departmentName: meta.departmentName } : {}),
      })
        .catch(notifyPrintFailure)
        .finally(() => releaseReservedPrintWindow());
    },
    onError: (err) => {
      releaseReservedPrintWindow();
      notify.err(err);
    },
  });

  if (shiftLoading) {
    return (
      <div className="grid h-full place-items-center text-muted-foreground">
        <div className="flex items-center gap-2 text-sm font-bold">
          <Loader2 aria-hidden className="size-4 animate-spin text-[#0A6B53]" />
          <span>{ACTION_LABELS.loading}</span>
        </div>
      </div>
    );
  }

  const submitDisabled =
    openShiftM.isPending ||
    unassignedBlocked ||
    needsBranchSelection ||
    effectiveBranchId == null ||
    !canOpenShiftPermission;

  const handleOpenShift = () => {
    if (submitDisabled || effectiveBranchId == null) return;
    requestStartedEpochRef.current = readCrossTabSessionEpoch();
    reservePrintWindow();
    openShiftM.mutate({
      branchId: effectiveBranchId,
      openingBalance: opening.trim() || "0",
      shiftType: mode,
    });
  };

  return (
    <div
      className="grid h-full place-items-center overflow-y-auto bg-[radial-gradient(ellipse_at_top,rgba(10,107,83,0.08),transparent_62%)] p-4"
      dir="rtl"
    >
      <div className="relative w-full max-w-[432px] overflow-hidden rounded-3xl border border-border/80 bg-card/95 p-6 shadow-[0_22px_54px_-18px_rgba(15,23,42,0.18),0_4px_14px_-4px_rgba(15,23,42,0.06)] backdrop-blur-md sm:p-7">
        {/* شريط الهوية الزمردي والذهبي لمكتبة ومطبعة العربية */}
        <span
          aria-hidden
          className="absolute inset-x-0 top-0 h-1 bg-gradient-to-l from-[#0A6B53] via-[#0E8A6B] to-[#C8940A]"
        />

        {/* رأس بطاقة محطة العمل بنمط Apple/macOS مع كبسولة الأيقونة الزجاجية ثلاثية الأبعاد */}
        <div className="mb-5 flex items-center gap-4">
          <div className="grid size-16 shrink-0 place-items-center rounded-2xl border border-white/70 bg-gradient-to-b from-background/95 to-muted/65 shadow-[0_10px_24px_-8px_rgba(10,107,83,0.28),inset_0_1px_0_rgba(255,255,255,0.85)] dark:border-white/10">
            <img
              src={
                stationIconFallback
                  ? "/icons/home/pos.webp"
                  : "/visuals/shift-station.webp"
              }
              onError={() => {
                if (!stationIconFallback) setStationIconFallback(true);
              }}
              alt=""
              aria-hidden
              draggable={false}
              className="h-11 w-11 object-contain drop-shadow-sm"
            />
          </div>

          <div className="min-w-0 flex-1">
            <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center rounded-full border border-[#0A6B53]/25 bg-[#0A6B53]/10 px-2.5 py-0.5 text-2xs font-extrabold text-[#0A6B53] dark:text-[#34D399]">
                {meta.badge}
              </span>
              {activeBranchName && (
                <span className="inline-flex items-center gap-1 rounded-full border border-border/75 bg-muted/55 px-2.5 py-0.5 text-2xs font-bold text-muted-foreground">
                  <Building2 aria-hidden className="size-3 shrink-0" />
                  <span className="truncate max-w-[145px]">{activeBranchName}</span>
                </span>
              )}
            </div>
            <h2 className="text-xl font-black tracking-tight text-foreground">
              افتح وردية للبدء
            </h2>
          </div>
        </div>

        <p className="mb-5 text-xs leading-relaxed text-muted-foreground">
          {meta.description}
        </p>

        {/* اختيار الفرع للحسابات الإدارية غير المسندة لفرع ثابت */}
        {assignedBranchId == null && (
          <div className="mb-4">
            {canCrossBranches && canReadBranches ? (
              <div className="space-y-1.5">
                <label className="block text-xs font-extrabold text-foreground">
                  فرع التشغيل
                </label>
                <AppSelect
                  aria-label="فرع الوردية"
                  disabled={branchesLoading}
                  value={effectiveBranchId == null ? "" : String(effectiveBranchId)}
                  onValueChange={(val) => onPickBranch(val ? Number(val) : null)}
                  className="h-11 rounded-xl bg-muted/35 text-sm font-bold"
                >
                  <option value="">— اختر الفرع —</option>
                  {branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </AppSelect>
              </div>
            ) : (
              <div
                role="alert"
                className="rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-xs font-bold leading-relaxed text-[var(--sem-warn)]"
              >
                لم يُسنَد فرع صالح إلى حسابك. راجع مدير النظام لتحديد فرعك قبل بدء الوردية.
              </div>
            )}
          </div>
        )}

        {/* حقل الرصيد الافتتاحي لدرج الكاشير */}
        <div className="mb-4">
          <label
            htmlFor="pos-shift-opening-balance"
            className="mb-1.5 block text-xs font-extrabold text-foreground"
          >
            {meta.balanceLabel}
          </label>
          <div className="relative flex items-center">
            <input
              id="pos-shift-opening-balance"
              dir="ltr"
              type="text"
              inputMode="decimal"
              value={opening}
              onChange={(e) =>
                setOpening(e.target.value.replace(/[^0-9.]/g, ""))
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleOpenShift();
                }
              }}
              disabled={unassignedBlocked}
              className="h-12 w-full rounded-xl border border-input bg-muted/35 pl-14 pr-4 text-right text-xl font-black tabular-nums text-foreground shadow-inner transition-all focus:border-[#0A6B53] focus:bg-background focus:outline-none focus:ring-4 focus:ring-[#0A6B53]/15 disabled:opacity-50"
            />
            <span className="pointer-events-none absolute left-3 select-none rounded-md bg-muted px-2 py-0.5 text-2xs font-extrabold text-muted-foreground">
              د.ع
            </span>
          </div>
        </div>

        {/* زر ربط الطابعة الحرارية قبل فتح الوردية لطباعة إيصال الافتتاح صامتاً */}
        {isWebUsbSupported() && !bridge.enabled && (
          <button
            type="button"
            onClick={() => void connectPrinter()}
            title={
              printerReady
                ? "الطابعة الحرارية مربوطة — اضغط لتبديلها"
                : "اربط طابعة حرارية كي يُطبع إيصال فتح الوردية عليها مباشرة"
            }
            className={cn(
              "mb-3.5 flex h-10 w-full items-center justify-center gap-2 rounded-xl border text-xs font-extrabold transition-all active:scale-[0.99]",
              printerReady
                ? "border-[var(--sem-pos)]/45 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]"
                : "border-border/80 bg-muted/25 text-muted-foreground hover:bg-muted/55 hover:text-foreground",
            )}
          >
            <Printer aria-hidden className="size-4 shrink-0" />
            {printerReady ? (
              <>
                <span>الطابعة الحرارية مربوطة</span>
                <Check aria-hidden className="size-3.5 shrink-0" strokeWidth={3} />
              </>
            ) : (
              <span>اربط الطابعة الحرارية لطباعة إيصال الوردية</span>
            )}
          </button>
        )}

        {/* زر فتح الوردية الآن (بلا رابط رجوع مكرر أسفله لوجود زر الرئيسية في الشريط العلوي) */}
        <button
          type="button"
          disabled={submitDisabled}
          onClick={handleOpenShift}
          className={cn(
            "flex h-12 w-full items-center justify-center gap-2 rounded-xl text-base font-extrabold transition-all active:scale-[0.99]",
            submitDisabled
              ? "cursor-not-allowed bg-muted text-muted-foreground"
              : "bg-[#0A6B53] text-white shadow-[0_8px_20px_-6px_rgba(10,107,83,0.48)] hover:bg-[#085743]",
          )}
        >
          {openShiftM.isPending ? (
            <>
              <Loader2 aria-hidden className="size-4 animate-spin" />
              <span>جارٍ الفتح…</span>
            </>
          ) : needsBranchSelection ? (
            <span>اختر الفرع أولاً</span>
          ) : !canOpenShiftPermission ? (
            <span>لا تملك صلاحية فتح الوردية</span>
          ) : (
            <span>فتح وردية الآن</span>
          )}
        </button>
      </div>
    </div>
  );
}

function Forbidden({ mode }: { mode: Mode }) {
  const meta = MODES.find((m) => m.v === mode);
  return (
    <div className="grid h-full place-items-center px-4">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <Lock aria-hidden className="size-16 text-muted-foreground" />
        <h1 className="text-xl font-semibold">لا تَملك صلاحية للوصول إلى وَضع «{meta?.label}»</h1>
        <p className="text-sm text-muted-foreground">
          هذا الوَضع مَخصّص للمُصرَّح لهم بوحدة الصلاحيات المرتبطة به. تَواصل مع مدير النظام لمَنحك الصلاحية.
        </p>
        <Link href="/" className="mt-2 text-sm text-primary hover:underline">
          العودة إلى الرئيسية
        </Link>
      </div>
    </div>
  );
}
