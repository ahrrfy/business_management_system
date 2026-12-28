import { ConfirmHost } from "@/components/ConfirmHost";
import { Toaster } from "@/components/ui/sonner";
import { InteractionDraftSafety } from "@/components/InteractionDraftSafety";
import { PwaUpdateManager } from "@/components/PwaUpdateManager";
import { notify, wasErrorNotified } from "@/lib/notify";
import {
  GlobalNetworkBanner,
  isSessionExpiredError,
  isTransientNetworkError,
  recordNetworkFailure,
  recordNetworkSuccess,
  shouldEmitThrottledQueryErrorToast,
} from "@/lib/globalErrorState";
import { lazyWithRetry as lazy } from "@/lib/lazyWithRetry";
import {
  initConnectivity,
  isDisconnected,
  useConnectivity,
} from "@/lib/offline/connectivity";
import { shouldMountGlobalStudioTools } from "@/lib/productStudio/coldOfflinePolicy";
import { screenAttributionHeaders } from "@/lib/screenAttribution";
import { SEARCH_OPEN_EVENT } from "@/lib/searchEvents";
import { trpc } from "@/lib/trpc";
import { createErpTrpcClient } from "@/lib/trpcClient";
import { UNAUTHED_ERR_MSG } from "@shared/const";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import { createTRPCQueryUtils } from "@trpc/react-query";
import { ThemeProvider } from "next-themes";
import { Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { useLocation } from "wouter";
import {
  BootstrapApp,
  shouldBootStandalonePublicShell,
} from "./BootstrapApp";
import { applyStoredDisplayScale } from "@/lib/displayScale";
import { applyStoredThemeClass } from "@/lib/theme/applyStoredTheme";
import { installGlobalInteractionAudio } from "@/lib/audioFeedback";
import { installDateTimeInputLocaleGuard } from "@/lib/dateTimeInputLocale";
// خط Cairo مستضاف محلياً ومباشراً عبر public/fonts في index.css (بلا اعتماد على Google Fonts CDN أو مسارات خارجية) ⇒ يعمل النظام كاملاً بلا إنترنت.
import "./index.css";
import "./styles/animate-subset.css";
import "./lib/theme/tokens.css";
import "./lib/theme/semantic-utilities.css";
import "./lib/theme/comfort.css";
import "./sentry"; // مراقبة أخطاء العميل (لا أثر دون VITE_SENTRY_DSN_CLIENT)

const LazyCommandPalette = lazy(() =>
  import("@/components/CommandPalette").then((m) => ({
    default: function DeferredCommandPaletteHost({
      autoOpen,
    }: {
      autoOpen: boolean;
    }) {
      useEffect(() => {
        if (autoOpen) {
          window.dispatchEvent(new Event(SEARCH_OPEN_EVENT));
        }
      }, [autoOpen]);
      return <m.CommandPalette />;
    },
  })),
);

// قبل أول رسم: يمنع قفزة التخطيط عند وجود مقياس محفوظ على الجهاز.
applyStoredDisplayScale();
// قبل أول رسم: يطبّق سمة الواجهة المحفوظة من وحدة خارجية دون وسم script مضمَّن (توافقاً مع CSP).
applyStoredThemeClass();
// يفتح قناة Web Audio مع أول تفاعل موثوق، ثم يضيف نقرةً خفيفة للأزرار والروابط.
installGlobalInteractionAudio();
// يضبط حقول التواريخ والأوقات فوراً وديناميكياً لتظهر بنسق لاتيني غربي 1234 وبلا انعكاس حروفي
installDateTimeInputLocaleGuard();

/** أدوات عامة قد تفتح بحثاً/مسحاً شبكياً؛ لا تُركب على المسارات العامة للزبائن ولا على Studio البارد. */
function GlobalOverlays() {
  const [loc] = useLocation();
  const connectivity = useConnectivity();
  const offline =
    isDisconnected(connectivity) ||
    (typeof navigator !== "undefined" && !navigator.onLine);
  const hostname =
    typeof window !== "undefined" ? window.location.hostname : "";
  const cleanPath = (loc || "/").split("?", 1)[0].split("#", 1)[0] || "/";
  const isBlockedOverlayRoute =
    /^\/(login|kiosk|cfd|price-checker|price-check|shelf-lookup|verify|store|apply|legal|count|s\/w)(\/|$)/.test(
      cleanPath,
    );
  const mountCommandPalette =
    !isBlockedOverlayRoute &&
    !shouldBootStandalonePublicShell(loc, hostname) &&
    shouldMountGlobalStudioTools({ location: loc, offline });
  const [paletteActivated, setPaletteActivated] = useState(false);
  useEffect(() => {
    if (!mountCommandPalette || paletteActivated) return;
    const isEditable = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target.isContentEditable
      );
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const cmdK =
        (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k";
      const editable =
        isEditable(e.target) ||
        (typeof document !== "undefined" &&
          isEditable(document.activeElement));
      const hasLocalSlash =
        typeof document !== "undefined" &&
        Array.from(
          document.querySelectorAll<HTMLInputElement>(
            'input[data-slash-search="1"]:not(:disabled), input[data-product-search="1"]:not(:disabled)',
          ),
        ).some((el) => el.getClientRects().length > 0);
      const slashOpener =
        e.key === "/" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !editable &&
        !hasLocalSlash;
      if (cmdK || slashOpener) {
        e.preventDefault();
        setPaletteActivated(true);
      }
    };
    const onOpenSearch = () => setPaletteActivated(true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener(SEARCH_OPEN_EVENT, onOpenSearch);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener(SEARCH_OPEN_EVENT, onOpenSearch);
    };
  }, [mountCommandPalette, paletteActivated]);
  return (
    <>
      <GlobalNetworkBanner
        hidden={isBlockedOverlayRoute}
        onRetry={() => {
          recordNetworkSuccess();
          void queryClient.invalidateQueries();
        }}
      />
      {mountCommandPalette && paletteActivated && (
        <Suspense fallback={null}>
          <LazyCommandPalette autoOpen />
        </Suspense>
      )}
      <ConfirmHost />
      <Toaster richColors position="top-center" dir="rtl" />
    </>
  );
}

// إعدادات عامة لكل استعلامات النظام (كانت `new QueryClient()` الخام ⇒ افتراضات v5:
// staleTime=0 + refetchOnWindowFocus + retry=3 بتراجع أُسّي). على VPS مشترك ببيانات
// حقيقية كان ذلك يُنتج «ثقلاً» وسبينر «جاري التحميل» متكرّراً عند كل عودة تركيز/تنقّل،
// و~٧ث تعليقاً على أخطاء الصلاحيات/التحقّق قبل ظهورها. الضبط أدناه يخدم التنقّل من الكاش
// ويُلغي عاصفة إعادة الجلب، بلا لمس أي صفحة (الصفحات التي تضبط خياراتها محلياً تبقى كما هي).
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // طازج لدقيقة ⇒ التنقّل بين الشاشات والعودة إليها لا يُعيد الجلب من الصفر.
      staleTime: 60_000,
      // لا تُعِد الجلب لمجرّد عودة التركيز للنافذة (تبديل تبويب/رجوع من واتساب/إيصال).
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      // لا تُعِد المحاولة على أخطاء 4xx (صلاحيات/تحقّق/مدخلات) — عقيمة وتُعلّق المستخدم؛
      // غيرها: محاولتان كحدّ أقصى بتراجع أُسّي مقصوص.
      retry: (count, err) => {
        if (err instanceof TRPCClientError) {
          const status = (err.data as { httpStatus?: number } | null | undefined)?.httpStatus;
          if (typeof status === "number" && status >= 400 && status < 500) return false;
        }
        return count < 2;
      },
      retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 15_000),
    },
    // Mutations are never retried generically. storefront.createOrder has a dedicated retryLink
    // in the unified tRPC client because its durable clientRequestId makes one retry idempotent.
    mutations: { retry: false },
  },
});

import { clearAllCaptureDraftQueues } from "@/lib/productStudio/studioCaptureDraftStore";

function handleUnauthorized(error: unknown) {
  if (!(error instanceof TRPCClientError)) return;
  if (typeof window === "undefined") return;
  // ٦/٧: المقارنة النصية القديمة (=== UNAUTHED_ERR_MSG) كانت كوداً ميتاً — errorFormatter
  // في server/trpc.ts يُعرّب كل الرسائل قبل وصولها فلا تتطابق أبداً، فيبقى المستخدم على
  // شاشة مليئة بالأخطاء حتى انتهاء staleTime. الشرط الآن: كود UNAUTHORIZED البنيوي +
  // رسالة «الجلسة منتهية» تحديداً (الإنجليزية الأصلية أو تعريبها العام) — لا نلمس
  // UNAUTHORIZED برسائل مخصّصة (كلمة مرور قديمة خاطئة/اعتماد مدير بالكاشير) وإلا طردنا
  // مستخدماً حيّاً من شاشته إلى الدخول.
  const code = (error.data as { code?: string } | null | undefined)?.code;
  const sessionGone =
    code === "UNAUTHORIZED" &&
    (error.message === UNAUTHED_ERR_MSG || error.message === "يجب تسجيل الدخول.");
  if (!sessionGone) return;
  void clearAllCaptureDraftQueues().catch(() => undefined);
  if (window.location.pathname !== "/login") {
    window.location.href = "/login";
  }
}

queryClient.getQueryCache().subscribe((event) => {
  if (event.type === "updated" && event.action.type === "success") {
    recordNetworkSuccess();
    return;
  }
  if (event.type === "updated" && event.action.type === "error") {
    const err = event.query.state.error;
    handleUnauthorized(err);
    if (isSessionExpiredError(err)) return;
    if (event.query.options.meta?.suppressGlobalError === true) return;
    if (isTransientNetworkError(err)) {
      recordNetworkFailure();
      return;
    }
    const httpStatus =
      err instanceof TRPCClientError
        ? (err.data as { httpStatus?: number } | null | undefined)?.httpStatus
        : undefined;
    const isGenuineServerError =
      typeof httpStatus === "number" && httpStatus >= 500;
    if (isGenuineServerError && shouldEmitThrottledQueryErrorToast()) {
      notify.err(err);
    }
  }
});
queryClient.getMutationCache().subscribe((event) => {
  if (event.type === "updated" && event.action.type === "success") {
    recordNetworkSuccess();
    return;
  }
  if (event.type === "updated" && event.action.type === "error") {
    const err = event.mutation.state.error;
    handleUnauthorized(err);
    if (isSessionExpiredError(err)) return;
    if (event.mutation.options.meta?.suppressGlobalError === true) return;
    if (isTransientNetworkError(err)) {
      recordNetworkFailure();
    }
    // نؤجّل الفحص إلى macrotask (setTimeout 0) كي تستقرّ كلّ سلاسل microtask بما فيها
    // كتل catch حول await mutateAsync() ومعالجات onError المحليّة وتوسم الخطأ في WeakSet.
    setTimeout(() => {
      if (!wasErrorNotified(err)) {
        notify.err(err);
      }
    }, 0);
  }
});

let erpRealtimeBootPromise: Promise<void> | null = null;
let erpRealtimeBooted = false;
let erpRealtimeRetryTimer: ReturnType<typeof setTimeout> | null = null;
let stopFinancialRefresh: (() => void) | null = null;
let reconcileRealtimeRouteFn: (() => void) | null = null;

const MAX_REALTIME_BOOT_RETRIES = 3;
const REALTIME_BOOT_RETRY_BASE_MS = 1500;

function clearErpRealtimeRetryTimer() {
  if (erpRealtimeRetryTimer !== null) {
    clearTimeout(erpRealtimeRetryTimer);
    erpRealtimeRetryTimer = null;
  }
}

function isCurrentlyOnErpRoute(): boolean {
  if (typeof window === "undefined") return false;
  const cleanPath =
    (window.location.pathname || "/").split("?", 1)[0].split("#", 1)[0] || "/";
  if (cleanPath === "/login") return false;
  return !shouldBootStandalonePublicShell(
    window.location.pathname,
    window.location.hostname,
  );
}

function hasAuthenticatedErpUser(): boolean {
  const queries = queryClient.getQueryCache().findAll({
    predicate: (q) => {
      const path = q.queryKey[0];
      return Array.isArray(path) && path[0] === "auth" && path[1] === "me";
    },
  });
  return queries.some((q) => {
    const data = q.state.data as { id?: unknown } | null | undefined;
    return Boolean(data && typeof data === "object" && data.id != null);
  });
}

function subscribeAuthMePresence(onStoreChange: () => void): () => void {
  return queryClient.getQueryCache().subscribe((event) => {
    const path = event.query?.queryKey?.[0];
    if (Array.isArray(path) && path[0] === "auth" && path[1] === "me") {
      onStoreChange();
    }
  });
}

function ensureErpRealtimeBooted(attempt = 0) {
  if (erpRealtimeBooted) {
    reconcileRealtimeRouteFn?.();
    return;
  }
  if (erpRealtimeBootPromise) return;
  clearErpRealtimeRetryTimer();
  erpRealtimeBootPromise = Promise.all([
    import("@/lib/realtime"),
    import("@/lib/realtime/financialQueries"),
  ])
    .then(([rt, fin]) => {
      erpRealtimeBooted = true;
      reconcileRealtimeRouteFn = rt.reconcileRealtimeRoute;
      stopFinancialRefresh = fin.installFinancialQueryRefresh(queryClient);
      rt.initRealtime();
      reconcileRealtimeRouteFn();
    })
    .catch((err) => {
      erpRealtimeBootPromise = null;
      if (import.meta.env.DEV) console.error("[ErpRealtimeBoot]", err);
      if (attempt < MAX_REALTIME_BOOT_RETRIES && isCurrentlyOnErpRoute()) {
        const delayMs = REALTIME_BOOT_RETRY_BASE_MS * 2 ** attempt;
        erpRealtimeRetryTimer = setTimeout(() => {
          erpRealtimeRetryTimer = null;
          if (isCurrentlyOnErpRoute()) {
            ensureErpRealtimeBooted(attempt + 1);
          }
        }, delayMs);
      }
    });
}

// ش١ أوفلاين: عند عودة الاتصال أبطل الاستعلامات مرة واحدة كي تنتعش الشاشات الراكدة
// وأعد محاولة تشغيل قناة اللحظية إن تعثّر استيراد حزمتها أثناء انقطاع الشبكة.
// (refetchOnReconnect معطَّل أعلاه عمداً — الإنعاش هنا مضبوط بانتقال الحالة الفعلي لا بحدث
// المتصفح غير الموثوق). في الشريحة ٣ سيسبق تفريغُ طابور المبيعات هذا الإبطال.
initConnectivity({
  onBackOnline: () => {
    void queryClient.invalidateQueries();
    if (
      !erpRealtimeBooted &&
      isCurrentlyOnErpRoute() &&
      hasAuthenticatedErpUser()
    ) {
      ensureErpRealtimeBooted(0);
    }
  },
});

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    clearErpRealtimeRetryTimer();
    stopFinancialRefresh?.();
    stopFinancialRefresh = null;
    reconcileRealtimeRouteFn = null;
    erpRealtimeBooted = false;
    erpRealtimeBootPromise = null;
  });
}

/** يشغّل قناة اللحظية وإنعاش الاستعلامات المالية للشاشات الداخلية فقط (لا على /store والمسارات العامة). */
function ErpRealtimeBoot() {
  const [loc] = useLocation();
  const isAuthenticated = useSyncExternalStore(
    subscribeAuthMePresence,
    hasAuthenticatedErpUser,
    () => false,
  );
  useEffect(() => {
    const hostname =
      typeof window !== "undefined" ? window.location.hostname : "";
    const cleanPath = (loc || "/").split("?", 1)[0].split("#", 1)[0] || "/";
    if (
      cleanPath === "/login" ||
      !isAuthenticated ||
      shouldBootStandalonePublicShell(loc, hostname)
    ) {
      clearErpRealtimeRetryTimer();
      reconcileRealtimeRouteFn?.();
      return;
    }
    ensureErpRealtimeBooted();
  }, [loc, isAuthenticated]);
  return null;
}

const trpcClient = createErpTrpcClient(() => screenAttributionHeaders());
const trpcBootUtils = createTRPCQueryUtils({
  queryClient,
  client: trpcClient,
});

export function shouldPrefetchBootAuthMe(
  pathname = typeof window !== "undefined" ? window.location.pathname : "/",
  hostname = typeof window !== "undefined" ? window.location.hostname : "",
  online = typeof navigator === "undefined" || navigator.onLine !== false,
): boolean {
  if (!online || typeof window === "undefined") return false;
  const rawPath = (pathname || "/").split(/[?#]/, 1)[0] || "/";
  const cleanPath =
    rawPath.length > 1 ? rawPath.replace(/\/+$/, "") || "/" : rawPath;
  if (
    /^\/(login|reset-password|forgot-password|kiosk|cfd|price-checker|price-check|shelf-lookup|verify|store|apply|legal|count|s\/w)(\/|$)/.test(
      cleanPath,
    )
  ) {
    return false;
  }
  return !shouldBootStandalonePublicShell(cleanPath, hostname);
}

if (shouldPrefetchBootAuthMe()) {
  void trpcBootUtils.auth.me.prefetch();
}

createRoot(document.getElementById("root")!).render(
  <trpc.Provider client={trpcClient} queryClient={queryClient}>
    <QueryClientProvider client={queryClient}>
      <ThemeProvider
        attribute="class"
        defaultTheme="system"
        enableSystem
        disableTransitionOnChange
        scriptProps={{ type: "application/json" }}
      >
        <ErpRealtimeBoot />
        <BootstrapApp />
        <InteractionDraftSafety />
        <PwaUpdateManager />
        <GlobalOverlays />
      </ThemeProvider>
    </QueryClientProvider>
  </trpc.Provider>
);
