import { Suspense, useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { isDisconnected, useConnectivity } from "@/lib/offline/connectivity";
import {
  getCachedOfflinePermSnapshotSync,
  getOfflineUnlockedProfile,
  isOfflineUnlocked,
  resolveOfflinePermSnapshot,
  subscribeOfflineUnlock,
} from "@/lib/offline/pinLock";
import { Link, useLocation, useSearch } from "wouter";
import { CalendarClock, ShoppingCart, Printer, Palette, Lock, Home, ReceiptText } from "lucide-react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import {
  buildPosModeUrl,
  isEmbeddedReservationsWorkspace,
  isPosRouteAccessDenied,
  readPosMode,
} from "@/lib/posRoute";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { type PermissionMap, type RoleKey } from "@shared/permissions";
import { canSeeGate } from "@/lib/navVisibility";
import { type Mode, canSeeMode } from "./pos/posModeGates";
import { ACTION_LABELS } from "@shared/actionLabels";
import { QuranHeaderButton } from "@/components/quran/QuranHeaderButton";
import { StoreOrderAutoPrintQuickToggle } from "@/components/store-admin/GlobalStoreOrderAutoPrint";

/**
 * نقطة البيع المُوحَّدة — Shell واحد لـ٣ أوضاع: تجزئة / خدمات طباعة / استقبال.
 *
 * المرحلة الأولى من شريحة pos-unification (٢٣/٦/٢٦):
 * - URL واحد `/pos` + ?mode=RETAIL|PRINT_SERVICES|RECEPTION
 * - Tab bar علوي مَوحَّد للتَبديل (Ctrl+1/2/3 اختصارات)
 * - بَند تَنقّل واحد بدل ثلاثة في AppLayout
 * - إعادة توجيه المسارات القديمة `/print-pos` و`/work-orders/reception`
 * - الصفحات الداخلية (POS/PrintPOS/Reception) تَبقى كَما هي ⇒ صفر مَخاطر تَراجع وظيفي
 *
 * المرحلة الثانية (شريحة لاحقة): استخراج المكوّنات المُشتركة (SmartSearch، CartTable، NumPad،
 * PaymentPanel، ShiftBadge، CustomerPicker، PrinterStatus) ودَمج المنطق الداخلي ⇒ تَقليص الكود
 * بـ~٤٠٪. تُؤجَّل احتراماً لـDoD «شَريحة واحدة كاملة ١٠٠٪».
 *
 * إصلاحات Codex (٢٤/٦/٢٦):
 * - P1: استعمال useSearch() من wouter بَدل قراءة window.location.search عبر useMemo
 *   (useLocation يَعيد pathname فقط ⇒ التَبديل كان لا يُعيد تَقييم activeMode).
 * - P2: حارس دور لـRECEPTION (= الدور القَديم على /work-orders/reception) — إخفاء الـtab
 *   وعَرض Forbidden للوصول المُباشر بـURL.
 * - P3: lazyWithRetry بَدل React.lazy لتَجاوز فَشل تَحميل chunks بعد النَشر (نَمط App.tsx).
 */

// lazyWithRetry: حارس chunks مُسَتَهلَكة بعد النَشر (تَطابق نَمط App.tsx الذي يَفعل
// `import { lazyWithRetry as lazy }`).
const POS = lazyWithRetry(() => import("@/pages/POS"));
const PrintPOS = lazyWithRetry(() => import("@/pages/PrintPOS"));
const Reception = lazyWithRetry(() => import("@/pages/Reception"));
const ReservationsWorkspace = lazyWithRetry(() =>
  import("@/pages/ReservationsHub").then((m) => ({ default: () => <m.default embedded /> })),
);
const RESERVATION_READ_ROLES = ["admin", "manager", "accountant", "cashier", "warehouse", "sales_rep", "auditor"] as const;

// عزل الصلاحيات بين الأقسام (٢٣/٧/٢٦): بوّابة كل تبويب مُعرَّفة في posModeGates (سياسةٌ نقيّة قابلة
// للاختبار) — RETAIL→sales ، PRINT_SERVICES→pos ، RECEPTION→workorders، موحَّدةٌ مع بوّابات الخادم
// عبر canSeeMode. MODES هنا للعرض فقط (تسمية/أيقونة/تنسيق).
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
    activeCls: "border-[var(--sem-pos)] bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]",
  },
  {
    v: "PRINT_SERVICES",
    label: "خدمات طباعة",
    subtitle: "نسخ • تجليد • طباعة فورية",
    Icon: Printer,
    activeCls: "border-[var(--sem-info)] bg-[var(--sem-info-bg)] text-[var(--sem-info)]",
  },
  {
    v: "RECEPTION",
    label: "خدمة العملاء",
    subtitle: "بيع • طلبات • حجوزات",
    Icon: Palette,
    activeCls: "border-violet-500 bg-violet-50 text-violet-700",
  },
];

export default function PointOfSale() {
  const [, navigate] = useLocation();
  // P1 fix (٢٤/٦/٢٦): useSearch تُعيد query string مُتفاعلاً (يَتغيّر مع كل تَنقّل بـquery
  // مُختلف). useLocation وَحدها تُعيد pathname فقط ⇒ التَبديل بَين الأوضاع لم يكن يُعيد
  // تَقييم activeMode، فيَبقى RETAIL مَركَّباً والـtabs «تَعمل بَصرياً» بلا تَأثير.
  const search = useSearch();
  const requestedMode = useMemo(() => readPosMode(search), [search]);
  // قيمة mode المجهولة لا تُفتح كتجزئة بصمت: نعرض حالةً آمنة لحظياً ثم يعيد effect أدناه
  // توجيهها إلى أول محطة مسموحة مع استبدال سجلّ التاريخ.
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
    // داخل workspace الحجوزات، ضغط محطة RECEPTION نفسها انتقالٌ حقيقي لأنه يُخرج من workspace.
    if (next === activeMode && !reservationsWorkspace) return;
    if (meLoading) return; // لا تَبديل قَبل اِكتمال الدور.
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

  // اختصارات الـtab (Ctrl+1/2/3) — تَحترم حارس الدور وحالة التَحميل.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (meLoading) return;
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
      // لا تَلتقط الاختصار أثناء كَتابة الكاشير في حقل بحث الـPOS الداخلي.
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

  // إن كان الوَضع الحالي مَمنوعاً (وصولٌ مُباشر بـURL لقسمٍ لا يملكه، أو هبوط دورٍ لحظيّ) ⇒ أعِد
  // توجيهه تِلقائياً لأوّل قسمٍ مسموحٍ له (لا لـRETAIL المُثبَّت — كاشير الطباعة لا يراه بعد الفصل).
  // إن لم يملك أيّ قسم ⇒ يَبقى على شاشة Forbidden (لا توجيه).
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

  return (
    <div className="pos-workspace flex h-dvh flex-col overflow-hidden bg-background" dir="rtl" data-pos-mode={activeMode}>
      {/* شريط الأوضاع — مَوحَّد عبر الأوضاع الثلاثة */}
      <div className="pos-modebar flex flex-shrink-0 items-center gap-2 overflow-x-auto border-b bg-card px-2.5 py-0.5">
        <div className="flex items-center gap-1" role="tablist" aria-label="أوضاع نقطة البيع">
          {visibleModes.map((m) => {
            const active = m.v === activeMode;
            return (
              <button
                key={m.v}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setMode(m.v)}
                className={cn(
                  "inline-flex h-[var(--ui-control)] items-center gap-1.5 rounded-lg border px-2.5 text-xs font-bold transition-all",
                  active ? m.activeCls : "border-transparent bg-muted/40 hover:bg-muted",
                )}
                title={`${m.label} — ${m.subtitle} (Ctrl+${MODES.indexOf(m) + 1})`}
              >
                <m.Icon aria-hidden className="size-3.5" />
                <span>{m.label}</span>
              </button>
            );
          })}
          {reservationsWorkspace && (
            <span className="inline-flex h-[var(--ui-control)] items-center gap-1.5 rounded-lg border border-primary bg-primary/10 px-2.5 text-xs font-bold text-primary">
              <CalendarClock aria-hidden className="size-3.5" />
              حجوزات خدمة العملاء
            </span>
          )}
        </div>
        <div className="pos-modebar-meta ms-auto flex shrink-0 items-center gap-2">
          {/* صدق الهوية: صاحب الدور المخصّص المحصور بقسمٍ (مثل «كاشير طباعة») يرى لماذا
              يظهر له قسم واحد — كان يظهر تبويب وحيد بلا تفسير فيبدو النظام «غير منطقي».
              والتخصيص الفرديّ (permissionsOverride بلا دور مخصّص) يُعلَن كذلك — نفس الفجوة بطريق ثانٍ. */}
          {/* اسم المستخدم صاحب الحساب المفتوح (طلب المالك — كان يظهر الدور فقط بلا اسم) — يظهر
              في كل الأوضاع بما فيها الاستقبال (نمط ترويسة POS.tsx). المصدر me.data.name من auth.me. */}
          {me.data?.name && (
            <div className="flex shrink-0 items-center gap-1.5" title={`المستخدم: ${me.data.name}`}>
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-primary/15 text-[11px] font-black text-primary">
                {me.data.name[0] ?? "م"}
              </span>
              <span className="hidden max-w-[140px] truncate text-xs font-extrabold text-foreground sm:block">
                {me.data.name}
              </span>
            </div>
          )}
          {me.data?.customRoleLabel ? (
            <span className="hidden text-[11px] font-medium text-muted-foreground sm:block">
              الدور: {me.data.customRoleLabel}
            </span>
          ) : me.data && Object.keys((me.data.permissionsOverride as Record<string, string> | null) ?? {}).length > 0 ? (
            <span className="hidden text-[11px] font-medium text-muted-foreground sm:block">
              صلاحيات مخصّصة
            </span>
          ) : null}
          {/* كل محطة تملأ هذا المقبس بإجراءات ورديتها. إبقاؤه في الرأس الموحد يمنع تكرار
              الحساب/الوردية داخل رأس المحطة ويحرّر صف البحث للباركود والاسم. */}
          <div id="pos-header-actions" className="flex shrink-0 items-center gap-1.5 overflow-x-auto" />
          <StoreOrderAutoPrintQuickToggle user={me.data} />
          <QuranHeaderButton />
          {activeMode !== "RECEPTION" && visibleModes.some((mode) => mode.v === "RETAIL") && (
            <Link
              href="/invoices"
              className="inline-flex h-[var(--ui-control)] items-center gap-1.5 rounded-lg border bg-muted/40 px-3 text-sm font-bold text-foreground transition-colors hover:bg-muted"
              title="عرض الفواتير المباعة وإعادة طباعتها"
            >
              <ReceiptText aria-hidden className="size-4" />
              <span>الفواتير</span>
            </Link>
          )}
          <Link
            href="/"
            className="inline-flex h-[var(--ui-control)] items-center gap-1.5 rounded-lg border bg-muted/40 px-3 text-sm font-bold text-foreground transition-colors hover:bg-muted"
            title="العودة إلى الرئيسية"
          >
            <Home aria-hidden className="size-4" />
            <span>الرئيسية</span>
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
