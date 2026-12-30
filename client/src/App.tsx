// تَوزيع الشيفرة (code-splitting): كل صفحة تُحمَّل عند الطَلب عبر `lazy()` ⇒ الحُزمة
// الأوّليّة تَنخفض من ~3.6MB chunk واحد إلى ~vendor + AppLayout + Login فقط، وكل مَسار
// يَجلب chunk صَغيراً عند الزيارة. السَبب: على VPS مُشترك بشبكة بطيئة، تَحميل 3.6MB قبل
// أيّ paint يُعطي إحساس «النظام ثقيل ولا يَفتح» — حتى لو الخادم سَريع. SW يُخبّئ الـchunks
// بعد أوّل زيارة (انظر vite.config.ts → workbox.maximumFileSizeToCacheInBytes=5MiB).
//
// استثناءات eager (تَبقى في الحُزمة الأساسية):
//  • Login: أوّل شاشة لمُستخدم غير مُصادَق ⇒ تجنّب وَميض Suspense قبل النَموذج.
//  • AppLayout/ErrorBoundary/RouteErrorBoundary/RequireRole/Protected: بنية الـshell.
//
// حَدّ Suspense واحد حَول `Switch` (لا حَول كل Route) ⇒ تَنقّل المَسارات يُظهر fallback
// مَرّة واحدة فَقط أثناء جَلب chunk الوِجهة، والـAppLayout (الشَريط الجانبي/الترويسة) يَبقى
// مَرسوماً. fallback نَفس نَصّ `Protected` ⇒ تَتابع بصري سَلِس.
import { Suspense, useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { MotionConfig } from "framer-motion";
import { AppLayout } from "@/components/AppLayout";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { OfflineBootGate, OnlineGate } from "@/components/offline/OfflineGate";
import { OfflineBanner } from "@/components/offline/OfflineBanner";
import { GlobalStoreOrderAutoPrint } from "@/components/store-admin/GlobalStoreOrderAutoPrint";
import { RequireRole } from "@/components/RequireRole";
import { RouteErrorBoundary } from "@/components/RouteErrorBoundary";
import { RouteFallback } from "@/components/RouteFallback";
import { OperationAuditAccess } from "@/components/audit/OperationAuditAccess";
import { lazyWithRetry as lazy } from "@/lib/lazyWithRetry";
import { isDisconnected, useConnectivity } from "@/lib/offline/connectivity";
import {
  getOfflineUnlockedProfile,
  isOfflineUnlocked,
  subscribeOfflineUnlock,
} from "@/lib/offline/pinLock";
import { isColdOfflineStudioRoute } from "@/lib/productStudio/coldOfflinePolicy";
import { setActivePrintDesign } from "@/lib/printing/printDesignStore";
import { trpc } from "@/lib/trpc";
import { Redirect, Route, Switch, useLocation } from "wouter";
import { RedirectKeepQuery } from "@/components/RedirectKeepQuery";
import { isPublicHost, redirectTargetUrl, resolveHostRedirect } from "@/lib/siteHosts";
import { STUDIO_ACCESS_ROLES } from "@shared/permissions";
import { ADMIN_SETTINGS_HUB_GATE, AUDIT_LOGS_GATE, CLOSING_ENTRY_GATE, CONTENT_DRAFTS_GATE, EDITOR_OPERATION_GATES, INVOICE_CORRECTION_GATE, INVOICE_LIST_GATE, PURCHASE_RETURNS_GOVERNANCE_GATE, RECEPTION_STATION_GATE, RETURNS_WORKSPACE_GATE, SALE_CREATION_OPERATION_GATE, SUPPLIER_PAYMENTS_GOVERNANCE_GATE, WORK_ORDERS_HUB_GATE } from "@/lib/navVisibility";
import { RECEPTION_HANDOVER_GATE, RECEPTION_INVOICES_GATE, RECEPTION_WORKFLOW_GATE } from "@/lib/receptionOperationsHub";
import { QuranAudioProvider, pauseGlobalQuranAudio, useQuranAudio } from "@/components/quran/QuranAudioContext";

const Login = lazy(() => import("@/pages/Login"));
const QuranStationDrawer = lazy(() =>
  import("@/components/quran/QuranStationDrawer").then((m) => ({ default: m.QuranStationDrawer })),
);
const CustomerNew = lazy(() => import("@/pages/CustomerNew"));
const ForceTwoFactorEnroll = lazy(() =>
  import("@/components/ForceTwoFactorEnroll").then((m) => ({ default: m.ForceTwoFactorEnroll })),
);
const CustomerEdit = lazy(() => import("@/pages/CustomerEdit"));
const SupplierNew = lazy(() => import("@/pages/SupplierNew"));
const SupplierEdit = lazy(() => import("@/pages/SupplierEdit"));
// صَفحات الوحدات بتبويبات ثانوية (hubs): تَجمع شاشات الوحدة في صفحة واحدة بشريط ?tab=،
// وتُسطّح الشريط الجانبي إلى مَدخل واحد لكل وحدة. المسارات القَديمة للقوائم تُعيد التوجيه.
const CrmHub = lazy(() => import("@/pages/CrmHub"));
const SuppliersHub = lazy(() => import("@/pages/SuppliersHub"));
const GiftsHub = lazy(() => import("@/pages/GiftsHub"));
const DigitalCardsHub = lazy(() => import("@/pages/DigitalCardsHub"));
const InventoryHub = lazy(() => import("@/pages/InventoryHub"));
const TreasuryHub = lazy(() => import("@/pages/TreasuryHub"));
const CardAccount = lazy(() => import("@/pages/CardAccount"));
const ExchangeHub = lazy(() => import("@/pages/ExchangeHub"));
const SalesHub = lazy(() => import("@/pages/SalesHub"));
const MyWork = lazy(() => import("@/pages/MyWork"));
const ReceptionOperationsHub = lazy(() => import("@/pages/ReceptionOperationsHub"));
const ReceptionOrdersPage = lazy(() => import("@/pages/reception/ReceptionOrdersPage"));
const ReceptionInvoicesPage = lazy(() => import("@/pages/reception/ReceptionInvoicesPage"));
const ReceptionWorkflowPage = lazy(() => import("@/pages/reception/ReceptionWorkflowPage"));
const ReceptionHandoverPage = lazy(() => import("@/pages/reception/ReceptionHandoverPage"));
const ReceptionDraftsPage = lazy(() => import("@/pages/reception/ReceptionDraftsPage"));

const ReservationsHub = lazy(() => import("@/pages/ReservationsHub"));

const PurchasesHub = lazy(() => import("@/pages/PurchasesHub"));
const PrintHub = lazy(() => import("@/pages/PrintHub"));
const AssetsHub = lazy(() => import("@/pages/AssetsHub"));
const HrHub = lazy(() => import("@/pages/HrHub"));
const EmployeeOffboarding = lazy(() => import("@/pages/EmployeeOffboarding"));
const DeliveryCenter = lazy(() => import("@/pages/DeliveryCenter"));
const MyDeliveries = lazy(() => import("@/pages/MyDeliveries"));
const ClosingHub = lazy(() => import("@/pages/ClosingHub"));
const AdminHub = lazy(() => import("@/pages/AdminHub"));
const AuditLogs = lazy(() => import("@/pages/AuditLogs"));
const Dashboard = lazy(() => import("@/pages/Dashboard"));
const PrintStudio = lazy(() => import("@/pages/PrintStudio"));
const ExpenseNew = lazy(() => import("@/pages/ExpenseNew"));
const VoucherPaymentNew = lazy(() => import("@/pages/VoucherPaymentNew"));
const VoucherReceiptNew = lazy(() => import("@/pages/VoucherReceiptNew"));
const InvoiceDetail = lazy(() => import("@/pages/InvoiceDetail"));
const PointOfSale = lazy(() => import("@/pages/PointOfSale"));
const PriceChecker = lazy(() => import("@/pages/PriceChecker"));
const CustomerFacingDisplay = lazy(() => import("@/pages/CustomerFacingDisplay"));
const Kiosk = lazy(() => import("@/pages/Kiosk"));
const Storefront = lazy(() => import("@/pages/Storefront"));
const ShelfPriceLookup = lazy(() => import("@/pages/ShelfPriceLookup"));
const StoreHub = lazy(() => import("@/pages/StoreHub"));
const SalesInvoiceNew = lazy(() => import("@/pages/SalesInvoiceNew"));
const ProductEdit = lazy(() => import("@/pages/ProductEdit"));
const ProductNew = lazy(() => import("@/pages/ProductNew"));
const ProductContentDrafts = lazy(() => import("@/pages/ProductContentDrafts"));
const ProductImageStudio = lazy(() => import("@/pages/ProductImageStudio"));
const PurchaseNew = lazy(() => import("@/pages/PurchaseNew"));
const PurchaseEdit = lazy(() => import("@/pages/PurchaseEdit"));
const PurchaseOrderDetail = lazy(() => import("@/pages/PurchaseOrderDetail"));
const SupplierPaymentsGovernance = lazy(() => import("@/pages/SupplierPaymentsGovernance"));
const PurchaseChargesGovernance = lazy(() => import("@/pages/PurchaseChargesGovernance"));
const PurchaseIntegrityCases = lazy(() => import("@/pages/PurchaseIntegrityCases"));
const GoodsReceiptReversalGovernance = lazy(() => import("@/pages/GoodsReceiptReversalGovernance"));
const SupplierInvoiceApprovalGovernance = lazy(() => import("@/pages/SupplierInvoiceApprovalGovernance"));
const QuotationNew = lazy(() => import("@/pages/QuotationNew"));
const QuotationDetail = lazy(() => import("@/pages/QuotationDetail"));
const Returns = lazy(() => import("@/pages/Returns"));
const PurchaseReturnDetail = lazy(() => import("@/pages/PurchaseReturnDetail"));
const PurchaseReturnsGovernance = lazy(() => import("@/pages/PurchaseReturnsGovernance"));
const WorkOrderDetail = lazy(() => import("@/pages/WorkOrderDetail"));
const ProductionNew = lazy(() => import("@/pages/ProductionNew"));
const ProductionDetail = lazy(() => import("@/pages/ProductionDetail"));
const AssetDetail = lazy(() => import("@/pages/AssetDetail"));
const AssetNew = lazy(() => import("@/pages/AssetNew"));
const AssetEdit = lazy(() => import("@/pages/AssetEdit"));
const EmployeeNew = lazy(() => import("@/pages/EmployeeNew"));
const EmployeeDetail = lazy(() => import("@/pages/EmployeeDetail"));
const HrPayslip = lazy(() => import("@/pages/HrPayslip"));
const JobApply = lazy(() => import("@/pages/JobApply"));
const LegalDocument = lazy(() => import("@/pages/LegalDocument"));
const UserNew = lazy(() => import("@/pages/UserNew"));
const UserEdit = lazy(() => import("@/pages/UserEdit"));
const RoleEdit = lazy(() => import("@/pages/RoleEdit"));
const Account = lazy(() => import("@/pages/Account"));
const Announcements = lazy(() => import("@/pages/Announcements"));
const SalesReportsHub = lazy(() => import("@/pages/SalesReportsHub"));
const AgingReportsHub = lazy(() => import("@/pages/AgingReportsHub"));
const ReportsHub = lazy(() => import("@/pages/ReportsHub"));
const ChartOfAccounts = lazy(() => import("@/pages/ChartOfAccounts"));
const StatutoryAccounting = lazy(() => import("@/pages/StatutoryAccounting"));
const ZakatSadaqahHub = lazy(() => import("@/pages/ZakatSadaqahHub"));
const JournalEntriesList = lazy(() => import("@/pages/JournalEntriesList"));
const JournalEntryNew = lazy(() => import("@/pages/JournalEntryNew"));
const CreditExposureReport = lazy(() => import("@/pages/CreditExposureReport"));
const ARReminders = lazy(() => import("@/pages/ARReminders"));
const APReminders = lazy(() => import("@/pages/APReminders"));
const ProfitabilityReport = lazy(() => import("@/pages/ProfitabilityReport"));
const InventoryOpsReport = lazy(() => import("@/pages/InventoryOpsReport"));
const CatalogAnomalies = lazy(() => import("@/pages/CatalogAnomalies"));
const ProfitLoss = lazy(() => import("@/pages/ProfitLoss"));
const GeneralLedger = lazy(() => import("@/pages/GeneralLedger"));
const TrialBalance = lazy(() => import("@/pages/TrialBalance"));
const BalanceSheet = lazy(() => import("@/pages/BalanceSheet"));
const CashFlow = lazy(() => import("@/pages/CashFlow"));
const SalesRegister = lazy(() => import("@/pages/SalesRegister"));
const SalesByDimension = lazy(() => import("@/pages/SalesByDimension"));
const PurchasesReport = lazy(() => import("@/pages/PurchasesReport"));
const PurchaseRegister = lazy(() => import("@/pages/PurchaseRegister"));
const ArApAgingDetail = lazy(() => import("@/pages/ArApAgingDetail"));
const InventoryValuation = lazy(() => import("@/pages/InventoryValuation"));
const StockStatus = lazy(() => import("@/pages/StockStatus"));
const ItemLedger = lazy(() => import("@/pages/ItemLedger"));
const AbcAnalysis = lazy(() => import("@/pages/AbcAnalysis"));
const TreasuryReport = lazy(() => import("@/pages/TreasuryReport"));
const ExpensesReport = lazy(() => import("@/pages/ExpensesReport"));
const AnomalyWatch = lazy(() => import("@/pages/AnomalyWatch"));
const OfflineSalesReport = lazy(() => import("@/pages/OfflineSalesReport"));
const CashOrphanReport = lazy(() => import("@/pages/CashOrphanReport"));
const CashRemediation = lazy(() => import("@/pages/CashRemediation"));
const DayCloseReport = lazy(() => import("@/pages/DayCloseReport"));
const ProductionReport = lazy(() => import("@/pages/ProductionReport"));
const WorkOrdersReport = lazy(() => import("@/pages/WorkOrdersReport"));
const WhatsappHubReport = lazy(() => import("@/pages/WhatsappHubReport"));
const PayrollReport = lazy(() => import("@/pages/PayrollReport"));
const SelfApprovalAudit = lazy(() => import("@/pages/SelfApprovalAudit"));
const AttendanceReport = lazy(() => import("@/pages/AttendanceReport"));
const MonthlyAttendanceReport = lazy(() => import("@/pages/MonthlyAttendanceReport"));
const LeaveReport = lazy(() => import("@/pages/LeaveReport"));
const HrChangesReport = lazy(() => import("@/pages/HrChangesReport"));
const StocktakeNew = lazy(() => import("@/pages/StocktakeNew"));
const StocktakeMonitor = lazy(() => import("@/pages/StocktakeMonitor"));
const StocktakeReview = lazy(() => import("@/pages/StocktakeReview"));
const StocktakeReport = lazy(() => import("@/pages/StocktakeReport"));
const StocktakeCountSheets = lazy(() => import("@/pages/StocktakeCountSheets"));
const StocktakeRemaining = lazy(() => import("@/pages/StocktakeRemaining"));
const VerifyDocument = lazy(() => import("@/pages/VerifyDocument"));
const CountPortal = lazy(() => import("@/pages/CountPortal"));
const MyStocktakes = lazy(() => import("@/pages/MyStocktakes"));
const MyStocktakeWorkspace = lazy(() => import("@/pages/MyStocktakeWorkspace"));

function Protected({ children }: { children: React.ReactNode }) {
  const [loc] = useLocation();
  const connectivity = useConnectivity();
  const offline =
    isDisconnected(connectivity) ||
    (typeof navigator !== "undefined" && !navigator.onLine);
  const offlineUnlocked = useSyncExternalStore(
    subscribeOfflineUnlock,
    isOfflineUnlocked,
    isOfflineUnlocked,
  );
  const coldOfflineStudio = isColdOfflineStudioRoute(loc) && offline;
  const me = trpc.auth.me.useQuery(undefined, {
    enabled: !coldOfflineStudio && !(offline && offlineUnlocked),
  });
  const printDesignQuery = trpc.system.getPrintDesign.useQuery(undefined, {
    enabled: !coldOfflineStudio && !offline && Boolean(me.data),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
  useEffect(() => {
    if (printDesignQuery.data) {
      setActivePrintDesign(printDesignQuery.data, { broadcast: false });
    }
  }, [printDesignQuery.data]);
  const retry = useCallback(() => {
    void me.refetch();
  }, [me.refetch]);
  if (coldOfflineStudio)
    return <OfflineBootGate onRetry={retry}>{children}</OfflineBootGate>;
  if (!me.data && offline && offlineUnlocked)
    return <OfflineBootGate onRetry={retry}>{children}</OfflineBootGate>;
  // جلسة معلومة (ولو فشل آخر جلب بسبب انقطاع — الكاش يبقى) ⇒ اعرض الشاشة؛ الكاش أصدق من الطرد.
  if (me.data) {
    // إلزام 2FA (قرار المالك ٢٣/٧): الأدمن/المدير بلا 2FA يُحجَبون على شاشة التفعيل حتى يُفعّلوها.
    if ((me.data as { mustEnroll2FA?: boolean }).mustEnroll2FA) {
      return (
        <Suspense fallback={<div className="min-h-screen flex items-center justify-center text-muted-foreground">جارٍ التحميل…</div>}>
          <ForceTwoFactorEnroll />
        </Suspense>
      );
    }
    if ((me.data as { mustChangePassword?: boolean }).mustChangePassword && !loc.startsWith("/account")) {
      return <Redirect to="/account?mustChange=1" />;
    }
    return <>{children}</>;
  }
  if (me.isLoading) {
    return <div className="min-h-screen flex items-center justify-center text-muted-foreground">جارٍ التحميل…</div>;
  }
  // ش١ أوفلاين: فشل الجلب بلا بيانات (إقلاع والاتصال مقطوع) ليس انتهاء جلسة — قبل هذا الإصلاح
  // كان أي انقطاع عند الإقلاع يُعامَل كغياب جلسة فيُرمى المستخدم إلى شاشة الدخول.
  // ش٥: بوابة PIN — ملف جهاز + رمز مضبوط ⇒ فتح نقطة البيع فقط؛ وإلا شاشة «تعذّر الاتصال».
  if (me.isError) return <OfflineBootGate onRetry={retry}>{children}</OfflineBootGate>;
  // ردّ الخادم وصل فعلاً وقال «لا جلسة» (data === null) ⇒ الدخول مطلوب حقاً.
  return <Redirect to="/login" />;
}

function Shell({
  children,
  allowColdOffline = false,
}: {
  children: React.ReactNode;
  allowColdOffline?: boolean;
}) {
  return (
    <Protected>
      <AppLayout>
        <OperationAuditAccess />
        {/* حدّ خطأ لكل صفحة: عطل شاشة واحدة لا يُعطّل التنقّل/الشريط الجانبي. */}
        {/* OnlineGate: من فتح الشاشة والاتصال مقطوع يرى رسالة صادقة بدل استعلامات تفشل (ش١ أوفلاين). */}
        <RouteErrorBoundary>
          <OnlineGate allowColdOffline={allowColdOffline}>{children}</OnlineGate>
        </RouteErrorBoundary>
      </AppLayout>
    </Protected>
  );
}

function StudioRouteAccess({ children }: { children: React.ReactNode }) {
  const connectivity = useConnectivity();
  const offline =
    isDisconnected(connectivity) ||
    (typeof navigator !== "undefined" && !navigator.onLine);
  const unlocked = useSyncExternalStore(
    subscribeOfflineUnlock,
    isOfflineUnlocked,
    isOfflineUnlocked,
  );
  const localProfile = unlocked ? getOfflineUnlockedProfile() : null;
  return (
    <RequireRole
      roles={STUDIO_ACCESS_ROLES}
      module="productStudio"
      level="READ"
      localOfflineActor={offline ? localProfile : undefined}
    >
      {children}
    </RequireRole>
  );
}

import { Link } from "wouter";

function NotFound() {
  return (
    <div className="mx-auto flex min-h-[58vh] max-w-md items-center justify-center p-6">
      <div className="flex w-full flex-col items-center gap-3.5 rounded-2xl border border-border/75 bg-card/95 p-8 text-center shadow-sm backdrop-blur-xs">
        <img
          src="/visuals/route-compass.webp"
          alt=""
          aria-hidden
          width={96}
          height={96}
          decoding="async"
          className="size-24 object-contain drop-shadow-md"
          draggable={false}
        />
        <div className="inline-flex items-center rounded-full border border-[#C8940A]/30 bg-[#C8940A]/10 px-2.5 py-0.5 text-xs font-extrabold tabular-nums text-[#C8940A]">
          404
        </div>
        <div className="space-y-1">
          <div className="text-base font-extrabold text-foreground">الصفحة المطلوبة غير موجودة</div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            تحقّق من صحة الرابط أو ارجع إلى لوحة التحكم لمتابعة العمل.
          </p>
        </div>
        <Link
          href="/"
          className="mt-1 inline-flex h-9 items-center justify-center rounded-xl bg-[#0A6B53] px-5 text-xs font-extrabold text-white shadow-xs transition-opacity hover:opacity-90"
        >
          العودة إلى الرئيسية
        </Link>
      </div>
    </div>
  );
}

/** مرآة واجهة لـownerProcedure: اسم الدور admin وحده لا يمنح الاطلاع على رواتب الشركة. */
function RequireOwner({ children }: { children: ReactNode }) {
  const me = trpc.auth.me.useQuery();
  if (me.isLoading) return <RouteFallback />;
  return me.data?.isOwner === true ? <>{children}</> : <Redirect to="/reports" />;
}

/** هل نحن على الدومين العام (متجر/وظائف)؟ — السياسة كاملةً في `@/lib/siteHosts`. */
function onPublicHost(): boolean {
  return typeof window !== "undefined" && isPublicHost(window.location.hostname);
}

/**
 * حارس سياسة الدومينَين (قرار المالك ١٤/٧): العام للناس على alarabiya.online، والخاص بالشركة
 * على دومين الخادم. أي مسار داخليّ فُتح على الدومين العام يُنقَل لدومين الشركة والعكس — بحفظ
 * المسار والاستعلام (الروابط القديمة تُحوَّل لا تنكسر). على مضيف تطوير: لا أثر إطلاقاً.
 * `replace` لا `assign` ⇒ لا يُسمَّم زرّ الرجوع بمحطة عابرة.
 */
function HostPolicy() {
  const [loc] = useLocation();
  useEffect(() => {
    if (typeof window === "undefined") return;
    const { hostname, pathname, search, hash } = window.location;
    const kind = resolveHostRedirect(hostname, pathname);
    if (kind) window.location.replace(redirectTargetUrl(kind, { pathname, search, hash }));
  }, [loc]);
  return null;
}

/**
 * مسار الجذر: المندوب ⇒ «توصيلاتي» (**قبل كل شيء**)؛ ثم الدومين العام ⇒ المتجر؛ وإلا لوحة الموظف.
 *
 * ⚠️ ترتيب الفحوص حرِج (مراجعة عدائية ١٤/٧): بداية تطبيق المناديب على Play هي «/» على الدومين
 * العام (`twa-manifest.json: startUrl "/"`). فحصُ المضيف قبل الدور كان يقذف المندوب المسجَّل إلى
 * متجر الزبون بلا أي رابط يعيده لشاشته (رابط «دخول الفريق» مخفيّ هناك) ⇒ تطبيقٌ منشور بلا مخرج.
 * لذا نجلب الجلسة على المضيفَين معاً ونفحص الدور أولاً.
 */
function RootRoute() {
  const storeHost = onPublicHost();
  const me = trpc.auth.me.useQuery(undefined, { retry: false });
  if (me.isLoading) return <RouteFallback />;
  const courierShellOnly = me.data?.courierShellOnly ??
    (me.data?.role === "courier" && !me.data.operationPolicyEnabled);
  if (courierShellOnly && !me.data?.isOwner) return <Redirect to="/my-deliveries" />;
  if (me.data?.studioShellOnly && !me.data?.isOwner) return <Redirect to="/catalog/image-studio" />;
  if (storeHost) return <Redirect to="/store" />; // زائر (أو موظف دخل خطأً) على الدومين العام ⇒ المتجر
  {/* الكاشير لا يُوجَّه بعيداً بل تُعرَض له «مساحة العمل المركّزة» داخل Dashboard نفسها —
      التوجيه الأعمى إلى /pos كان سيحبسه (زر «الرئيسية» في POS يعود إلى "/") بلا مسار
      لحسابي/مهامه/تسجيل الخروج. */}
  return (
    <Shell>
      <Dashboard />
    </Shell>
  );
}

/**
 * ربط تلقائي عام بالطابعة الحرارية المتصلة عبر WebUSB (Zadig WinUSB) عند تشغيل التطبيق أو وصل الكابل.
 * يضمن بقاء الطابعة الحرارية مربوطة في الذاكرة عبر كافة شاشات النظام (الاستقبال، الكاشير، الشحن، الكشوفات).
 */
function GlobalPrinterAutoConnect() {
  useEffect(() => {
    const usb = typeof navigator !== "undefined" ? (navigator as unknown as { usb?: EventTarget }).usb : undefined;
    if (!usb) return;
    let disposed = false;
    const reconnect = () => {
      void import("@/lib/printing/thermal")
        .then(({ isWebUsbSupported, tryReconnectPrinter }) => {
          if (!disposed && isWebUsbSupported()) {
            return tryReconnectPrinter("receipt").catch(() => { /* صامت */ });
          }
        })
        .catch(() => { /* صامت */ });
    };
    reconnect();
    usb.addEventListener("connect", reconnect);
    return () => {
      disposed = true;
      usb.removeEventListener("connect", reconnect);
    };
  }, []);
  return null;
}

function QuranAuthBoundary() {
  const [location] = useLocation();
  useEffect(() => {
    if (location === "/login") {
      pauseGlobalQuranAudio();
    }
  }, [location]);
  return null;
}

export default function App() {
  return (
    <MotionConfig reducedMotion="user">
    <QuranAudioProvider>
      <QuranAuthBoundary />
      <ErrorBoundary>
      <HostPolicy />
      <GlobalPrinterAutoConnect />
      <GlobalStoreOrderAutoPrint />
      {/* شريط حالة الاتصال — على مستوى App كي يظهر أيضاً في شاشات ملء الشاشة (POS/قارئ الأسعار/الدخول). */}
      <OfflineBanner />
      <Suspense fallback={<RouteFallback />}>
    <Switch>
      <Route path="/login" component={Login} />
      {/* استوديو المطبوعات والهوية البصرية: محمي بالجلسة ودور المدير/الأدمن */}
      <Route path="/print-studio">
        <Shell>
          <RequireRole gate={{ anyOf: [{ adminOnly: true }, { managerOnly: true, operations: ["sales.list", "system.updatePrintDesign"] }] }}>
            <PrintStudio />
          </RequireRole>
        </Shell>
      </Route>
      {/* نقطة البيع الموحَّدة — Shell واحد لـ٣ أوضاع (تجزئة/خدمات طباعة/استقبال أوامر شغل) */}
      <Route path="/pos">
        <Protected>
          <PointOfSale />
        </Protected>
      </Route>
      {/* إعادة توجيه قَديمة: /print-pos ⇒ /pos?mode=PRINT_SERVICES */}
      <Route path="/print-pos">
        <Redirect to="/pos?mode=PRINT_SERVICES" />
      </Route>
      {/* إعادة توجيه شاشة الاستقبال: /reception ⇒ /pos?mode=RECEPTION مع حفظ معاملات الاستعلام (مثل draftId) */}
      <Route path="/reception">
        {() => {
          const qs = typeof window !== "undefined" ? window.location.search.replace(/^\?/, "") : "";
          const extra = qs ? `&${qs}` : "";
          return <Redirect to={`/pos?mode=RECEPTION${extra}`} />;
        }}
      </Route>
      {/* شاشة قارئ الأسعار لوضع الموظف بملء الشاشة — محمية بجلسة دخول */}
      <Route path="/price-checker">
        <Protected>
          <PriceChecker />
        </Protected>
      </Route>
      {/* استعلام أسعار الرفوف بالباركود (QR Shelf Price Lookup) — صفحة عامة للجوال بلا AppLayout وبلا اشتراط تسجيل دخول */}
      <Route path="/shelf-lookup" component={ShelfPriceLookup} />
      {/* مسار توافقي رديف */}
      <Route path="/price-check"><Redirect to="/shelf-lookup" /></Route>
      {/* جهاز الكشك الخارجي — بملء الشاشة بمصادقة جهاز (كوكي رمز للقراءة فقط)، بلا جلسة دخول وبلا AppLayout */}
      <Route path="/kiosk" component={Kiosk} />
      {/* شاشة العميل المقابلة (Customer Facing Display - CFD) — بملء الشاشة بلا AppLayout وبلا دخول */}
      <Route path="/cfd" component={CustomerFacingDisplay} />
      {/* متجر الزبون (B2C) — روابط مباشرة للمنتجات والأقسام للتسويق والـ SEO ومحركات البحث */}
      <Route path="/store/product/:productId" component={Storefront} />
      <Route path="/store/category/:categoryId" component={Storefront} />
      <Route path="/store" component={Storefront} />
      {/* الصفحات القانونية وسياسة الخصوصية وطلب حذف الحساب للويب — عامة بلا دخول */}
      <Route path="/legal/privacy" component={LegalDocument} />
      <Route path="/legal/terms" component={LegalDocument} />
      <Route path="/legal/returns" component={LegalDocument} />
      <Route path="/legal/delete-account" component={LegalDocument} />
      <Route path="/privacy"><Redirect to="/legal/privacy" /></Route>
      <Route path="/terms"><Redirect to="/legal/terms" /></Route>
      <Route path="/returns-policy"><Redirect to="/legal/returns" /></Route>
      {/* بوابة العدّ الخارجية لعامل الجرد — عامة بمصادقة PIN خاصة، بلا جلسة دخول وبلا AppLayout */}
      <Route path="/count/:code" component={CountPortal} />
      <Route path="/my-stocktake/:code"><Shell><MyStocktakeWorkspace /></Shell></Route>
      <Route path="/my-stocktake"><Shell><MyStocktakes /></Shell></Route>
      {/* استمارة التقديم على الوظائف — صفحة عامة بلا جلسة دخول وبلا AppLayout (رابط خارجي للمتقدّمين) */}
      <Route path="/apply" component={JobApply} />
      {/* بوابة التحقق الرقمي من أصالة المستندات والفواتير عبر QR المشفر — عامة بلا دخول */}
      <Route path="/verify/:id" component={VerifyDocument} />
      <Route path="/verify" component={VerifyDocument} />
      <Route path="/"><RootRoute /></Route>
      {/* أُدمجت في وحدة المخزون (InventoryHub) — إعادة توجيه تَحفظ الروابط القديمة */}
      <Route path="/products"><RedirectKeepQuery to="/inventory?tab=products" /></Route>
      <Route path="/products/new"><Shell><RequireRole module="products" level="FULL" operations={["catalog.createProduct"]}><ProductNew /></RequireRole></Shell></Route>
      {/* الهجين (٢٩/٨): طابور مسودّات المحتوى المولَّدة تلقائياً بعد اعتماد صور الاستوديو —
          أسبق من `/products/:id/edit` لأنّ wouter يطابق بالنصّ (وإلّا ابتلعت :id هذه الشاشة). */}
      <Route path="/products/content-drafts"><Shell><RequireRole gate={CONTENT_DRAFTS_GATE}><ProductContentDrafts /></RequireRole></Shell></Route>
      <Route path="/products/:id/edit"><Shell><RequireRole module="products" level="FULL" canonicalGate={EDITOR_OPERATION_GATES.product}><ProductEdit /></RequireRole></Shell></Route>
      <Route path="/catalog/image-studio"><Shell><StudioRouteAccess><ProductImageStudio /></StudioRouteAccess></Shell></Route>
      {/* gstack B10 (٧/٧/٢٦): موجات الأسعار — تبويب داخل InventoryHub. المسار المستقلّ يبقى للحفاظ على الروابط. */}
      <Route path="/price-waves"><RedirectKeepQuery to="/inventory?tab=price-waves" /></Route>
      {/* العروض والحملات والكوبونات مملوكة لوحدة CRM؛ الرابط القديم محفوظ. */}
      <Route path="/offers"><RedirectKeepQuery to="/crm?tab=offers" /></Route>
      {/* labels (٨/٧/٢٦): مسار مختصر لشاشة طباعة ملصقات الباركود (النموذج الرئيسي في InventoryHub). */}
      <Route path="/labels/print"><RedirectKeepQuery to="/inventory?tab=barcodes" /></Route>
      <Route path="/categories"><RedirectKeepQuery to="/inventory?tab=categories" /></Route>
      <Route path="/barcode-labels"><RedirectKeepQuery to="/inventory?tab=barcodes" /></Route>
      <Route path="/invoices"><Shell><RequireRole gate={INVOICE_LIST_GATE}><SalesHub /></RequireRole></Shell></Route>
      <Route path="/sales/new"><Shell><RequireRole canonicalGate={SALE_CREATION_OPERATION_GATE} roles={["admin","manager","cashier"]} module="sales" level="FULL"><SalesInvoiceNew /></RequireRole></Shell></Route>
      {/* التصحيح: الكاشير يرفع طلباً صفريَّ الأثر من نفس شاشة البيع؛ مديرٌ مستقل يعتمد التنفيذ. */}
      <Route path="/invoices/:id/correct"><Shell><RequireRole canonicalGate={EDITOR_OPERATION_GATES.correction} gate={INVOICE_CORRECTION_GATE}><SalesInvoiceNew /></RequireRole></Shell></Route>
      <Route path="/invoices/:id"><Shell><RequireRole gate={INVOICE_LIST_GATE}><InvoiceDetail /></RequireRole></Shell></Route>
      <Route path="/quotations"><RedirectKeepQuery to="/crm?tab=quotations" /></Route>
      {/* إنشاء عرض السعر salesManagerProcedure(["manager"],"sales","FULL") — مرآة بوّابة الخادم (الكاشير كان يصل لمحرّر يفشل حفظه بـ403) */}
      <Route path="/quotations/new"><Shell><RequireRole operations={["quotations.create"]} gate={{ anyOf: [{ roles: ["manager"], module: "sales", level: "FULL" }, { roles: ["manager", "sales_rep"], module: "crm", level: "FULL" }] }}><QuotationNew /></RequireRole></Shell></Route>
      <Route path="/quotations/:id/edit"><Shell><RequireRole canonicalGate={EDITOR_OPERATION_GATES.quotation} gate={{ anyOf: [{ roles: ["manager"], module: "sales", level: "FULL" }, { roles: ["manager", "sales_rep"], module: "crm", level: "FULL" }] }}><QuotationNew /></RequireRole></Shell></Route>
      <Route path="/quotations/:id"><Shell><QuotationDetail /></Shell></Route>
      <Route path="/crm"><Shell><CrmHub /></Shell></Route>
      <Route path="/sales-pipeline"><RedirectKeepQuery to="/crm?tab=pipeline" /></Route>
      <Route path="/customers"><RedirectKeepQuery to="/crm?tab=customers" /></Route>
      <Route path="/customers/new"><Shell><RequireRole module="customers" level="FULL" operations={["customers.create"]}><CustomerNew /></RequireRole></Shell></Route>
      <Route path="/customers/:id/edit"><Shell><RequireRole roles={["manager", "sales_rep"]} module="crm" level="FULL" canonicalGate={EDITOR_OPERATION_GATES.customer}><CustomerEdit /></RequireRole></Shell></Route>
      <Route path="/returns"><Shell><RequireRole canonicalGate={RETURNS_WORKSPACE_GATE} roles={["admin","manager","cashier","accountant","auditor"]} module="sales" level="READ"><Returns /></RequireRole></Shell></Route>
      <Route path="/sales-returns/new"><Redirect to="/returns?tab=sales" /></Route>
      <Route path="/sales-returns"><RedirectKeepQuery to="/returns?tab=sales" /></Route>
      <Route path="/purchase-returns/new"><Redirect to="/returns?tab=purchases" /></Route>
      <Route path="/purchase-returns/:id"><Shell><RequireRole roles={["manager", "purchasing"]} module="purchases" level="FULL"><PurchaseReturnDetail /></RequireRole></Shell></Route>
      <Route path="/purchase-returns"><RedirectKeepQuery to="/returns?tab=purchases" /></Route>
      <Route path="/purchases"><Shell><RequireRole roles={["manager", "purchasing", "warehouse", "accountant", "auditor"]} module="purchases" level="READ"><PurchasesHub /></RequireRole></Shell></Route>
      <Route path="/purchases/new"><Shell><RequireRole operations={["purchases.createOrder"]} roles={["manager", "purchasing"]} module="purchases" level="FULL"><PurchaseNew /></RequireRole></Shell></Route>
      {/* توافق روابط قديمة فقط: لا توجد عملية استلام مستقلة؛ الاعتماد النهائي يرحّل الفاتورة كاملة. */}
      <Route path="/purchases/:id/receive">{(params) => <Redirect to={`/purchases/${params.id}`} />}</Route>
      <Route path="/purchases/:id/edit"><Shell><RequireRole canonicalGate={EDITOR_OPERATION_GATES.purchase} roles={["manager", "purchasing"]} module="purchases" level="FULL"><PurchaseEdit /></RequireRole></Shell></Route>
      <Route path="/purchases/goods-receipts"><Redirect to="/purchases" /></Route>
      <Route path="/purchases/supplier-invoices"><Redirect to="/purchases" /></Route>
      <Route path="/purchases/returns-governance"><Shell><RequireRole canonicalGate={PURCHASE_RETURNS_GOVERNANCE_GATE} roles={["manager", "purchasing"]} module="purchases" level="FULL"><PurchaseReturnsGovernance /></RequireRole></Shell></Route>
      <Route path="/purchase-requisitions"><RedirectKeepQuery to="/purchases?tab=requisitions" /></Route>
      <Route path="/purchases/supplier-payments"><Shell><RequireRole gate={SUPPLIER_PAYMENTS_GOVERNANCE_GATE}><SupplierPaymentsGovernance /></RequireRole></Shell></Route>
      <Route path="/purchases/charges"><Shell><RequireRole roles={["manager", "purchasing"]} module="purchases" level="FULL"><PurchaseChargesGovernance /></RequireRole></Shell></Route>
      <Route path="/purchases/integrity"><Shell><RequireRole roles={["manager", "purchasing"]} module="purchases" level="FULL"><PurchaseIntegrityCases /></RequireRole></Shell></Route>
      <Route path="/purchases/goods-receipt-reversals"><Shell><RequireRole roles={["manager", "purchasing"]} module="purchases" level="FULL"><GoodsReceiptReversalGovernance /></RequireRole></Shell></Route>
      <Route path="/purchases/supplier-invoice-approvals"><Shell><RequireRole operations={["supplierInvoiceApproval.pendingApprovals"]} gate={{ anyOf: [{ roles: ["manager", "purchasing"], module: "purchases", level: "FULL" }, { roles: ["manager", "accountant"], module: "treasury", level: "FULL" }] }}><SupplierInvoiceApprovalGovernance /></RequireRole></Shell></Route>
      {/* بعد المسارات الأخصّ عمداً: مسارٌ عامّ لا يبتلعها. */}
      <Route path="/purchases/:id"><Shell><RequireRole module="purchases" level="READ"><PurchaseOrderDetail /></RequireRole></Shell></Route>
      {/* استوديو المنتجات: مسار مباشر للتصوير والمعالجة بالذكاء — قبل /inventory لكي لا يبتلعه */}
      <Route path="/inventory/studio"><Shell><StudioRouteAccess><ProductImageStudio /></StudioRouteAccess></Shell></Route>
      <Route path="/inventory"><Shell><InventoryHub /></Shell></Route>
      <Route path="/stocktakes"><RedirectKeepQuery to="/inventory?tab=stocktakes" /></Route>
      <Route path="/stocktakes/new"><Shell><RequireRole module="inventory" level="FULL" operations={["stocktakes.create"]}><StocktakeNew /></RequireRole></Shell></Route>
      <Route path="/stocktakes/:id/remaining"><Shell><StocktakeRemaining /></Shell></Route>
      <Route path="/stocktakes/:id/review"><Shell><StocktakeReview /></Shell></Route>
      <Route path="/stocktakes/:id/report"><Shell><StocktakeReport /></Shell></Route>
      <Route path="/stocktakes/:id/sheets"><Shell><StocktakeCountSheets /></Shell></Route>
      <Route path="/stocktakes/:id"><Shell><StocktakeMonitor /></Shell></Route>
      <Route path="/inventory-movements"><RedirectKeepQuery to="/inventory?tab=movements" /></Route>
      <Route path="/transfers"><RedirectKeepQuery to="/inventory?tab=transfers" /></Route>
      <Route path="/work-orders"><Shell><RequireRole gate={WORK_ORDERS_HUB_GATE}><PrintHub /></RequireRole></Shell></Route>
      {/* إنشاء الخدمة دُمج في شاشة الاستقبال؛ الرابط القديم لا يفتح بوابة ثانية. */}
      <Route path="/work-orders/new"><Redirect to="/pos?mode=RECEPTION" /></Route>
      {/* إعادة توجيه قَديمة: /work-orders/reception ⇒ /pos?mode=RECEPTION */}
      <Route path="/work-orders/reception"><Redirect to="/pos?mode=RECEPTION" /></Route>
      <Route path="/work-orders/station"><RedirectKeepQuery to="/work-orders?tab=station" /></Route>
      <Route path="/inbox"><RedirectKeepQuery to="/crm?tab=inbox" /></Route>
      <Route path="/settings/integrations"><RedirectKeepQuery to="/settings?tab=integrations" /></Route>
      <Route path="/work-orders/:id"><Shell><RequireRole module="workorders" level="READ"><WorkOrderDetail /></RequireRole></Shell></Route>
      {/* ١٩/٨ (طلب المالك): **لكل مفهومٍ شاشةٌ واحدة**. كان `/reservations` يُحوَّل إلى طبقةٍ فوق
          شاشة الكاشير — فلا شاشةَ للحجوزات أصلاً، والبطاقةُ في الرئيسية تعيدك إلى الشاشة نفسها
          المزدحمة. استعادت شاشتَها (المكوّن يدعم الوضعين: `embedded` وغير المضمَّن). */}
      <Route path="/reservations"><Shell><ReservationsHub /></Shell></Route>
      {/* شاشتا المحطّة المفقودتان — كانتا لوحتين داخل السلّة بلا مسارٍ خاصّ بهما. */}
      {/* ش٦ — «مطلوب منّي الآن» على مسارٍ مسمّى. الوجهات القديمة نُقلت إلى مسارات الويب الفعلية،
          والوجهة الفاسدة تسقط إلى مسار غير معرّف حتى يبقى خلل الربط مرئيًا. */}
      <Route path="/my-work"><Shell><MyWork /></Shell></Route>
      {/* محطة إنشاء الطلب تبقى في POS على /reception؛ ما بعد التثبيت يجتمع هنا في مركز خفيف. */}
      <Route path="/reception/operations"><Shell><RequireRole gate={RECEPTION_STATION_GATE}><ReceptionOperationsHub /></RequireRole></Shell></Route>
      {/* الروابط التاريخية تبقى صالحة وتحفظ section/invoice وأي سياق وارد. */}
        {/* استعادة الشاشات المستقلة لمحطة الاستقبال بناءً على طلب المستخدم */}
        <Route path="/reception/orders"><Shell><RequireRole gate={RECEPTION_STATION_GATE}><ReceptionOrdersPage /></RequireRole></Shell></Route>
        <Route path="/reception/invoices"><Shell><RequireRole gate={RECEPTION_INVOICES_GATE}><ReceptionInvoicesPage /></RequireRole></Shell></Route>
        <Route path="/reception/workflow"><Shell><RequireRole gate={RECEPTION_WORKFLOW_GATE}><ReceptionWorkflowPage /></RequireRole></Shell></Route>
        <Route path="/reception/handover"><Shell><RequireRole gate={RECEPTION_HANDOVER_GATE}><ReceptionHandoverPage /></RequireRole></Shell></Route>
        <Route path="/reception/drafts"><Shell><RequireRole gate={RECEPTION_STATION_GATE}><ReceptionDraftsPage /></RequireRole></Shell></Route>
      <Route path="/production"><RedirectKeepQuery to="/work-orders?tab=production" /></Route>
      <Route path="/production/new"><Shell><RequireRole operations={["production.create"]} roles={["manager"]} module="inventory" level="FULL"><ProductionNew /></RequireRole></Shell></Route>
      <Route path="/production/:id"><Shell><RequireRole roles={["manager"]} module="inventory" level="FULL"><ProductionDetail /></RequireRole></Shell></Route>
      <Route path="/production-recipes"><RedirectKeepQuery to="/work-orders?tab=recipes" /></Route>
      <Route path="/assets"><Shell><RequireRole roles={["admin","manager"]} module="assets"><AssetsHub /></RequireRole></Shell></Route>
      <Route path="/assets/new"><Shell><RequireRole operations={["assets.create"]} roles={["admin","manager"]} module="assets"><AssetNew /></RequireRole></Shell></Route>
      <Route path="/assets/register"><RedirectKeepQuery to="/assets?tab=register" /></Route>
      <Route path="/assets/custody-report"><RedirectKeepQuery to="/assets?tab=custody" /></Route>
      <Route path="/assets/disposal-log"><RedirectKeepQuery to="/assets?tab=disposal" /></Route>
      <Route path="/assets/:id/edit"><Shell><RequireRole canonicalGate={EDITOR_OPERATION_GATES.asset} roles={["admin","manager"]} module="assets"><AssetEdit /></RequireRole></Shell></Route>
      <Route path="/assets/:id"><Shell><RequireRole roles={["admin","manager"]} module="assets"><AssetDetail /></RequireRole></Shell></Route>
      <Route path="/hr"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="hr" level="READ"><HrHub /></RequireRole></Shell></Route>
      <Route path="/hr/employees"><RedirectKeepQuery to="/hr?tab=employees" /></Route>
      <Route path="/hr/employees/new"><Shell><RequireRole roles={["admin","manager"]} module="hr" level="FULL"><EmployeeNew /></RequireRole></Shell></Route>
      <Route path="/hr/employees/:id/edit"><Shell><RequireRole canonicalGate={EDITOR_OPERATION_GATES.employee} roles={["admin","manager"]} module="hr" level="FULL"><EmployeeNew /></RequireRole></Shell></Route>
      <Route path="/hr/employees/:id"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="hr" level="READ"><EmployeeDetail /></RequireRole></Shell></Route>
      {/* تصفية خروج الموظف — قراءةٌ فقط تجمع ذمّته عبر ستّ وحدات قبل إنهاء الخدمة. */}
      <Route path="/hr/offboarding"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="hr" level="READ"><EmployeeOffboarding /></RequireRole></Shell></Route>
      {/* قسيمة الراتب الإلكترونية — خدمة ذاتية لكل موظف مسجل الدخول للاطلاع على كشف راتبه وطباعته */}
      <Route path="/hr/payslip/:runId"><Shell><HrPayslip /></Shell></Route>
      <Route path="/hr/attendance"><RedirectKeepQuery to="/hr?tab=attendance" /></Route>
      <Route path="/hr/payroll"><RedirectKeepQuery to="/hr?tab=payroll" /></Route>
      <Route path="/hr/leaves"><RedirectKeepQuery to="/hr?tab=leaves" /></Route>
      <Route path="/hr/recruitment"><RedirectKeepQuery to="/hr?tab=recruitment" /></Route>
      <Route path="/hr/devices"><RedirectKeepQuery to="/hr?tab=devices" /></Route>
      <Route path="/hr/advances"><RedirectKeepQuery to="/hr?tab=advances" /></Route>
      <Route path="/hr/promotions"><RedirectKeepQuery to="/hr?tab=promotions" /></Route>
      <Route path="/hr/remediation"><RedirectKeepQuery to="/hr?tab=remediation" /></Route>
      <Route path="/commissions"><RedirectKeepQuery to="/hr?tab=commissions" /></Route>
      <Route path="/employees/new"><RedirectKeepQuery to="/hr/employees/new" /></Route>
      {/* أُدمجت في وحدة الخزينة (TreasuryHub) — إعادة توجيه تَحفظ الروابط القديمة */}
      <Route path="/expenses"><RedirectKeepQuery to="/treasury?tab=expenses" /></Route>
      <Route path="/expenses/new"><Shell><RequireRole operations={["expenses.create"]} roles={["admin","manager","accountant","cashier"]} module="expenses" level="FULL"><ExpenseNew /></RequireRole></Shell></Route>
      <Route path="/vouchers"><RedirectKeepQuery to="/treasury?tab=vouchers" /></Route>
      <Route path="/vouchers/receipt/new"><Shell><RequireRole operations={["vouchers.create"]} roles={["admin","manager","accountant"]} module="treasury" level="FULL"><VoucherReceiptNew /></RequireRole></Shell></Route>
      <Route path="/vouchers/payment/new"><Shell><RequireRole operations={["vouchers.create"]} roles={["admin","manager","accountant"]} module="treasury" level="FULL"><VoucherPaymentNew /></RequireRole></Shell></Route>
      {/* «محاسب» ينشئ السندات (المسارات أعلاه) وبوّابةُ الخادم لفئاتها تشمله (treasuryGlobalProcedure)،
          لكن حارس المسار كان يُسقطه ⇒ «لا تملك صلاحية» على الشاشة الوحيدة التي تُنشئ الفئة الإلزامية. */}
      <Route path="/voucher-categories"><RedirectKeepQuery to="/treasury?tab=voucher-categories" /></Route>
      <Route path="/expense-categories"><RedirectKeepQuery to="/treasury?tab=expense-categories" /></Route>
      <Route path="/shifts"><RedirectKeepQuery to="/treasury?tab=shifts" /></Route>
      <Route path="/treasury"><Shell><TreasuryHub /></Shell></Route>
      <Route path="/card-account"><Shell><RequireRole operations={["cardAccount.summary"]} roles={["admin","manager","accountant","auditor"]} module="reports"><CardAccount /></RequireRole></Shell></Route>
      <Route path="/exchange"><Shell><RequireRole operations={["exchange.list"]} roles={["admin","manager","accountant"]} module="treasury"><ExchangeHub /></RequireRole></Shell></Route>
      <Route path="/treasury/transfers"><RedirectKeepQuery to="/treasury?tab=transfers" /></Route>
      <Route path="/delivery"><Shell><RequireRole roles={["admin","manager","accountant","cashier","auditor"]} module="store"><DeliveryCenter /></RequireRole></Shell></Route>
      {/* شاشة المندوب الذاتية «توصيلاتي» (courier فقط + منح صريح لوحدة courier؛ admin يعبُر). */}
      <Route path="/my-deliveries"><Shell><RequireRole roles={["courier"]} module="courier" level="READ"><MyDeliveries /></RequireRole></Shell></Route>
      {/* الجهة الإدارية للمتجر الإلكتروني: تثبيت الطلبات + طباعة الملصق (منفصل عن /store العلني). */}
      <Route path="/store-admin"><Shell><RequireRole roles={["admin","manager","cashier","sales_rep","accountant","auditor"]} module="store" level="READ"><StoreHub /></RequireRole></Shell></Route>
      <Route path="/delivery/parties"><RedirectKeepQuery to="/delivery?tab=parties-hub" /></Route>
      <Route path="/reports"><Shell><ReportsHub /></Shell></Route>
      <Route path="/chart-of-accounts"><Shell><RequireRole operations={["accounts.tree"]} roles={["admin","manager","accountant","auditor"]} module="reports"><ChartOfAccounts /></RequireRole></Shell></Route>
      <Route path="/statutory-accounting"><Shell><RequireRole operations={["statutoryAccounting.profiles", "statutoryAccounting.readiness"]} roles={["admin","manager","accountant","auditor"]} module="reports"><StatutoryAccounting /></RequireRole></Shell></Route>
      <Route path="/zakat-sadaqah"><Shell><RequireRole operations={["zakatSadaqah.overview"]} roles={["admin","manager","accountant"]} module="reports"><ZakatSadaqahHub /></RequireRole></Shell></Route>
      <Route path="/journal"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><JournalEntriesList /></RequireRole></Shell></Route>
      <Route path="/journal/new"><Shell><RequireRole operations={["accounts.createManualJournal"]} roles={["admin","manager","accountant"]} module="reports"><JournalEntryNew /></RequireRole></Shell></Route>
      {/* مسارات التقارير: module="reports" ⇒ المنح الصريح للتقارير يفتحها لأي دور (مرآة
          reportViewerProcedure)، وقوائم الأدوار وُسِّعت لتطابق SECTION_ROLES في مركز التقارير
          (المحاسب/المدقّق كانا مصدودَين واجهياً رغم سماح الخادم — تحقيق ٦/٧). */}
      <Route path="/reports/credit-exposure"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><CreditExposureReport /></RequireRole></Shell></Route>
      <Route path="/reports/catalog-anomalies"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="catalogAnomalies"><CatalogAnomalies /></RequireRole></Shell></Route>
      <Route path="/reports/profit-loss"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><ProfitLoss /></RequireRole></Shell></Route>
      <Route path="/reports/general-ledger"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><GeneralLedger /></RequireRole></Shell></Route>
      <Route path="/reports/trial-balance"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><TrialBalance /></RequireRole></Shell></Route>
      <Route path="/reports/balance-sheet"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><BalanceSheet /></RequireRole></Shell></Route>
      <Route path="/reports/cash-flow"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><CashFlow /></RequireRole></Shell></Route>
      <Route path="/reports/sales-register"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><SalesRegister /></RequireRole></Shell></Route>
      <Route path="/reports/sales-by-dimension"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><SalesByDimension /></RequireRole></Shell></Route>
      <Route path="/reports/profitability"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><ProfitabilityReport /></RequireRole></Shell></Route>
      {/* كل تقارير reportViewerProcedure على قائمة موحّدة [manager/accountant/auditor] + منح صريح
          (module="reports") — تطابق بوّابة الخادم بعد مراجعة ٦/٧؛ warehouse/purchasing يصلانها
          بمنح صريح لا بالقالب (لئلا تُعرَض روابط يحجبها الخادم). */}
      <Route path="/reports/purchases"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><PurchasesReport /></RequireRole></Shell></Route>
      <Route path="/reports/purchase-register"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><PurchaseRegister /></RequireRole></Shell></Route>
      <Route path="/reports/aging-detail"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><ArApAgingDetail /></RequireRole></Shell></Route>
      <Route path="/reports/inventory-valuation"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><InventoryValuation /></RequireRole></Shell></Route>
      <Route path="/reports/stock-status"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><StockStatus /></RequireRole></Shell></Route>
      <Route path="/reports/inventory-ops"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><InventoryOpsReport /></RequireRole></Shell></Route>
      <Route path="/reports/item-ledger"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><ItemLedger /></RequireRole></Shell></Route>
      <Route path="/reports/abc"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><AbcAnalysis /></RequireRole></Shell></Route>
      <Route path="/reports/treasury"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><TreasuryReport /></RequireRole></Shell></Route>
      <Route path="/reports/expenses"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><ExpensesReport /></RequireRole></Shell></Route>
      <Route path="/reports/anomaly-watch"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><AnomalyWatch /></RequireRole></Shell></Route>
      {/* ش٥ أوفلاين: تقرير المبيعات الملتقطة دون اتصال — مرآة بوّابة offline.salesReport (reportViewer). */}
      <Route path="/reports/offline-sales"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><OfflineSalesReport /></RequireRole></Shell></Route>
      <Route path="/reports/cash-orphans"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><CashOrphanReport /></RequireRole></Shell></Route>
      <Route path="/reports/cash-remediation"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><CashRemediation /></RequireRole></Shell></Route>
      <Route path="/reports/day-close"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><RequireRole roles={["admin","manager","accountant","auditor"]} module="treasury"><DayCloseReport /></RequireRole></RequireRole></Shell></Route>
      {/* تدقيق ١٧/٧: أُضيف accountant — الخادم reportViewerProcedure يخوّله فكان محجوباً واجهياً فقط. */}
      <Route path="/reports/production"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><ProductionReport /></RequireRole></Shell></Route>
      <Route path="/reports/work-orders"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><WorkOrdersReport /></RequireRole></Shell></Route>
      {/* تقارير مركز واتساب (S6، T6.2) — الأربعة خلف reportViewerProcedure (استجابة/حلّ + أحجام
          موظفين + CSAT + أداء الحملات)، مرآة بقية مسارات reports أعلاه. */}
      <Route path="/reports/whatsapp-hub"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><WhatsappHubReport /></RequireRole></Shell></Route>
      {/* تقارير الموارد البشرية تستدعي راوترات hr (requireModule("hr","READ")) لا reports —
          فتُبوَّب بوحدة hr كي يفتحها مَن مُنح الموارد البشرية لا مَن مُنح التقارير (مراجعة Codex).
          قائمة الأدوار = حاملو hr قالبياً (accountant/auditor قالباهما hr=READ) — مرآة بوّابة
          الخادم التي بلا قائمة أدوار. */}
      <Route path="/reports/payroll"><Shell><RequireOwner><PayrollReport /></RequireOwner></Shell></Route>
      <Route path="/reports/self-approvals"><Shell><RequireOwner><SelfApprovalAudit /></RequireOwner></Shell></Route>
      <Route path="/reports/attendance-monthly"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="hr" level="READ"><MonthlyAttendanceReport /></RequireRole></Shell></Route>
      <Route path="/reports/attendance"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="hr" level="READ"><AttendanceReport /></RequireRole></Shell></Route>
      <Route path="/reports/leaves"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="hr" level="READ"><LeaveReport /></RequireRole></Shell></Route>
      <Route path="/reports/hr-changes"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="hr" level="READ"><HrChangesReport /></RequireRole></Shell></Route>
      {/* لوحة المؤشّرات التنفيذية أُدمجت في كوكبِت «مركز التقارير» (ReportsOverview) — إعادة توجيه تَحفظ الروابط القديمة. */}
      <Route path="/reports/executive"><Redirect to="/reports" /></Route>
      <Route path="/sales-report"><Redirect to="/reports/sales-hub" /></Route>
      <Route path="/reports/sales-hub"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><SalesReportsHub /></RequireRole></Shell></Route>
      <Route path="/reports/aging-hub"><Shell><RequireRole roles={["admin","manager","accountant","auditor"]} module="reports"><AgingReportsHub /></RequireRole></Shell></Route>
      {/* التذكيرات ليست تقارير قراءة — راوتراها على وحدتَي العملاء/الموردين بمستوى FULL. */}
      <Route path="/reports/ar-reminders"><Shell><RequireRole roles={["admin","manager","accountant"]} module="collections" level="FULL"><ARReminders /></RequireRole></Shell></Route>
      <Route path="/reports/ap-reminders"><Shell><RequireRole roles={["admin","manager","purchasing"]} module="suppliers" level="FULL"><APReminders /></RequireRole></Shell></Route>
      {/* توافق الروابط المباشرة السابقة للتذكيرات */}
      <Route path="/ar-reminders"><Redirect to="/reports/ar-reminders" /></Route>
      <Route path="/ap-reminders"><Redirect to="/reports/ap-reminders" /></Route>
      {/* أُدمجت في محور CRM (CrmHub) — إعادة توجيه تَحفظ الروابط القديمة */}
      {/* تدقيق ١٧/٧: توجيه مباشر لـ/crm — كان يمرّ عبر /customers الذي يُعيد التوجيه لـ/crm?tab=customers
          فيُسقط tab ومعرّف العميل (?id=) ⇒ يهبط المستخدم على قائمة العملاء بدل الكشف/الأعمار. */}
      <Route path="/ar-aging"><RedirectKeepQuery to="/crm?tab=aging" /></Route>
      <Route path="/customers-statement"><RedirectKeepQuery to="/crm?tab=statement" /></Route>
      <Route path="/suppliers"><Shell><SuppliersHub /></Shell></Route>
      <Route path="/gifts"><Shell><RequireRole roles={["admin", "manager", "accountant", "warehouse", "purchasing", "auditor"]} module="gifts" level="READ"><GiftsHub /></RequireRole></Shell></Route>
      <Route path="/digital-cards"><Shell><RequireRole roles={["admin", "manager", "accountant", "auditor"]} module="digital_cards" level="READ"><DigitalCardsHub /></RequireRole></Shell></Route>
      {/* المسار المُسمّى في وثيقة التصميم §٧.٢ — تبويبٌ داخل محور البطاقات */}
      <Route path="/digital-cards/pricing"><RedirectKeepQuery to="/digital-cards?tab=pricing" /></Route>
      <Route path="/suppliers/new"><Shell><RequireRole module="suppliers" level="FULL" operations={["suppliers.create"]}><SupplierNew /></RequireRole></Shell></Route>
      <Route path="/suppliers/:id/edit"><Shell><RequireRole module="suppliers" level="FULL" canonicalGate={EDITOR_OPERATION_GATES.supplier}><SupplierEdit /></RequireRole></Shell></Route>
      {/* أُدمجت في وحدة الموردين (SuppliersHub) — إعادة توجيه تَحفظ الروابط القديمة */}
      <Route path="/ap-aging"><RedirectKeepQuery to="/suppliers?tab=aging" /></Route>
      <Route path="/suppliers-statement"><RedirectKeepQuery to="/suppliers?tab=statement" /></Route>
      <Route path="/company-profile"><RedirectKeepQuery to="/settings?tab=profile" /></Route>
      <Route path="/kiosk-devices"><RedirectKeepQuery to="/settings?tab=devices" /></Route>
      <Route path="/shelf-qr"><RedirectKeepQuery to="/settings?tab=shelf-qr" /></Route>
      <Route path="/users"><RedirectKeepQuery to="/settings?tab=users" /></Route>
      {/* إدارة المستخدمين admin حصراً (userRouter كله adminProcedure) — كانت الواجهة تسمح
          للمدير بفتح الشاشة ثم يفشل كل استعلام/حفظ برسالة «ليست لديك صلاحية» (تحقيق ٦/٧). */}
      <Route path="/users/new"><Shell><RequireRole roles={["admin"]}><UserNew /></RequireRole></Shell></Route>
      <Route path="/users/:id/edit"><Shell><RequireRole roles={["admin"]}><UserEdit /></RequireRole></Shell></Route>
      <Route path="/roles"><RedirectKeepQuery to="/settings?tab=roles" /></Route>
      <Route path="/roles/new"><Shell><RequireRole roles={["admin"]}><RoleEdit /></RequireRole></Shell></Route>
      <Route path="/roles/:id/edit"><Shell><RequireRole roles={["admin"]}><RoleEdit /></RequireRole></Shell></Route>
      <Route path="/account"><Shell><Account /></Shell></Route>
      <Route path="/announcements"><Shell><RequireRole roles={["admin","manager","auditor"]} module="announcements" level="READ"><Announcements /></RequireRole></Shell></Route>
      <Route path="/audit"><Shell><RequireRole gate={AUDIT_LOGS_GATE}><AuditLogs /></RequireRole></Shell></Route>
      <Route path="/closing"><Shell><RequireRole gate={CLOSING_ENTRY_GATE}><ClosingHub /></RequireRole></Shell></Route>
      <Route path="/period-lock"><RedirectKeepQuery to="/closing?tab=period" /></Route>
      <Route path="/credit-approvals"><RedirectKeepQuery to="/closing?tab=credit" /></Route>
      <Route path="/year-end"><RedirectKeepQuery to="/closing?tab=yearend" /></Route>
      <Route path="/wip-report"><RedirectKeepQuery to="/closing?tab=wip" /></Route>
      <Route path="/reconcile"><RedirectKeepQuery to="/closing?tab=reconcile" /></Route>
      <Route path="/settings"><Shell><RequireRole gate={ADMIN_SETTINGS_HUB_GATE}><AdminHub /></RequireRole></Shell></Route>
      <Route><Shell><NotFound /></Shell></Route>
    </Switch>
    </Suspense>
    {/* محطة القرآن الكريم الموسعة — تفتح كدرج جانبي عند الطلب من أي شاشة */}
    <DeferredQuranStationDrawer />
    </ErrorBoundary>
    </QuranAudioProvider>
    </MotionConfig>
  );
}

function DeferredQuranStationDrawer() {
  const { drawerOpen } = useQuranAudio();
  const [hasOpened, setHasOpened] = useState(false);
  useEffect(() => {
    if (drawerOpen) setHasOpened(true);
  }, [drawerOpen]);
  if (!hasOpened && !drawerOpen) return null;
  return (
    <Suspense fallback={null}>
      <QuranStationDrawer />
    </Suspense>
  );
}
