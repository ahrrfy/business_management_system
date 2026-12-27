import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { keepPreviousData } from "@tanstack/react-query";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { fmtAr } from "@/lib/money";
import { fmtTime } from "@/lib/date";
import { useBarcodeScanner } from "@/hooks/useBarcodeScanner";
import { CopyButton } from "@/components/CopyButton";
import { TodaySalesBreakdown } from "./TodaySalesBreakdown";
import {
  ArrowUpLeft,
  Camera,
  ClipboardCheck,
  Loader2,
  ScanBarcode,
  ShoppingCart,
  Tag,
  X,
} from "lucide-react";

type SearchResult = RouterOutputs["globalSearch"]["search"]["results"][number];

const ENTITY_ICON_SRC: Record<string, string> = {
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

const ENTITY_SHORT_LABEL: Record<string, string> = {
  PRODUCT: "صنف",
  INVOICE: "فاتورة",
  QUOTATION: "عرض سعر",
  ONLINE_ORDER: "طلب متجر",
  DELIVERY_CONSIGNMENT: "توصيل",
  PURCHASE_ORDER: "شراء",
  SUPPLIER_INVOICE: "مورد",
  VOUCHER: "سند",
  WORK_ORDER: "أمر مطبعة",
  CUSTOMER: "عميل",
  SUPPLIER: "مورد",
  EXPENSE: "مصروف",
  EMPLOYEE: "موظف",
  USER: "مستخدم",
};

const APPLE_SPRING = {
  type: "spring" as const,
  stiffness: 410,
  damping: 32,
  mass: 0.85,
};

const POPOVER_TRANSITION = {
  duration: 0.18,
  ease: [0.22, 1, 0.36, 1] as const,
};

export interface QueueRadarItem {
  id: string;
  label: string;
  countText: string;
  subText?: string;
  href?: string;
  iconSrc: string;
  tone: "neg" | "warn" | "info";
}

export interface MacCommandDockProps {
  branchScope: number | undefined;
  canViewReports: boolean;
  canViewTreasury: boolean;
  scopeReady: boolean;
  todaySalesValue: string;
  todaySalesRawTotal: number | string;
  todayInvoicesValue: string;
  todaySalesUnavailable: boolean;
  metricsLoading: boolean;
  pulse?: {
    yesterday: string | number;
    avg7d: string | number;
    changePct: number;
    direction: "up" | "down" | "flat";
  } | null;
  shiftData?: { id: number; openedAt: string | Date } | null;
  queueItems: readonly QueueRadarItem[];
  canUsePos: boolean;
  canUsePrint: boolean;
  canUseStudio: boolean;
  canViewInventory?: boolean;
  /** مسار محطة البيع المعتمدة لدور المستخدم (تجزئة / خدمات طباعة / استقبال). */
  posStationHref?: string;
  /** تفعيل الاستماع المباشر لقارئ الباركود (يُقيَّد بحالة الظهور في وضع الإخفاء التلقائي كي لا يسرق مسحات الصفحة الداخلية). */
  scannerEnabled?: boolean;
  /** أيقونات التطبيقات المصغّرة وزر شبكة التطبيقات في بداية شريط ماك داخل الصفحات الداخلية. */
  leadingSlot?: React.ReactNode;
  /** إبلاغ الحاوية الخارجية حين تكون نافذة البحث أو إحدى بطاقات المعاينة مفتوحة لمنع الإخفاء التلقائي أثناء التفاعل. */
  onActivityChange?: (active: boolean) => void;
}

export function isDockSearchResultFresh(state: {
  trimmedQuery: string;
  debouncedQuery: string;
  isPlaceholderData: boolean;
  isLoading: boolean;
  isError: boolean;
  hasData: boolean;
}): boolean {
  return (
    state.trimmedQuery.length > 0 &&
    state.debouncedQuery === state.trimmedQuery &&
    !state.isPlaceholderData &&
    !state.isLoading &&
    !state.isError &&
    state.hasData
  );
}

/** تتحقق من أن مسار محطة البيع يستهلك معامل `?scan=` فعلياً (كاشير التجزئة `RETAIL` فقط). */
export function canConsumePosScanHref(href: string | null | undefined): boolean {
  if (!href) return false;
  const [pathname, query = ""] = href.split("?");
  if (pathname !== "/pos") return false;
  const params = new URLSearchParams(query);
  const mode = params.get("mode");
  return !mode || mode === "RETAIL";
}

/** يستخرج السعر والرصيد والباركود الموثّق خادمياً فقط (دون استنتاج باركود زائف من رمز SKU في `meta`). */
export function resolveDockProductHit(hit: Pick<SearchResult, "meta" | "barcode">): {
  price: string | null;
  stock: string | null;
  barcode: string | null;
} {
  const parts = (hit.meta ?? "")
    .split(" · ")
    .map((p) => p.trim())
    .filter(Boolean);
  const price = parts.find((p) => p.endsWith("د.ع")) ?? null;
  const stock = parts.find((p) => p.startsWith("الرصيد:")) ?? null;
  const barcode = hit.barcode?.trim() || null;
  return { price, stock, barcode };
}

export function MacCommandDock({
  branchScope,
  canViewReports,
  canViewTreasury,
  scopeReady,
  todaySalesValue,
  todaySalesRawTotal,
  todayInvoicesValue,
  todaySalesUnavailable,
  metricsLoading,
  pulse,
  shiftData,
  queueItems,
  canUsePos,
  canUseStudio,
  canViewInventory = false,
  posStationHref = "/pos?mode=RETAIL",
  scannerEnabled = true,
  leadingSlot,
  onActivityChange,
}: MacCommandDockProps) {
  const [, setLocation] = useLocation();
  const shouldReduceMotion = Boolean(useReducedMotion());

  const [activePopover, setActivePopover] = useState<"pulse" | "island" | "radar" | null>(null);
  const [pinnedPopover, setPinnedPopover] = useState<"pulse" | "radar" | null>(null);
  const [islandExpanded, setIslandExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [scannedBarcode, setScannedBarcode] = useState<string | null>(null);

  const dockRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const hoverTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    if (scannedBarcode && trimmed === scannedBarcode) {
      setDebouncedQuery(trimmed);
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 150);
    return () => window.clearTimeout(timer);
  }, [query, scannedBarcode]);

  // استماع مباشر لقارئ الباركود من الشاشة الرئيسية بلا نقر
  const handleHardwareScan = useCallback((code: string) => {
    const clean = code.trim();
    if (!clean) return;
    setScannedBarcode(clean);
    setQuery(clean);
    setDebouncedQuery(clean);
    setIslandExpanded(true);
    setActivePopover("island");
    window.setTimeout(() => inputRef.current?.focus(), 20);
  }, []);

  useBarcodeScanner(handleHardwareScan, {
    enabled: scannerEnabled,
    ignoreInputFields: true,
  });

  useEffect(() => {
    onActivityChange?.(Boolean(islandExpanded || activePopover !== null));
  }, [islandExpanded, activePopover, onActivityChange]);

  const globalSearchQ = trpc.globalSearch.search.useQuery(
    { query: debouncedQuery, perEntityLimit: 4 },
    {
      enabled: islandExpanded && debouncedQuery.length >= 1,
      placeholderData: keepPreviousData,
      staleTime: 20_000,
    },
  );

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (!dockRef.current) return;
      if (!dockRef.current.contains(e.target as Node)) {
        setActivePopover(null);
        setPinnedPopover(null);
        if (!query.trim()) {
          setIslandExpanded(false);
        }
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setActivePopover(null);
        setPinnedPopover(null);
        setIslandExpanded(false);
        setQuery("");
        setScannedBarcode(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [query]);

  const openHoverPopover = (target: "pulse" | "radar") => {
    if (islandExpanded && activePopover === "island") return;
    if (hoverTimeoutRef.current) window.clearTimeout(hoverTimeoutRef.current);
    setActivePopover(target);
  };

  const scheduleCloseHoverPopover = (target: "pulse" | "radar") => {
    if (pinnedPopover === target) return;
    if (hoverTimeoutRef.current) window.clearTimeout(hoverTimeoutRef.current);
    hoverTimeoutRef.current = window.setTimeout(() => {
      setActivePopover((curr) => (curr === target ? null : curr));
    }, 180);
  };

  const togglePinnedPopover = (target: "pulse" | "radar") => {
    if (hoverTimeoutRef.current) window.clearTimeout(hoverTimeoutRef.current);
    if (pinnedPopover === target) {
      setPinnedPopover(null);
      setActivePopover(null);
    } else {
      setPinnedPopover(target);
      setActivePopover(target);
    }
  };

  const activateIsland = () => {
    if (hoverTimeoutRef.current) window.clearTimeout(hoverTimeoutRef.current);
    setIslandExpanded(true);
    setActivePopover("island");
    window.setTimeout(() => inputRef.current?.focus(), 25);
  };

  const clearIsland = () => {
    setQuery("");
    setDebouncedQuery("");
    setScannedBarcode(null);
    inputRef.current?.focus();
  };

  const trimmedQuery = query.trim();
  const isSearchFresh = isDockSearchResultFresh({
    trimmedQuery,
    debouncedQuery,
    isPlaceholderData: globalSearchQ.isPlaceholderData,
    isLoading: globalSearchQ.isLoading,
    isError: globalSearchQ.isError,
    hasData: Boolean(globalSearchQ.data),
  });
  const searchHits: SearchResult[] = isSearchFresh
    ? (globalSearchQ.data?.results?.slice(0, 6) ?? [])
    : [];
  const canSellViaRetailPos = canUsePos && canConsumePosScanHref(posStationHref);
  const buildPosScanHref = useCallback(
    (code: string) => {
      const sep = posStationHref.includes("?") ? "&" : "?";
      return `${posStationHref}${sep}scan=${encodeURIComponent(code)}`;
    },
    [posStationHref],
  );
  const topHit = searchHits[0] ?? null;
  const topProductBarcode =
    topHit?.type === "PRODUCT" ? resolveDockProductHit(topHit).barcode : null;
  const hasBaseline = Boolean(pulse && Number(pulse.avg7d) > 0);
  const urgentCount = queueItems.filter((q) => q.tone === "neg").length;

  return (
    <div
      ref={dockRef}
      data-local-dock-scanner="1"
      className="relative z-30 flex justify-center px-3 pb-2.5 pt-1 shrink-0 select-none"
    >
      <div className="relative flex items-center">
        <AnimatePresence>
          {/* ١. ملخص مبيعات اليوم والوردية */}
          {activePopover === "pulse" && (canViewReports || canViewTreasury) && (
            <motion.div
              key="peek-pulse"
              onMouseEnter={() => openHoverPopover("pulse")}
              onMouseLeave={() => scheduleCloseHoverPopover("pulse")}
              initial={
                shouldReduceMotion
                  ? { opacity: 0 }
                  : { opacity: 0, y: 10, scale: 0.96 }
              }
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={
                shouldReduceMotion
                  ? { opacity: 0 }
                  : { opacity: 0, y: 8, scale: 0.97 }
              }
              transition={POPOVER_TRANSITION}
              style={{ transformOrigin: "bottom right" }}
              className="absolute bottom-[calc(100%+12px)] right-0 w-[380px] max-w-[92vw] rounded-2xl border border-[#DEDAD0]/95 dark:border-[#283244] bg-[#FCFBF8]/96 dark:bg-[#131924]/96 backdrop-blur-2xl p-4 shadow-[0_22px_50px_-12px_rgba(15,23,42,0.22)] dark:shadow-[0_26px_58px_-12px_rgba(0,0,0,0.75)] text-foreground"
            >
              <div className="flex items-center justify-between gap-2 pb-3 border-b border-border/60">
                <div className="flex items-center gap-2.5">
                  <img
                    src="/icons/home/treasury.webp"
                    alt=""
                    aria-hidden
                    className="size-8 object-contain"
                  />
                  <div>
                    <div className="text-xs font-extrabold text-foreground">
                      مبيعات اليوم والوردية
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {shiftData
                        ? `الوردية #${shiftData.id} مفتوحة منذ ${fmtTime(shiftData.openedAt)}`
                        : branchScope !== undefined && canViewTreasury
                        ? "لا توجد وردية مفتوحة في هذا الفرع"
                        : "إجمالي الفروع المسموحة"}
                    </div>
                  </div>
                </div>
                {canViewReports && (
                  <Link
                    href="/reports"
                    className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold bg-[#0A6B53]/10 text-[#0A6B53] dark:bg-[#3FB950]/15 dark:text-[#3FB950] hover:opacity-85 transition-opacity"
                  >
                    <span>التقارير</span>
                    <ArrowUpLeft className="size-3" aria-hidden />
                  </Link>
                )}
              </div>

              {canViewReports && (
                <div className="grid grid-cols-2 gap-2.5 pt-3">
                  <div className="rounded-xl border border-border/70 bg-background/70 px-3 py-2.5 flex items-start justify-between gap-1">
                    <div>
                      <div className="text-xs text-muted-foreground font-semibold">
                        مبيعات اليوم
                      </div>
                      <div className="mt-0.5 text-base font-black tabular-nums text-foreground">
                        {todaySalesValue}{" "}
                        {!metricsLoading && !todaySalesUnavailable && (
                          <span className="text-xs font-bold text-muted-foreground">
                            د.ع
                          </span>
                        )}
                      </div>
                    </div>
                    {!metricsLoading && !todaySalesUnavailable && (
                      <CopyButton
                        value={`مبيعات اليوم: ${fmtAr(todaySalesRawTotal)} د.ع`}
                        title="نسخ مبيعات اليوم"
                        successMessage="نُسخت مبيعات اليوم"
                      />
                    )}
                  </div>

                  <div className="rounded-xl border border-border/70 bg-background/70 px-3 py-2.5">
                    <div className="text-xs text-muted-foreground font-semibold">
                      فواتير اليوم
                    </div>
                    <div className="mt-0.5 text-base font-black tabular-nums text-foreground">
                      {todayInvoicesValue}{" "}
                      {!metricsLoading && !todaySalesUnavailable && (
                        <span className="text-xs font-bold text-muted-foreground">
                          فاتورة
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {canViewReports && hasBaseline && pulse && (
                <div className="mt-2.5 rounded-xl border border-border/60 bg-muted/35 px-3 py-2 flex items-center justify-between text-xs">
                  <span className="text-muted-foreground font-semibold">
                    مبيعات أمس مقابل معدّل ٧ أيام
                  </span>
                  <span
                    className="font-extrabold tabular-nums"
                    style={{
                      color:
                        pulse.direction === "up"
                          ? "var(--sem-pos)"
                          : pulse.direction === "down"
                          ? "var(--sem-neg)"
                          : "var(--dash-muted)",
                    }}
                  >
                    {fmtAr(Number(pulse.yesterday))} د.ع (
                    {pulse.direction === "up"
                      ? "↑"
                      : pulse.direction === "down"
                      ? "↓"
                      : "="}
                    {fmtAr(Math.abs(pulse.changePct))}٪)
                  </span>
                </div>
              )}

              <TodaySalesBreakdown
                branchScope={branchScope}
                canView={canViewReports}
                ready={canViewReports && scopeReady}
              />
            </motion.div>
          )}

          {/* ٢. بطاقة فحص السعر والباركود والبحث الفوري مع تمرير حقيقي للكاشير/الاستوديو/الملصقات */}
          {activePopover === "island" &&
            islandExpanded &&
            trimmedQuery.length > 0 && (
              <motion.div
                key="peek-island"
                initial={
                  shouldReduceMotion
                    ? { opacity: 0 }
                    : { opacity: 0, y: 12, scale: 0.96 }
                }
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={
                  shouldReduceMotion
                    ? { opacity: 0 }
                    : { opacity: 0, y: 8, scale: 0.97 }
                }
                transition={POPOVER_TRANSITION}
                style={{ transformOrigin: "bottom center" }}
                className="absolute bottom-[calc(100%+12px)] left-1/2 -translate-x-1/2 w-[440px] max-w-[94vw] rounded-2xl border border-[#DEDAD0]/95 dark:border-[#283244] bg-[#FCFBF8]/97 dark:bg-[#131924]/97 backdrop-blur-2xl p-3.5 shadow-[0_24px_54px_-12px_rgba(15,23,42,0.24)] dark:shadow-[0_28px_60px_-12px_rgba(0,0,0,0.78)] text-foreground"
              >
                <div className="space-y-1.5 max-h-[340px] overflow-y-auto">
                  {(!isSearchFresh && !globalSearchQ.isError) ||
                  (globalSearchQ.isLoading && searchHits.length === 0) ? (
                    <div className="py-5 flex items-center justify-center gap-2 text-xs text-muted-foreground font-semibold">
                      <Loader2 className="size-4 animate-spin text-[#0A6B53] dark:text-[#3FB950]" />
                      <span>جارٍ البحث…</span>
                    </div>
                  ) : searchHits.length > 0 ? (
                    <div className="space-y-1.5">
                      {searchHits.map((hit, idx) => {
                        if (hit.type === "PRODUCT") {
                          const { price, stock, barcode } = resolveDockProductHit(hit);
                          const isPrimaryProduct = idx === 0;
                          return (
                            <div
                              key={`${hit.type}:${hit.id}`}
                              className={`rounded-xl p-2.5 space-y-2 transition-colors ${
                                isPrimaryProduct
                                  ? "border border-[#0A6B53]/30 dark:border-[#3FB950]/35 bg-[#0A6B53]/[0.06] dark:bg-[#3FB950]/[0.08]"
                                  : "border border-border/60 bg-background/60"
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  setActivePopover(null);
                                  setIslandExpanded(false);
                                  setLocation(hit.route);
                                }}
                                className="w-full text-right flex items-start justify-between gap-2.5 group"
                              >
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <img
                                    src="/icons/home/inventory.webp"
                                    alt=""
                                    aria-hidden
                                    className="size-8 object-contain shrink-0"
                                  />
                                  <div className="min-w-0">
                                    <div className="text-xs font-extrabold text-foreground truncate group-hover:underline">
                                      {hit.title}
                                    </div>
                                    <div className="text-xs text-muted-foreground truncate">
                                      {[hit.subtitle, stock, barcode]
                                        .filter(Boolean)
                                        .join(" · ")}
                                    </div>
                                  </div>
                                </div>
                                {price && (
                                  <span className="shrink-0 text-sm font-black tabular-nums text-[#0A6B53] dark:text-[#3FB950]">
                                    {price}
                                  </span>
                                )}
                              </button>

                              <div className="flex items-center gap-1.5 flex-wrap">
                                {canSellViaRetailPos && barcode && (
                                  <Link
                                    href={buildPosScanHref(barcode)}
                                    onClick={() => {
                                      setActivePopover(null);
                                      setIslandExpanded(false);
                                    }}
                                    className="h-7 px-2.5 rounded-lg bg-[#0A6B53] dark:bg-[#15803D] text-white text-xs font-bold inline-flex items-center gap-1 hover:opacity-90"
                                  >
                                    <ShoppingCart className="size-3" aria-hidden />
                                    <span>بيع بالكاشير</span>
                                  </Link>
                                )}
                                {canViewInventory && (
                                  <Link
                                    href={`/inventory?tab=barcodes&productId=${hit.id}`}
                                    onClick={() => {
                                      setActivePopover(null);
                                      setIslandExpanded(false);
                                    }}
                                    className="h-7 px-2.5 rounded-lg border border-border bg-background hover:bg-accent text-foreground text-xs font-bold inline-flex items-center gap-1"
                                  >
                                    <Tag className="size-3" aria-hidden />
                                    <span>ملصق سعر</span>
                                  </Link>
                                )}
                                {canUseStudio && (
                                  <Link
                                    href={`/catalog/image-studio?productId=${hit.id}${
                                      barcode ? `&barcode=${encodeURIComponent(barcode)}` : ""
                                    }`}
                                    onClick={() => {
                                      setActivePopover(null);
                                      setIslandExpanded(false);
                                    }}
                                    className="h-7 px-2.5 rounded-lg border border-border bg-background hover:bg-accent text-foreground text-xs font-bold inline-flex items-center gap-1"
                                  >
                                    <Camera className="size-3" aria-hidden />
                                    <span>تصوير</span>
                                  </Link>
                                )}
                              </div>
                            </div>
                          );
                        }

                        return (
                          <button
                            key={`${hit.type}:${hit.id}`}
                            type="button"
                            onClick={() => {
                              setActivePopover(null);
                              setIslandExpanded(false);
                              setLocation(hit.route);
                            }}
                            className="w-full text-right rounded-xl px-2.5 py-2 hover:bg-accent/80 transition-colors flex items-center justify-between gap-2.5 group"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <img
                                src={
                                  ENTITY_ICON_SRC[hit.type] ??
                                  "/icons/home/reports.webp"
                                }
                                alt=""
                                aria-hidden
                                className="size-7 object-contain shrink-0"
                              />
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="text-xs font-bold text-foreground truncate">
                                    {hit.title}
                                  </span>
                                  <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-2xs font-bold text-muted-foreground">
                                    {ENTITY_SHORT_LABEL[hit.type] ?? hit.type}
                                  </span>
                                </div>
                                {hit.subtitle && (
                                  <div className="text-xs text-muted-foreground truncate">
                                    {hit.subtitle}
                                  </div>
                                )}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {hit.meta && (
                                <span
                                  dir="ltr"
                                  className="text-xs font-bold tabular-nums text-muted-foreground"
                                >
                                  {hit.meta}
                                </span>
                              )}
                              <ArrowUpLeft className="size-3.5 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity" />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="py-4 text-center text-xs text-muted-foreground font-semibold">
                      لا توجد نتائج لـ «{trimmedQuery}»
                    </div>
                  )}
                </div>
              </motion.div>
            )}

          {/* ٣. البنود المعلّقة التي تتطلّب إجراءً فعلياً (تظهر فقط عند وجود بنود حقيقية) */}
          {activePopover === "radar" && queueItems.length > 0 && (
            <motion.div
              key="peek-radar"
              onMouseEnter={() => openHoverPopover("radar")}
              onMouseLeave={() => scheduleCloseHoverPopover("radar")}
              initial={
                shouldReduceMotion
                  ? { opacity: 0 }
                  : { opacity: 0, y: 10, scale: 0.96 }
              }
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={
                shouldReduceMotion
                  ? { opacity: 0 }
                  : { opacity: 0, y: 8, scale: 0.97 }
              }
              transition={POPOVER_TRANSITION}
              style={{ transformOrigin: "bottom left" }}
              className="absolute bottom-[calc(100%+12px)] left-0 w-[340px] max-w-[92vw] rounded-2xl border border-[#DEDAD0]/95 dark:border-[#283244] bg-[#FCFBF8]/96 dark:bg-[#131924]/96 backdrop-blur-2xl p-3.5 shadow-[0_22px_50px_-12px_rgba(15,23,42,0.22)] dark:shadow-[0_26px_58px_-12px_rgba(0,0,0,0.75)] text-foreground"
            >
              <div className="flex items-center justify-between pb-2.5 mb-2 border-b border-border/60">
                <span className="text-xs font-extrabold text-foreground">
                  بانتظار الإجراء
                </span>
                <span className="text-xs font-bold text-muted-foreground tabular-nums">
                  {fmtAr(queueItems.length)} بنود
                </span>
              </div>

              <div className="space-y-1.5">
                {queueItems.map((item) => {
                  const pillColor =
                    item.tone === "neg"
                      ? "bg-[var(--sem-neg-bg)] text-[var(--sem-neg)] border-[var(--sem-neg)]/30"
                      : item.tone === "warn"
                      ? "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] border-[var(--sem-warn)]/30"
                      : "bg-[var(--sem-info-bg)] text-[var(--sem-info)] border-[var(--sem-info)]/30";

                  const inner = (
                    <div className="flex items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 hover:bg-accent/80 transition-colors">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <img
                          src={item.iconSrc}
                          alt=""
                          aria-hidden
                          className="size-7 object-contain shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-foreground truncate">
                            {item.label}
                          </div>
                          {item.subText && (
                            <div className="text-2xs text-muted-foreground truncate">
                              {item.subText}
                            </div>
                          )}
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 text-xs font-extrabold tabular-nums ${pillColor}`}
                      >
                        {item.countText}
                      </span>
                    </div>
                  );

                  return item.href ? (
                    <Link
                      key={item.id}
                      href={item.href}
                      onClick={() => setActivePopover(null)}
                      className="block no-underline"
                    >
                      {inner}
                    </Link>
                  ) : (
                    <div key={item.id}>{inner}</div>
                  );
                })}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ══════════════ شريط المهام السفلي (٣ كبسولات تشغيلية فقط — صفر تكرار مع الشريط الجانبي) ══════════════ */}
        <motion.div
          layout={shouldReduceMotion ? false : "position"}
          transition={APPLE_SPRING}
          className="flex max-w-[calc(100vw-1rem)] items-center gap-1.5 rounded-[22px] p-1.5 border backdrop-blur-2xl border-[#DAD5C9]/95 dark:border-[#263042]/95 bg-[#FAF8F3]/88 dark:bg-[#131924]/88 shadow-[0_16px_38px_-10px_rgba(15,23,42,0.16),0_2px_6px_rgba(15,23,42,0.05),inset_0_1px_0_rgba(255,255,255,0.88)] dark:shadow-[0_22px_48px_-12px_rgba(0,0,0,0.72),inset_0_1px_0_rgba(255,255,255,0.08)]"
        >
          {leadingSlot && (
            <>
              {leadingSlot}
              <div
                aria-hidden
                className="h-5 w-px bg-[#D8D3C7] dark:bg-[#283244] shrink-0"
              />
            </>
          )}
          {/* ١. مبيعات اليوم والوردية */}
          {(canViewReports || canViewTreasury) && (
            <>
              <button
                type="button"
                onMouseEnter={() => openHoverPopover("pulse")}
                onMouseLeave={() => scheduleCloseHoverPopover("pulse")}
                onClick={() => togglePinnedPopover("pulse")}
                aria-expanded={activePopover === "pulse"}
                className={`h-10 px-3 rounded-2xl inline-flex items-center gap-2 transition-all duration-150 ${
                  activePopover === "pulse"
                    ? "bg-[#0A6B53]/12 dark:bg-[#3FB950]/15 text-foreground"
                    : "hover:bg-black/[0.04] dark:hover:bg-white/[0.06] text-foreground"
                }`}
                aria-label="مبيعات اليوم والوردية"
              >
                <span className="relative flex items-center justify-center shrink-0">
                  <img
                    src="/icons/home/treasury.webp"
                    alt=""
                    aria-hidden
                    className="size-6 object-contain"
                  />
                  <span
                    className={`absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 ring-[#FAF8F3] dark:ring-[#131924] ${
                      shiftData || Number(todaySalesRawTotal) > 0
                        ? "bg-[#10B981]"
                        : "bg-muted-foreground/50"
                    }`}
                  />
                </span>
                {canViewReports ? (
                  <div className="flex items-baseline gap-1.5 text-right">
                    <span className="text-xs font-black tabular-nums text-foreground">
                      {todaySalesValue}
                    </span>
                    {!metricsLoading && !todaySalesUnavailable && (
                      <span className="text-2xs font-bold text-muted-foreground">
                        د.ع
                      </span>
                    )}
                  </div>
                ) : (
                  <span className="text-xs font-bold">
                    {shiftData ? "وردية مفتوحة" : "الصندوق"}
                  </span>
                )}
              </button>

              <div
                aria-hidden
                className="h-5 w-px bg-[#D8D3C7] dark:bg-[#283244] shrink-0"
              />
            </>
          )}

          {/* ٢. فحص باركود بلا نقر + تمرير مباشر لسلة الكاشير أو بحث فوري */}
          <motion.div
            layout={shouldReduceMotion ? false : "position"}
            transition={APPLE_SPRING}
            onClick={() => {
              if (!islandExpanded) activateIsland();
            }}
            className={`h-10 rounded-2xl flex items-center gap-2 px-3 transition-colors cursor-text ${
              islandExpanded
                ? "w-[260px] sm:w-[310px] lg:w-[350px] bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] border border-[#0A6B53]/55 dark:border-[#3FB950]/55 ring-[3px] ring-[#0A6B53]/12 dark:ring-[#3FB950]/16"
                : "w-[185px] sm:w-[215px] lg:w-[250px] bg-black/[0.035] dark:bg-white/[0.05] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] border border-transparent"
            }`}
          >
            <ScanBarcode
              className={`size-4 shrink-0 transition-colors ${
                islandExpanded
                  ? "text-[#0A6B53] dark:text-[#3FB950]"
                  : "text-muted-foreground"
              }`}
              aria-hidden
            />

            {islandExpanded ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!trimmedQuery) return;
                  if (!isSearchFresh) {
                    if (debouncedQuery !== trimmedQuery) {
                      setDebouncedQuery(trimmedQuery);
                    }
                    return;
                  }
                  if (topHit?.type === "PRODUCT" && canSellViaRetailPos && topProductBarcode) {
                    setActivePopover(null);
                    setIslandExpanded(false);
                    setLocation(buildPosScanHref(topProductBarcode));
                  } else if (topHit) {
                    setActivePopover(null);
                    setIslandExpanded(false);
                    setLocation(topHit.route);
                  }
                }}
                className="flex-1 flex items-center gap-1.5 min-w-0"
              >
                <input
                  ref={inputRef}
                  type="text"
                  dir="auto"
                  aria-label="البحث السريع أو مسح الباركود"
                  value={query}
                  onChange={(e) => {
                    setScannedBarcode(null);
                    setQuery(e.target.value);
                    setActivePopover("island");
                  }}
                  placeholder="امسح باركود، اسم صنف، أو رقم فاتورة…"
                  className="w-full bg-transparent text-xs font-bold text-foreground placeholder:text-muted-foreground/80 focus:outline-none"
                  autoComplete="off"
                  spellCheck={false}
                />
                {query && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      clearIsland();
                    }}
                    className="p-0.5 rounded-md text-muted-foreground hover:text-foreground"
                    aria-label="مسح"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </form>
            ) : (
              <span className="text-xs font-bold text-muted-foreground truncate">
                فحص سعر بالباركود أو بحث…
              </span>
            )}
          </motion.div>

          {/* ٣. البنود المعلّقة — لا تُعرض إلا عند وجود مهام فعلية تحتاج إجراءً */}
          {queueItems.length > 0 && (
            <>
              <div
                aria-hidden
                className="h-5 w-px bg-[#D8D3C7] dark:bg-[#283244] shrink-0"
              />

              <button
                type="button"
                onMouseEnter={() => openHoverPopover("radar")}
                onMouseLeave={() => scheduleCloseHoverPopover("radar")}
                onClick={() => togglePinnedPopover("radar")}
                aria-expanded={activePopover === "radar"}
                className={`h-10 px-3 rounded-2xl inline-flex items-center gap-2 transition-all duration-150 ${
                  activePopover === "radar"
                    ? "bg-[#0A6B53]/12 dark:bg-[#3FB950]/15 text-foreground"
                    : "hover:bg-black/[0.04] dark:hover:bg-white/[0.06] text-foreground"
                }`}
                aria-label="بنود بانتظار الإجراء"
              >
                <ClipboardCheck
                  className={`size-4 ${
                    urgentCount > 0 ? "text-[var(--sem-neg)]" : "text-[#C8940A]"
                  }`}
                  aria-hidden
                />
                <span className="text-xs font-extrabold whitespace-nowrap">
                  للمتابعة
                </span>
                <span
                  className={`min-w-[20px] h-5 px-1.5 rounded-full text-xs font-black tabular-nums inline-flex items-center justify-center ${
                    urgentCount > 0
                      ? "bg-[var(--sem-neg)] text-background"
                      : "bg-[#C8940A]/18 text-[#B45309] dark:text-[#FBBF24]"
                  }`}
                >
                  {fmtAr(queueItems.length)}
                </span>
              </button>
            </>
          )}
        </motion.div>
      </div>
    </div>
  );
}
