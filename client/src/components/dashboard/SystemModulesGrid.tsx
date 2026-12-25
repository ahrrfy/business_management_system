import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { useReducedMotion } from "framer-motion";
import { fmtAr } from "@/lib/money";
import { useMediaQuery } from "@/hooks/useMobile";
import type { ApplicationModule } from "@/lib/moduleRegistry";
import {
  getModuleTelemetry,
  type DashboardTelemetrySource,
  type ModuleTelemetry,
} from "./dashboardTelemetry";
import { Receipt, Boxes, Landmark, Layers, ShieldCheck } from "lucide-react";

export const SYSTEM_SECTIONS = [
  {
    id: 1,
    label: "المبيعات والتحصيل",
    accent: "var(--sec1-ink)",
    gradient: ["#2563eb", "#06b6d4"] as const,
    icon: Receipt,
  },
  {
    id: 2,
    label: "المخزون والمشتريات",
    accent: "var(--sec2-ink)",
    gradient: ["#059669", "#10b981"] as const,
    icon: Boxes,
  },
  {
    id: 3,
    label: "المالية والحسابات",
    accent: "var(--sec3-ink)",
    gradient: ["#7c3aed", "#ec4899"] as const,
    icon: Landmark,
  },
  {
    id: 4,
    label: "التشغيل والقنوات",
    accent: "var(--sec4-ink)",
    gradient: ["#ea580c", "#f59e0b"] as const,
    icon: Layers,
  },
  {
    id: 5,
    label: "الإدارة والنظام",
    accent: "var(--sec5-ink)",
    gradient: ["#0284c7", "#6366f1"] as const,
    icon: ShieldCheck,
  },
] as const;

/**
 * ترتيب أولوية التشغيل اليومي لشبكة Odoo 8×4 المفتوحة بلا فواصل أقسام (جميع الوحدات الـ 31):
 * الصف الأول يضع عصب البيع والمطبعة والتوصيل والمشتريات والخزينة والمخزون والعملاء في متناول اليد فوراً.
 */
const ODOO_8X4_PRIORITY: readonly string[] = [
  "pos", "sales", "workOrders", "delivery", "purchases", "treasury", "inventory", "crm",
  "reports", "store", "returns", "priceChecker", "reservations", "suppliers", "gifts", "digitalCards",
  "cardAccount", "chartOfAccounts", "statutoryAccounting", "zakatSadaqah", "exchange", "myWork", "myDeliveries", "productStudio",
  "contentDrafts", "assets", "announcements", "hr", "closing", "audit", "settings",
];

const PRIORITY_RANK = new Map(ODOO_8X4_PRIORITY.map((id, idx) => [id, idx]));

/** تسميات موجزة مريحة للعين على الشبكة الموحّدة دون فقدان المعنى الدقيق */
const COMPACT_TILE_LABELS: Readonly<Record<string, string>> = {
  statutoryAccounting: "الدليل المحاسبي",
  announcements: "إعلانات الشركة",
  cardAccount: "حساب البطاقة / البنك",
};

/** شارة رقمية مقتضبة وعالية التباين للأعداد الحقيقية التي تتطلب إجراءً فقط */
function resolveCompactBadge(
  moduleId: string,
  source?: DashboardTelemetrySource,
  telemetry?: ModuleTelemetry,
): { value: string; bg: string; aria: string } | null {
  if (!source) return null;
  if (moduleId === "sales" && (source.overdueARCount ?? 0) > 0) {
    return {
      value: fmtAr(source.overdueARCount!),
      bg: "var(--sem-neg)",
      aria: `${fmtAr(source.overdueARCount!)} ذمم متأخرة`,
    };
  }
  if (moduleId === "workOrders" && (source.overdueWorkOrders ?? 0) > 0) {
    return {
      value: fmtAr(source.overdueWorkOrders!),
      bg: "var(--sem-neg)",
      aria: `${fmtAr(source.overdueWorkOrders!)} أوامر شغل متأخرة`,
    };
  }
  if (moduleId === "inventory") {
    if ((source.lowStockCount ?? 0) > 0) {
      return {
        value: fmtAr(source.lowStockCount!),
        bg: "var(--stock-low)",
        aria: `${fmtAr(source.lowStockCount!)} أصناف مخزون منخفض`,
      };
    }
    if ((source.pendingStocktakesCount ?? 0) > 0) {
      return {
        value: fmtAr(source.pendingStocktakesCount!),
        bg: "var(--status-pending)",
        aria: `${fmtAr(source.pendingStocktakesCount!)} جرد معلّق`,
      };
    }
  }
  if (moduleId === "myWork" && (source.myOpenTasks ?? 0) > 0) {
    return {
      value: fmtAr(source.myOpenTasks!),
      bg: "var(--status-pending)",
      aria: `${fmtAr(source.myOpenTasks!)} مهام مفتوحة`,
    };
  }
  if (moduleId === "pos" && source.shift) {
    return {
      value: "",
      bg: "var(--sem-pos)",
      aria: telemetry?.text ?? "وردية نشطة",
    };
  }
  return null;
}

export function SystemModulesGrid({
  modules,
  telemetrySource,
}: {
  modules: readonly ApplicationModule[];
  telemetrySource?: DashboardTelemetrySource;
}) {
  const [, setLocation] = useLocation();
  const prefersReducedMotion = useReducedMotion();
  const isNarrowMobile = useMediaQuery("(max-width: 480px)");
  const isMobile = useMediaQuery("(max-width: 767px)");
  const isTablet = useMediaQuery("(min-width: 768px) and (max-width: 1099px)");
  const isCompactHeight = useMediaQuery("(max-height: 820px)");
  const isTightHeight = useMediaQuery("(max-height: 735px)");
  const isTallDesktop = useMediaQuery("(min-height: 890px)");

  const orderedModules = useMemo(() => {
    return [...modules].sort((a, b) => {
      const ra = PRIORITY_RANK.get(a.id) ?? 999;
      const rb = PRIORITY_RANK.get(b.id) ?? 999;
      return ra - rb;
    });
  }, [modules]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const launchTimerRef = useRef<number | null>(null);
  const [launchingId, setLaunchingId] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (launchTimerRef.current != null) {
        window.clearTimeout(launchTimerRef.current);
      }
    };
  }, []);

  // حركة ماك المنضبطة للأيقونة الواحدة فقط تحت المؤشر (نابض مخمّد حرجياً بلا ارتداد، وبلا تحريك الأيقونات المجاورة)
  useEffect(() => {
    const container = containerRef.current;
    if (!container || prefersReducedMotion) return;

    const tiles = Array.from(
      container.querySelectorAll<HTMLAnchorElement>("[data-odoo-tile]"),
    );
    const wraps = tiles.map((t) =>
      t.querySelector<HTMLSpanElement>("[data-odoo-icon-wrap]"),
    );
    const curScale = new Float32Array(tiles.length).fill(1);
    const curY = new Float32Array(tiles.length).fill(0);
    const tgtScale = new Float32Array(tiles.length).fill(1);
    const tgtY = new Float32Array(tiles.length).fill(0);
    let hoveredIdx = -1;
    let pressedIdx = -1;
    let rafId = 0;
    let lastTime = 0;

    const tick = (now: number) => {
      const dt = lastTime ? Math.min((now - lastTime) / 16.67, 2.2) : 1;
      lastTime = now;
      const alpha = 1 - Math.pow(0.74, dt);
      let moving = false;

      for (let i = 0; i < tiles.length; i += 1) {
        const w = wraps[i];
        if (!w) continue;
        let ts = tgtScale[i];
        let ty = tgtY[i];
        if (i === pressedIdx) {
          ts = 0.94;
          ty = 1.5;
        }
        const ds = ts - curScale[i];
        const dy = ty - curY[i];
        if (Math.abs(ds) > 0.001 || Math.abs(dy) > 0.04) {
          curScale[i] += ds * alpha;
          curY[i] += dy * alpha;
          moving = true;
        } else {
          curScale[i] = ts;
          curY[i] = ty;
        }
        const lift = Math.max(0, Math.min(1, (curScale[i] - 1) / 0.22));
        if (curScale[i] === 1 && curY[i] === 0) {
          w.style.transform = "";
        } else {
          w.style.transform = `translate3d(0, ${curY[i].toFixed(2)}px, 0) scale(${curScale[i].toFixed(4)})`;
        }
        w.style.setProperty("--tile-lift", lift.toFixed(3));
      }

      if (moving) {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = 0;
        lastTime = 0;
      }
    };

    const wake = () => {
      if (!rafId) rafId = requestAnimationFrame(tick);
    };

    const updateTargets = (idx: number, clientX: number, clientY: number) => {
      hoveredIdx = idx;
      for (let i = 0; i < tiles.length; i += 1) {
        const w = wraps[i];
        if (!w) continue;
        if (i === hoveredIdx) {
          tgtScale[i] = 1.22;
          tgtY[i] = -8;
          tiles[i].style.zIndex = "20";
          const rect = w.getBoundingClientRect();
          const sx = rect.width
            ? Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100))
            : 35;
          const sy = rect.height
            ? Math.max(0, Math.min(100, ((clientY - rect.top) / rect.height) * 100))
            : 25;
          w.style.setProperty("--tile-sx", `${sx.toFixed(1)}%`);
          w.style.setProperty("--tile-sy", `${sy.toFixed(1)}%`);
          w.style.setProperty("--tile-sheen", "1");
        } else {
          tgtScale[i] = 1;
          tgtY[i] = 0;
          tiles[i].style.zIndex = "";
          w.style.setProperty("--tile-sheen", "0");
        }
      }
      wake();
    };

    const onMove = (e: PointerEvent) => {
      const target = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>(
        "[data-odoo-tile]",
      );
      updateTargets(target ? tiles.indexOf(target) : -1, e.clientX, e.clientY);
    };
    const onLeave = () => {
      pressedIdx = -1;
      updateTargets(-1, 0, 0);
    };
    const onDown = (e: PointerEvent) => {
      const target = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>(
        "[data-odoo-tile]",
      );
      pressedIdx = target ? tiles.indexOf(target) : -1;
      wake();
    };
    const onUp = () => {
      if (pressedIdx !== -1) {
        pressedIdx = -1;
        wake();
      }
    };

    container.addEventListener("pointermove", onMove, { passive: true });
    container.addEventListener("pointerleave", onLeave);
    container.addEventListener("pointerdown", onDown);
    window.addEventListener("pointerup", onUp);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      container.removeEventListener("pointermove", onMove);
      container.removeEventListener("pointerleave", onLeave);
      container.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointerup", onUp);
    };
  }, [orderedModules, prefersReducedMotion]);

  const cols = isNarrowMobile ? 3 : isMobile ? 4 : isTablet ? 6 : 8;
  const iconSize = isNarrowMobile
    ? 64
    : isMobile
      ? 68
      : isTightHeight
        ? 68
        : isCompactHeight
          ? 74
          : isTallDesktop
            ? 86
            : 84;
  const rowGap = isTightHeight ? 10 : isCompactHeight ? 13 : isTallDesktop ? 20 : 16;
  const colGap = isMobile ? 8 : isCompactHeight ? 10 : 12;

  return (
    <>
      <style>{`
        .odoo-tile-wrap::after {
          content: "";
          position: absolute;
          inset: 0;
          border-radius: 22.8%;
          pointer-events: none;
          opacity: var(--tile-sheen, 0);
          background: radial-gradient(
            115% 115% at var(--tile-sx, 35%) var(--tile-sy, 25%),
            rgba(255, 255, 255, 0.52) 0%,
            rgba(255, 255, 255, 0.14) 34%,
            rgba(255, 255, 255, 0) 68%
          );
          mix-blend-mode: soft-light;
          transition: opacity 200ms ease;
        }
        .odoo-tile-img {
          filter: drop-shadow(
            0 calc(7px + var(--tile-lift, 0) * 13px) calc(11px + var(--tile-lift, 0) * 17px)
            rgba(15, 23, 42, calc(0.17 + var(--tile-lift, 0) * 0.14))
          );
        }
        .dark .odoo-tile-img {
          filter: drop-shadow(
            0 calc(8px + var(--tile-lift, 0) * 14px) calc(13px + var(--tile-lift, 0) * 18px)
            rgba(0, 0, 0, calc(0.56 + var(--tile-lift, 0) * 0.26))
          );
        }
        @keyframes odooTileArrive {
          from { opacity: 0; translate: 0 6px; }
          to   { opacity: 1; translate: 0 0; }
        }
        .odoo-tile {
          animation: odooTileArrive 260ms cubic-bezier(0.22, 1, 0.36, 1) both;
          animation-delay: var(--row-delay, 0ms);
        }
        .odoo-tile:hover .odoo-tile-label {
          color: var(--primary);
        }
        @keyframes odooMacHop {
          0%   { translate: 0 0; }
          38%  { translate: 0 -11px; }
          72%  { translate: 0 -2px; }
          100% { translate: 0 0; }
        }
        .odoo-tile-hopping .odoo-tile-wrap {
          animation: odooMacHop 380ms cubic-bezier(0.22, 1, 0.36, 1);
        }
          @media (prefers-reduced-motion: reduce) {
          .odoo-tile { animation: none !important; }
          .odoo-tile-wrap { transform: none !important; }
          .odoo-tile-wrap::after { display: none; }
          .odoo-tile-hopping .odoo-tile-wrap { animation: none !important; }
        }
      `}</style>

      <div
        ref={containerRef}
        style={{
          display: "grid",
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          gap: `${rowGap}px ${colGap}px`,
          maxWidth: 1160,
          width: "100%",
          margin: "0 auto",
          padding: isCompactHeight ? "4px 8px" : "8px 12px",
          alignItems: "start",
        }}
      >
        {orderedModules.map((module, idx) => {
          const telemetry = getModuleTelemetry(module.id, telemetrySource);
          const badge = resolveCompactBadge(module.id, telemetrySource, telemetry);
          const displayLabel = COMPACT_TILE_LABELS[module.id] ?? module.label;
          const rowIdx = Math.floor(idx / cols);
          const ariaText = badge
            ? `${module.label} — ${badge.aria}`
            : telemetry
              ? `${module.label} — ${telemetry.text}`
              : module.label;

          return (
            <Link
              key={module.id}
              href={module.href}
              data-odoo-tile={module.id}
              aria-label={ariaText}
              title={`${module.label} — ${module.description}`}
              onClick={(e) => {
                if (
                  !prefersReducedMotion &&
                  e.button === 0 &&
                  !e.metaKey &&
                  !e.ctrlKey &&
                  !e.shiftKey &&
                  !e.altKey
                ) {
                  e.preventDefault();
                  if (launchTimerRef.current != null) {
                    window.clearTimeout(launchTimerRef.current);
                  }
                  setLaunchingId(module.id);
                  launchTimerRef.current = window.setTimeout(() => {
                    launchTimerRef.current = null;
                    setLocation(module.href);
                  }, 140);
                }
              }}
              className={`odoo-tile ${launchingId === module.id ? "odoo-tile-hopping" : ""} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xl`}
              style={{
                position: "relative",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "flex-start",
                gap: isCompactHeight ? 4 : 6,
                padding: isCompactHeight ? "3px 2px 2px" : "5px 3px 3px",
                textDecoration: "none",
                color: "inherit",
                minWidth: 0,
                WebkitTapHighlightColor: "transparent",
                ["--row-delay" as string]: `${rowIdx * 32}ms`,
              }}
            >
              <span
                data-odoo-icon-wrap
                className="odoo-tile-wrap"
                style={{
                  position: "relative",
                  width: iconSize,
                  height: iconSize,
                  borderRadius: "22.8%",
                  flexShrink: 0,
                  transformOrigin: "50% 84%",
                  willChange: prefersReducedMotion ? "auto" : "transform",
                }}
              >
                <img
                  src={`/icons/home/${module.id}.webp`}
                  alt=""
                  aria-hidden
                  draggable={false}
                  className="odoo-tile-img"
                  style={{
                    width: "100%",
                    height: "100%",
                    display: "block",
                    objectFit: "contain",
                    userSelect: "none",
                  }}
                />

                {badge && (
                  <span
                    dir="ltr"
                    style={{
                      position: "absolute",
                      top: -5,
                      left: -6,
                      zIndex: 3,
                      minWidth: badge.value === "" ? 14 : 22,
                      height: badge.value === "" ? 14 : 19,
                      padding: badge.value === "" ? 0 : "0 6px",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      borderRadius: 9999,
                      fontSize: badge.value === "" ? "0.5rem" : "0.6875rem",
                      fontWeight: 800,
                      fontVariantNumeric: "tabular-nums",
                      color: "#FFFFFF",
                      background: badge.bg,
                      border: "1.75px solid var(--dash-bg)",
                      boxShadow: "0 2px 6px rgba(0, 0, 0, 0.28)",
                      lineHeight: 1,
                    }}
                  >
                    {badge.value}
                  </span>
                )}
              </span>

              <span
                className="odoo-tile-label"
                style={{
                  fontSize: isTightHeight
                    ? "0.71875rem"
                    : isCompactHeight
                      ? "0.75rem"
                      : "0.78125rem",
                  fontWeight: 700,
                  color: "var(--dash-text)",
                  lineHeight: 1.26,
                  textAlign: "center",
                  maxWidth: "100%",
                  display: "-webkit-box",
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: "vertical",
                  overflow: "hidden",
                  overflowWrap: "break-word",
                  transition: "color 140ms ease",
                }}
              >
                {displayLabel}
              </span>
            </Link>
          );
        })}
      </div>
    </>
  );
}
