import type { LucideIcon } from "lucide-react";
import {
  BarChart3, Boxes, Briefcase, Building2, CalendarClock, ClipboardCheck, CreditCard, DollarSign,
  FileCheck2, FileEdit, Gift, HeartHandshake, Images, Landmark, ListChecks, Lock, Package, PackageCheck, Printer,
  Receipt, RotateCcw, ScanLine, Server, Settings, ShoppingCart, Store, Truck, Users, Wallet,
  WalletCards, BellRing,
} from "lucide-react";
import { ADMIN_SETTINGS_HUB_GATE, AUDIT_LOGS_GATE, CASHIER_NAV_PATHS, CLOSING_ENTRY_GATE, CONTENT_DRAFTS_GATE, INVOICE_LIST_GATE, RETURNS_WORKSPACE_GATE, WORK_ORDERS_HUB_GATE, canSeeGate, type RoleGate } from "@/lib/navVisibility";
import { STUDIO_ACCESS_ROLES, type PermissionMap } from "@shared/permissions";
import type { OperationPolicy } from "@shared/operationPermissions";

export type AppSectionId = 1 | 2 | 3 | 4 | 5;

/**
 * سجلّ الوحدات الظاهرة للمستخدم. إضافة وحدة هنا تكفي لإظهارها في التنقّل وبطاقة لوحة التحكم؛
 * الصلاحيات نفسها تُستهلك في الموضعين، فلا تنشأ شاشة متاحة في القائمة ومفقودة من الرئيسية.
 */
export type ApplicationModule = RoleGate & {
  id: string;
  href: string;
  label: string;
  description: string;
  section: AppSectionId;
  icon: LucideIcon;
};

export const APPLICATION_MODULES: readonly ApplicationModule[] = [
  { id: "pos", href: "/pos", label: "نقطة البيع", description: "مبيعات وورديات", section: 1, icon: ShoppingCart, anyOf: [
    { module: "sales", level: "FULL" },
    { module: "pos", level: "FULL" },
    { module: "workorders", level: "FULL" },
  ] },
  { id: "priceChecker", href: "/price-checker", label: "قارئ الأسعار", description: "فحص السعر والرصيد بالباركود", section: 1, icon: ScanLine, module: "products" },
  {
    id: "workOrders",
    href: "/work-orders",
    label: "المطبعة والإنتاج",
    description: "أوامر الشغل والتخصيص",
    section: 4,
    icon: Printer,
    ...WORK_ORDERS_HUB_GATE,
  },
  { id: "crm", href: "/crm", label: "العملاء والعمليات", description: "رعاية الزبائن والمبيعات والتسويق والتحصيل", section: 1, icon: Users, module: "crm" },
  { id: "reservations", href: "/reservations", label: "الحجوزات", description: "حجز المواد للزبائن ومتابعة المهل", section: 1, icon: CalendarClock, module: "reservations" },
  { id: "myWork", href: "/my-work", label: "مطلوب مني الآن", description: "قرارات ومهام تنتظر الإجراء", section: 4, icon: ClipboardCheck },
  { id: "sales", href: "/invoices", label: "المبيعات", description: "فواتير ومدفوعات", section: 1, icon: Receipt, ...INVOICE_LIST_GATE },
  {
    id: "returns",
    href: "/returns",
    label: "بوابة المرتجعات",
    description: "إرجاع الفواتير والأصناف",
    section: 1,
    icon: RotateCcw,
    ...RETURNS_WORKSPACE_GATE,
  },
  { id: "treasury", href: "/treasury", label: "الخزينة والمدفوعات", description: "أرصدة وسندات وتحويلات", section: 3, icon: Wallet, roles: ["manager", "accountant", "cashier", "auditor"], module: "treasury" },
  { id: "cardAccount", href: "/card-account", label: "حساب البطاقة/البنك", description: "أرصدة وتسويات البطاقة", section: 3, icon: CreditCard, operations: ["cardAccount.summary"], roles: ["admin", "manager", "accountant", "auditor"], module: "reports" },
  { id: "delivery", href: "/delivery", label: "التوصيل", description: "طرود وشركات ومناديب وتحصيل المبالغ", section: 4, icon: Truck, roles: ["admin", "manager", "accountant", "cashier", "auditor"], module: "store" },
  { id: "myDeliveries", href: "/my-deliveries", label: "توصيلاتي", description: "طلبات المندوب ومسار التسليم", section: 4, icon: PackageCheck, roles: ["courier"], module: "courier" },
  { id: "store", href: "/store-admin", label: "طلبات المتجر", description: "طلبات وبنرات وإعدادات", section: 4, icon: Store, roles: ["admin", "manager", "cashier", "sales_rep", "accountant", "auditor"], module: "store" },
  { id: "productStudio", href: "/catalog/image-studio", label: "استوديو المنتجات", description: "صور المنتجات والكتالوج", section: 4, icon: Images, roles: STUDIO_ACCESS_ROLES, module: "productStudio" },
  { id: "contentDrafts", href: "/products/content-drafts", label: "مسودّات المحتوى", description: "مراجعة المحتوى المقترح للمنتجات", section: 4, icon: FileEdit, ...CONTENT_DRAFTS_GATE },
  { id: "inventory", href: "/inventory", label: "المخزون والبضاعة", description: "الأرصدة والتسويات", section: 2, icon: Boxes, module: "inventory" },
  { id: "purchases", href: "/purchases", label: "المشتريات", description: "الفواتير والاعتمادات والترحيل التلقائي", section: 2, icon: Package, module: "purchases" },
  { id: "suppliers", href: "/suppliers", label: "الموردون", description: "إدارة الموردين وذممهم", section: 2, icon: Building2, module: "suppliers" },
  { id: "gifts", href: "/gifts", label: "الهدايا والمجانيات", description: "الحوافز والهدايا المجانية", section: 2, icon: Gift, roles: ["admin", "manager", "accountant", "warehouse", "purchasing", "auditor"], module: "gifts" },
  { id: "digitalCards", href: "/digital-cards", label: "البطاقات الرقمية", description: "مخزون وتسليم البطاقات", section: 2, icon: WalletCards, roles: ["admin", "manager", "accountant", "auditor"], module: "digital_cards" },
  { id: "reports", href: "/reports", label: "التقارير والكشوفات", description: "مالية وتشغيلية ورقابية", section: 3, icon: BarChart3, module: "reports" },
  { id: "chartOfAccounts", href: "/chart-of-accounts", label: "شجرة الحسابات", description: "دليل الحسابات والهيكل المالي", section: 3, icon: Landmark, operations: ["accounts.tree"], roles: ["admin", "manager", "accountant", "auditor"], module: "reports" },
  { id: "statutoryAccounting", href: "/statutory-accounting", label: "الدليل المحاسبي النظامي", description: "تقارير وخرائط الامتثال المحاسبي", section: 3, icon: FileCheck2, operations: ["statutoryAccounting.profiles", "statutoryAccounting.readiness"], roles: ["admin", "manager", "accountant", "auditor"], module: "reports" },
  { id: "zakatSadaqah", href: "/zakat-sadaqah", label: "الزكاة والصدقة", description: "صندوق الصدقة المحمي بالربح وزكاة رأس المال", section: 3, icon: HeartHandshake, operations: ["zakatSadaqah.overview"], roles: ["admin", "manager", "accountant"], module: "reports" },
  { id: "exchange", href: "/exchange", label: "الصيرفة", description: "صرف وتسوية العملات", section: 3, icon: DollarSign, operations: ["exchange.list"], roles: ["admin", "manager", "accountant"], module: "treasury" },
  { id: "assets", href: "/assets", label: "الأصول الثابتة", description: "سجلّ وإهلاك وعهدة", section: 5, icon: Server, managerOnly: true, module: "assets" },
  { id: "announcements", href: "/announcements", label: "إعلانات وتوجيهات الشركة", description: "شريط التبليغات العاجلة وتوجيهات الكادر والإقرارات", section: 5, icon: BellRing, roles: ["admin", "manager", "auditor"], module: "announcements" },
  { id: "hr", href: "/hr", label: "الموارد البشرية", description: "موظفون وحضور ورواتب", section: 5, icon: Briefcase, roles: ["admin", "manager", "accountant", "auditor"], module: "hr" },
  { id: "closing", href: "/closing", label: "الإقفال والرَقابة", description: "فترات واعتمادات وتوافق", section: 5, icon: Lock, ...CLOSING_ENTRY_GATE },
  { id: "audit", href: "/audit", label: "سجل التدقيق", description: "الحركات والتغييرات وهوية منفّذها", section: 5, icon: ListChecks, ...AUDIT_LOGS_GATE },
  { id: "settings", href: "/settings", label: "الإدارة والإعدادات", description: "فروع وأدوار وتكاملات", section: 5, icon: Settings, ...ADMIN_SETTINGS_HUB_GATE },
] as const;

export const APPLICATION_MODULE_IDS = new Set(APPLICATION_MODULES.map((module) => module.id));

const SUBROUTE_MODULE_OVERRIDES: readonly (readonly [prefix: string, moduleId: string])[] = [
  ["/inventory/studio", "productStudio"],
  ["/products/content-drafts", "contentDrafts"],
  ["/products", "inventory"],
  ["/stocktakes", "inventory"],
  ["/my-stocktake", "inventory"],
  ["/transfers", "inventory"],
  ["/inventory-movements", "inventory"],
  ["/categories", "inventory"],
  ["/barcode-labels", "inventory"],
  ["/labels", "inventory"],
  ["/price-waves", "inventory"],
  ["/sales-report", "reports"],
  ["/sales-returns", "returns"],
  ["/sales-pipeline", "crm"],
  ["/sales", "sales"],
  ["/quotations", "crm"],
  ["/customers-statement", "crm"],
  ["/customers", "crm"],
  ["/offers", "crm"],
  ["/inbox", "crm"],
  ["/ar-aging", "crm"],
  ["/purchase-returns", "returns"],
  ["/purchase-requisitions", "purchases"],
  ["/ap-aging", "suppliers"],
  ["/suppliers-statement", "suppliers"],
  ["/production-recipes", "workOrders"],
  ["/production", "workOrders"],
  ["/print-pos", "workOrders"],
  ["/print-studio", "workOrders"],
  ["/reception", "workOrders"],
  ["/expenses", "treasury"],
  ["/expense-categories", "treasury"],
  ["/vouchers", "treasury"],
  ["/voucher-categories", "treasury"],
  ["/shifts", "treasury"],
  ["/journal", "chartOfAccounts"],
  ["/ar-reminders", "reports"],
  ["/ap-reminders", "reports"],
  ["/period-lock", "closing"],
  ["/credit-approvals", "closing"],
  ["/year-end", "closing"],
  ["/wip-report", "closing"],
  ["/reconcile", "closing"],
  ["/users", "settings"],
  ["/roles", "settings"],
  ["/company-profile", "settings"],
  ["/kiosk-devices", "settings"],
  ["/shelf-qr", "settings"],
  ["/account", "settings"],
  ["/commissions", "hr"],
  ["/employees", "hr"],
];

const MODULES_BY_HREF_SPECIFICITY = [...APPLICATION_MODULES].sort(
  (left, right) => right.href.length - left.href.length,
);

function matchesRoutePrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** يحل المسار الحالي (pathname) إلى معرّف إحدى الوحدات الـ 31 المعتمدة إن طابقها أو طابق مساراً فرعياً تابعاً لها. */
export function resolveModuleIdForPath(pathname: string | null | undefined): string | null {
  if (!pathname) return null;
  const cleanPath = (pathname.split(/[?#]/, 1)[0] || "/").replace(/\/+$/, "") || "/";
  if (cleanPath === "/") return null;

  for (const [prefix, moduleId] of SUBROUTE_MODULE_OVERRIDES) {
    if (matchesRoutePrefix(cleanPath, prefix)) return moduleId;
  }

  for (const module of MODULES_BY_HREF_SPECIFICITY) {
    if (matchesRoutePrefix(cleanPath, module.href)) return module.id;
  }

  return null;
}

/** يعيد مسار أيقونة Nano Banana 3D (`/icons/home/<moduleId>.webp`) الموافقة للمسار الحالي، أو `null` خارج صفحات الوحدات. */
export function resolveModuleIconSrc(pathname: string | null | undefined): string | null {
  const moduleId = resolveModuleIdForPath(pathname);
  return moduleId ? `/icons/home/${moduleId}.webp` : null;
}

/** Canonical delegation chooses visible modules; focused legacy menus retain their historical shortcuts. */
export function visibleApplicationModules(
  role: string | null | undefined,
  permissionsOverride?: PermissionMap | null,
  operationPolicy?: OperationPolicy | null,
  focused = false,
) {
  return APPLICATION_MODULES.filter((module) => {
    if (focused) {
      if (role === "courier" && !operationPolicy && !module.roles?.includes("courier")) return false;
      if (role === "cashier" && !CASHIER_NAV_PATHS.includes(module.href)) return false;
    }
    return canSeeGate(module, role, permissionsOverride, operationPolicy);
  });
}
