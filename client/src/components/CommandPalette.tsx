// بحث شامل بـCtrl+K — وصول فوري لأي صفحة + بحث ذرّي عبر كل وحدات النظام
// (منتجات/فواتير/عروض أسعار/مشتريات/طلبات خدمة/عملاء/موردين/مصاريف) بنقرة واحدة.
//
// النمط مكتشَف تلقائياً على الخادم (`globalSearch.search`):
//  - أرقام صرفة ٨-١٤ ⇒ باركود (تطابق دقيق على productUnits.barcode + أرقام وثائق)
//  - بادئة `INV-/QT-/PO-/WO-/SR-/PR-` ⇒ مُعرّف وثيقة
//  - رقم قصير «9164» ⇒ يطابق رقم وثيقة جزئياً
//  - هاتف بـ`+` ⇒ يبحث في customers.phone وأخواته
//  - نص ⇒ بحث جزئي ذكي بتطبيع عربي
//
// RBAC وعزل الفرع يجريان في الخادم: الكاشير لا يرى موردين/مشتريات/مصاريف،
// ولا يرى فواتير الفروع الأخرى. لا تسريب بيانات عبر العميل (بخلاف النسخة السابقة).
//
// يُركَّب مرّة في الجذر (main.tsx). يفتح بـCtrl+K أو ⌘K أو `/`، يُغلق بـEsc.

import { keepPreviousData } from "@tanstack/react-query";
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator,
} from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { SEARCH_OPEN_EVENT } from "@/lib/searchEvents";
import {
  Boxes, CheckCircle2, Contact, FileText, Inbox as InboxIcon, LayoutDashboard, Package, Printer, Receipt, RotateCcw, ScanLine, ShoppingCart, Truck, UserCog, Users, Wallet, Wrench, X,
} from "lucide-react";
import { CameraScanner } from "@/components/scan/CameraScanner";
import { useBarcodeScanner } from "@/hooks/useBarcodeScanner";
import { useBarcodeInput } from "@/hooks/useBarcodeInput";
import { playReadyBeep } from "@/lib/notifyBeep";
import { ACTION_LABELS } from "@shared/actionLabels";
import { normalizeArabicSearch } from "@shared/storefrontSearchNormalize";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import {
  canSeeGate,
  INVOICE_LIST_GATE,
  RECEPTION_STATION_GATE,
  RETURNS_WORKSPACE_GATE,
  WORK_ORDERS_HUB_GATE,
  type RoleGate,
} from "@/lib/navVisibility";
import { visibleApplicationModules } from "@/lib/moduleRegistry";
import type { PermissionMap } from "@shared/permissions";

/**
 * المسارات التي تملك ماسح باركود محلياً (POS/الاستقبال/بوابة العدّ/الكشك/الأرصدة/الملصقات)
 * — يُعطَّل الماسح العالمي فيها كي لا يُلتقَط المسح مرّتين (تعارض). يطابق أماكن
 * useBarcodeScanner المحلية: POS.tsx، Reception.tsx (كلاهما /pos)، CountPortal.tsx (/count)،
 * Inventory (تبويب stock) وBarcodeLabels (تبويب barcodes ضمن /inventory).
 */
export function isCommandPaletteBlockedRoute(pathname: string): boolean {
  const clean = (pathname || "/").split("?", 1)[0].split("#", 1)[0] || "/";
  return /^\/(login|kiosk|cfd|price-checker|price-check|shelf-lookup|verify|store|apply|legal|count|s\/w)(\/|$)/.test(clean);
}

export function hasLocalScanner(
  pathname: string,
  search = typeof window !== "undefined" ? window.location.search : "",
): boolean {
  if (isCommandPaletteBlockedRoute(pathname)) return true;
  if (/^\/(pos|count|kiosk|price-checker|login|stocktakes|reception|delivery)(\/|$)/.test(pathname)) return true;
  if (pathname.startsWith("/inventory")) {
    const tab = new URLSearchParams(search).get("tab") ?? "stock";
    if (tab === "stock" || tab === "barcodes") return true;
  }
  return false;
}

type SearchResult = RouterOutputs["globalSearch"]["search"]["results"][number];
type EntityType = SearchResult["type"];

type PageItem = {
  label: string;
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  iconSrc?: string;
  keywords?: string;
  gate?: RoleGate;
};

const EXTRA_PAGES: PageItem[] = [
  { label: "الرئيسية", href: "/", icon: LayoutDashboard, keywords: "dashboard home رئيسية لوحة التحكم" },
  { label: "نقطة البيع — خدمات طباعة", href: "/pos?mode=PRINT_SERVICES", icon: ShoppingCart, iconSrc: "/icons/home/workOrders.webp", keywords: "print pos طباعة خدمات نسخ", gate: { roles: ["cashier", "manager"], module: "pos", level: "FULL" } },
  { label: "نقطة البيع — استقبال أوامر شغل", href: "/pos?mode=RECEPTION", icon: ShoppingCart, iconSrc: "/icons/home/crm.webp", keywords: "reception استقبال تخصيص أمر شغل قنوات", gate: RECEPTION_STATION_GATE },
  { label: "صندوق الوارد (القنوات)", href: "/inbox", icon: InboxIcon, iconSrc: "/icons/home/crm.webp", keywords: "inbox channels whatsapp instagram phone قنوات واتساب انستغرام اتصال محادثات", gate: { module: "channels", level: "READ" } },
  { label: "المنتجات", href: "/products", icon: Package, iconSrc: "/icons/home/inventory.webp", keywords: "products منتجات اصناف", gate: { module: "products", level: "READ" } },
  { label: "فواتير المبيعات", href: "/invoices", icon: FileText, iconSrc: "/icons/home/sales.webp", keywords: "invoices sales فواتير مبيعات", gate: INVOICE_LIST_GATE },
  { label: "عروض الأسعار", href: "/quotations", icon: Receipt, iconSrc: "/icons/home/sales.webp", keywords: "quotations عرض سعر عروض الاسعار", gate: { module: "sales", level: "READ" } },
  { label: "بوابة المرتجعات المركزية", href: "/returns", icon: RotateCcw, iconSrc: "/icons/home/returns.webp", keywords: "returns sales purchases إرجاع مرتجع فواتير مفقودة تقصي", gate: RETURNS_WORKSPACE_GATE },
  { label: "طلبات خدمة العملاء", href: "/work-orders", icon: Wrench, iconSrc: "/icons/home/workOrders.webp", keywords: "work orders مطبعة خدمة اوامر شغل", gate: WORK_ORDERS_HUB_GATE },
  { label: "استوديو المطبوعات والهوية البصرية", href: "/print-studio", icon: Printer, iconSrc: "/icons/home/workOrders.webp", keywords: "print studio canvas templates استوديو الطباعة محرر كانفاس تصميم تحرير المطبوعات قوالب فواتير ايصالات ملصقات", gate: { managerOnly: true } },
  { label: "تحويلات مخزون بين الفروع", href: "/transfers", icon: Truck, iconSrc: "/icons/home/inventory.webp", keywords: "transfers stock نقل مخزون تحويلات", gate: { module: "inventory", level: "READ" } },
  { label: "تحويلات نقدية بين الفروع", href: "/treasury/transfers", icon: Truck, iconSrc: "/icons/home/treasury.webp", keywords: "transfers cash نقل نقد خزينة تحويلات", gate: { operations: ["cashTransfers.list", "cashTransfers.send"], roles: ["manager", "accountant"], module: "treasury" } },
  { label: "المصروفات", href: "/expenses", icon: Wallet, iconSrc: "/icons/home/treasury.webp", keywords: "expenses مصاريف مصروفات سند صرف", gate: { operations: ["expenses.list", "expenses.create"], roles: ["admin", "manager", "accountant", "cashier", "auditor"], module: "expenses" } },
  { label: "أعمار الذمم (مدينة)", href: "/ar-aging", icon: Receipt, iconSrc: "/icons/home/crm.webp", keywords: "ar aging ذمم تحصيل متاخرة عملاء", gate: { roles: ["manager", "accountant", "auditor"], module: "reports", level: "READ" } },
  { label: "كشف حساب عميل", href: "/customers-statement", icon: Users, iconSrc: "/icons/home/crm.webp", keywords: "customer statement كشف حساب عميل زبون", gate: { roles: ["manager", "accountant", "auditor"], module: "reports", level: "READ" } },
  { label: "أعمار الذمم (دائنة)", href: "/ap-aging", icon: Receipt, iconSrc: "/icons/home/suppliers.webp", keywords: "ap aging موردين ذمم دائنة", gate: { roles: ["manager", "accountant", "auditor"], module: "reports", level: "READ" } },
  { label: "كشف حساب مورد", href: "/suppliers-statement", icon: Users, iconSrc: "/icons/home/suppliers.webp", keywords: "supplier statement كشف حساب مورد", gate: { roles: ["manager", "accountant", "auditor"], module: "reports", level: "READ" } },
  { label: "حسابي والأمان", href: "/account", icon: UserCog, iconSrc: "/icons/home/settings.webp", keywords: "account profile password 2fa حساب كلمة المرور" },
];

const ENTITY_ICON_SRC: Record<EntityType, string> = {
  PRODUCT: "/icons/home/inventory.webp",
  INVOICE: "/icons/home/sales.webp",
  QUOTATION: "/icons/home/sales.webp",
  ONLINE_ORDER: "/icons/home/store.webp",
  DELIVERY_CONSIGNMENT: "/icons/home/delivery.webp",
  PURCHASE_ORDER: "/icons/home/purchases.webp",
  SUPPLIER_INVOICE: "/icons/home/suppliers.webp",
  VOUCHER: "/icons/home/treasury.webp",
  WORK_ORDER: "/icons/home/workOrders.webp",
  CUSTOMER: "/icons/home/crm.webp",
  SUPPLIER: "/icons/home/suppliers.webp",
  EXPENSE: "/icons/home/treasury.webp",
  EMPLOYEE: "/icons/home/hr.webp",
  USER: "/icons/home/settings.webp",
};

const ENTITY_LABELS: Record<EntityType, string> = {
  PRODUCT: "المنتجات",
  INVOICE: "الفواتير",
  QUOTATION: "عروض الأسعار",
  ONLINE_ORDER: "طلبات المتجر الإلكتروني",
  DELIVERY_CONSIGNMENT: "الطرود ووصولات التوصيل",
  PURCHASE_ORDER: "أوامر الشراء",
  SUPPLIER_INVOICE: "فواتير الموردين",
  VOUCHER: "وصولات القبض والصرف",
  WORK_ORDER: "أوامر الشغل والطباعة",
  CUSTOMER: "الزبائن",
  SUPPLIER: "الموردون",
  EXPENSE: "المصاريف",
  EMPLOYEE: "الموظفون",
  USER: "المستخدمون",
};

const ENTITY_ICONS: Record<EntityType, React.ComponentType<{ className?: string }>> = {
  PRODUCT: Package,
  INVOICE: FileText,
  QUOTATION: Receipt,
  ONLINE_ORDER: ShoppingCart,
  DELIVERY_CONSIGNMENT: Truck,
  PURCHASE_ORDER: Truck,
  SUPPLIER_INVOICE: FileText,
  VOUCHER: Wallet,
  WORK_ORDER: Wrench,
  CUSTOMER: Users,
  SUPPLIER: Truck,
  EXPENSE: Wallet,
  EMPLOYEE: Contact,
  USER: UserCog,
};

const ENTITY_ORDER: EntityType[] = [
  "PRODUCT", "INVOICE", "ONLINE_ORDER", "DELIVERY_CONSIGNMENT", "QUOTATION", "WORK_ORDER",
  "CUSTOMER", "SUPPLIER", "PURCHASE_ORDER", "SUPPLIER_INVOICE", "VOUCHER", "EXPENSE",
  "EMPLOYEE", "USER",
];

function useDebouncedValue<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return debounced;
}

function isEditableTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  const tag = t.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (t.isContentEditable) return true;
  return false;
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [q, setQ] = useState("");
  const [lastScannedBarcode, setLastScannedBarcode] = useState<string | null>(null);
  const [immediateTerm, setImmediateTerm] = useState<string | null>(null);
  const debouncedQ = useDebouncedValue(q, 200);
  const [loc, navigate] = useLocation();
  const blockedRoute = isCommandPaletteBlockedRoute(loc);
  const inputRef = useRef<HTMLInputElement>(null);

  // ── معالج مسح الباركود الموحّد (ليزر / كاميرا / عالمي) ───────────
  const handleBarcodeScan = useCallback((raw: string) => {
    const code = raw.trim();
    if (!code) return;
    // إن كانت الصفحة تملك حقل بحث منتجاتٍ محلّيّاً (سلة مرتجعات/تحويل/هدايا/حجز/شراء عبر
    // ProductSearchBar) ولم تكن لوحة البحث مفتوحة، فالمسح مقصودٌ لتلك السلة لا للبحث الشامل.
    if (!open && typeof document !== "undefined") {
      const localField = document.querySelector<HTMLInputElement>("input[data-product-search='1']");
      if (localField) {
        localField.focus();
        return;
      }
    }
    playReadyBeep();
    setLastScannedBarcode(code);
    setImmediateTerm(code);
    setQ(code);
    setOpen(true);
    setTimeout(() => inputRef.current?.focus(), 10);
  }, [open]);

  // خطاف التقاط الماسح داخل حقل البحث: فك فيزيائي للرموز مستقل عن اللغة (عربي/إنجليزي)
  // ومنع مفتاح Enter اللاحق للماسح من إغلاق النافذة أو القفز للعنصر الأول بالخطأ.
  const barcodeInput = useBarcodeInput(
    (code) => {
      handleBarcodeScan(code);
    },
    { minLength: 2 },
  );

  // ── مسح الباركود العالمي (خارج POS والحقول المخصصة وعند عدم نشاط شريط مهام ماك) ──
  const scanToSearch = useCallback(
    (code: string) => {
      if (
        !open &&
        typeof document !== "undefined" &&
        document.querySelector('[data-local-dock-scanner="1"]')
      ) {
        return;
      }
      handleBarcodeScan(code);
    },
    [open, handleBarcodeScan],
  );
  useBarcodeScanner(scanToSearch, { enabled: !blockedRoute && !hasLocalScanner(loc), ignoreInputFields: true });

  useEffect(() => {
    if (blockedRoute && open) setOpen(false);
  }, [blockedRoute, open]);

  useEffect(() => {
    if (blockedRoute) return;
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      const editable = isEditableTarget(e.target) || (typeof document !== "undefined" && isEditableTarget(document.activeElement));
      const cmdK = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k";
      const hasLocalSlashSearch =
        !open &&
        typeof document !== "undefined" &&
        Array.from(
          document.querySelectorAll<HTMLInputElement>(
            'input[data-slash-search="1"]:not(:disabled), input[data-product-search="1"]:not(:disabled)',
          ),
        ).some((el) => el.getClientRects().length > 0);
      const slashOpener =
        e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !editable && !hasLocalSlashSearch;
      if (cmdK || slashOpener) {
        e.preventDefault();
        setOpen((v) => !v);
      }
    }
    function onOpenEvent() { setOpen(true); }
    window.addEventListener("keydown", onKey);
    window.addEventListener(SEARCH_OPEN_EVENT, onOpenEvent);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(SEARCH_OPEN_EVENT, onOpenEvent);
    };
  }, [blockedRoute, open]);

  useEffect(() => {
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 10);
    } else {
      setQ("");
      setImmediateTerm(null);
      setLastScannedBarcode(null);
      barcodeInput.reset();
    }
  }, [open]);

  // عند مسح باركود، نتجاوز مهلة الـ 200ms للبحث الفوري اللحظي
  const term = (immediateTerm ?? debouncedQ).trim();
  const results = trpc.globalSearch.search.useQuery(
    { query: term, perEntityLimit: 6 },
    { enabled: open && term.length > 0, placeholderData: keepPreviousData, staleTime: 30_000 },
  );

  const searchItems = results.data?.results;
  const isPartialSearch = results.data?.isPartial === true;
  const grouped = useMemo(() => {
    const map = new Map<EntityType, SearchResult[]>();
    for (const r of searchItems ?? []) {
      const arr = map.get(r.type) ?? [];
      arr.push(r);
      map.set(r.type, arr);
    }
    return ENTITY_ORDER
      .map((type) => ({ type, items: map.get(type) ?? [] }))
      .filter((g) => g.items.length);
  }, [searchItems]);

  const me = trpc.auth.me.useQuery(undefined, { enabled: open });
  const allowedPages = useMemo(() => {
    if (!me.data) return [];
    const effRole = me.data.isOwner ? "admin" : me.data.role;
    const effOverride = (me.data.isOwner ? null : me.data.permissionsOverride ?? null) as PermissionMap | null;
    const effPolicy =
      me.data.operationPolicyEnabled && !me.data.isOwner
        ? me.data.resolvedOperationPolicy
        : null;
    const courierShellOnly =
      (me.data.courierShellOnly ?? (effRole === "courier" && !me.data.operationPolicyEnabled)) &&
      !me.data.isOwner;
    const studioShellOnly = Boolean(me.data.studioShellOnly && !me.data.isOwner);
    const modules = visibleApplicationModules(effRole, effOverride, effPolicy).map((m): PageItem => ({
      label: m.label,
      href: m.href,
      icon: m.icon,
      iconSrc: `/icons/home/${m.id}.webp`,
      keywords: `${m.id} ${m.description}`,
    }));
    const extras = EXTRA_PAGES.filter((p) => canSeeGate(p.gate, effRole, effOverride, effPolicy));
    const combined = [...extras.slice(0, 1), ...modules, ...extras.slice(1)];
    const seen = new Set<string>();
    return combined.filter((p) => {
      if (seen.has(p.href)) return false;
      seen.add(p.href);
      if (courierShellOnly && p.href !== "/account" && p.href !== "/my-deliveries") return false;
      if (studioShellOnly && p.href !== "/account" && p.href !== "/catalog/image-studio") return false;
      return true;
    });
  }, [me.data]);

  const lc = term.toLowerCase();
  const matchedPages = allowedPages.filter((p) =>
    !term || normalizeArabicSearch(`${p.label} ${p.keywords ?? ""}`).includes(normalizeArabicSearch(term)),
  );

  const go = useCallback((href: string) => {
    setOpen(false);
    setQ("");
    setImmediateTerm(null);
    setLastScannedBarcode(null);
    navigate(href);
  }, [navigate]);

  if (blockedRoute) return null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="overflow-hidden p-0 rounded-2xl border border-border/80 bg-popover/95 backdrop-blur-2xl shadow-[0_24px_64px_-12px_rgba(15,23,42,0.32),inset_0_1px_0_rgba(255,255,255,0.75)] dark:bg-[#141d2b]/95 dark:shadow-[0_28px_72px_-12px_rgba(0,0,0,0.72),inset_0_1px_0_rgba(255,255,255,0.1)]" showCloseButton={false}>
        <DialogHeader className="sr-only">
          <DialogTitle>البحث الشامل</DialogTitle>
          <DialogDescription>
            ابحث في كل النظام: منتجات، فواتير، عملاء، طلبات خدمة، باركود، أرقام وثائق…
          </DialogDescription>
        </DialogHeader>
        <Command
          shouldFilter={false}
          className="[&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-item]]:rounded-lg [&_[cmdk-item]]:px-2.5 [&_[cmdk-item]]:py-2.5 [&_[cmdk-item][data-selected=true]]:bg-[#007AFF]/12 [&_[cmdk-item][data-selected=true]]:text-foreground dark:[&_[cmdk-item][data-selected=true]]:bg-[#0A84FF]/20"
        >
          <CommandInput
            ref={inputRef}
            placeholder="اكتب/امسح باركود/أدخل رقم وثيقة (INV-/QT-/PO-/WO-) أو كود موظف/مستخدم (EMP-/USER-)…"
            value={q}
            onValueChange={(val) => {
              setImmediateTerm(null);
              setQ(val);
            }}
            onKeyDown={(e) => {
              barcodeInput.handleKeyDown(e, (val) => {
                setImmediateTerm(null);
                setQ(val);
              });
            }}
          />
          <div className="flex items-center justify-between px-3 py-1.5 border-b bg-muted/30 text-xs">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setScanOpen(true)}
                className="inline-flex items-center gap-1.5 rounded border bg-background px-2 py-1 text-xs text-foreground/80 hover:bg-accent transition-colors"
              >
                <ScanLine className="size-3.5 text-primary" /> مسح بالكاميرا
              </button>
              {lastScannedBarcode && lastScannedBarcode === term ? (
                <span className="inline-flex items-center gap-1 font-medium text-primary bg-primary/10 px-2 py-0.5 rounded text-xs">
                  <CheckCircle2 className="size-3" /> تم مسح: <span dir="ltr" className="font-mono font-bold">{lastScannedBarcode}</span>
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">أو وجّه الماسح الليزري هنا واضغط الزناد للمسح المباشر</span>
              )}
            </div>
            {term && (
              <button
                type="button"
                onClick={() => {
                  setQ("");
                  setImmediateTerm(null);
                  setLastScannedBarcode(null);
      barcodeInput.reset();
                  inputRef.current?.focus();
                }}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                <X className="size-3" /> مسح البحث
              </button>
            )}
          </div>
          <CommandList>
            {!term && allowedPages.length > 0 && (
              <CommandGroup heading={`الوحدات والصفحات (${allowedPages.length})`}>
                {allowedPages.map((p) => (
                  <CommandItem key={p.href} value={p.href} onSelect={() => go(p.href)}>
                    {p.iconSrc ? (
                      <img src={p.iconSrc} alt="" aria-hidden className="size-5 shrink-0 object-contain" />
                    ) : (
                      <p.icon className="size-4" />
                    )}
                    <span>{p.label}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            {term && results.isLoading && (
              <div className="px-4 py-8 text-center text-sm text-muted-foreground flex flex-col items-center justify-center gap-2">
                <div className="size-5 border-2 border-primary border-t-transparent rounded-full animate-spin" />
                <span>{ACTION_LABELS.loading}</span>
              </div>
            )}

            {term && !results.isLoading && isPartialSearch && (
              <div
                role="status"
                className="mx-2 my-1.5 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-1.5 text-xs font-medium text-[var(--sem-warn)]"
              >
                انتهت مهلة بعض أقسام البحث — النتائج المعروضة جزئية، يمكنك تضييق عبارة البحث لإعادة المحاولة.
              </div>
            )}

            {term && !results.isLoading && grouped.length === 0 && matchedPages.length === 0 && (
              <div className="px-4 py-8 text-center">
                <div className="mx-auto mb-2 flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
                  <ScanLine className="size-5" />
                </div>
                <div className="text-sm font-semibold">لا توجد نتائج لـ«{term}»</div>
                <div className="mt-1 text-xs text-muted-foreground">
                  لم نجد صنفاً أو فاتورة أو وثيقة بهذا الرمز — تحقق من صحة الرمز أو أضف الصنف للمخزون.
                </div>
              </div>
            )}

            {term && matchedPages.length > 0 && (
              <CommandGroup heading="الصفحات">
                {matchedPages.map((p) => (
                  <CommandItem key={p.href} value={`page:${p.href}`} onSelect={() => go(p.href)}>
                    {p.iconSrc ? (
                      <img src={p.iconSrc} alt="" aria-hidden className="size-5 shrink-0 object-contain" />
                    ) : (
                      <p.icon className="size-4" />
                    )}
                    <span>{p.label}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            {grouped.map((g, gi) => {
              const Icon = ENTITY_ICONS[g.type];
              const entityThumb = ENTITY_ICON_SRC[g.type];
              return (
                <div key={g.type}>
                  {(gi > 0 || (term && matchedPages.length > 0)) && <CommandSeparator />}
                  <CommandGroup heading={`${ENTITY_LABELS[g.type]} (${g.items.length})`}>
                    {g.items.map((r) => (
                      <CommandItem
                        key={`${r.type}:${r.id}`}
                        value={`${r.type}:${r.id}:${r.title}`}
                        onSelect={() => go(r.route)}
                        className="flex items-center gap-2.5 cursor-pointer"
                      >
                        {entityThumb ? (
                          <img src={entityThumb} alt="" aria-hidden className="size-6 shrink-0 object-contain" />
                        ) : (
                          <Icon className="size-4 shrink-0" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-semibold">{r.title}</span>
                            {r.rank === 0 && (
                              <span className="shrink-0 rounded bg-[var(--sem-pos-bg)] px-1.5 py-0.5 text-2xs font-bold text-[var(--sem-pos)]">
                                تطابق تام
                              </span>
                            )}
                          </div>
                          {r.subtitle && (
                            <div className="truncate text-xs text-muted-foreground">{r.subtitle}</div>
                          )}
                        </div>
                        {r.meta && (
                          <div dir="ltr" className="shrink-0 text-xs font-medium text-muted-foreground tabular-nums">
                            {r.meta}
                          </div>
                        )}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </div>
              );
            })}
          </CommandList>
        </Command>
        <CameraScanner
          open={scanOpen}
          onClose={() => setScanOpen(false)}
          onDetect={(code) => {
            setScanOpen(false);
            handleBarcodeScan(code);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
