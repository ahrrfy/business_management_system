import type React from "react";
import { ChevronLeft } from "lucide-react";
import { Link } from "wouter";

export const CASHIER_THEME = {
  bg: "var(--dash-bg)",
  cardBg: "var(--dash-card-bg)",
  cardBord: "var(--dash-card-bord)",
  secLine: "var(--dash-sec-line)",
  secLabel: "var(--dash-sec-label)",
  text: "var(--dash-text)",
  sub: "var(--dash-sub)",
  muted: "var(--dash-muted)",
  featuredBg: "var(--dash-featured-bg)",
  featuredBd: "var(--dash-featured-bd)",
} as const;

export interface Tile {
  href: string;
  name: string;
  desc?: string;
  /** عدّادٌ يستحقّ نظرةً قبل فتح البطاقة (صفرٌ ⇒ لا يُعرَض — لا ضوضاءَ بلا خبر). */
  badge?: number;
  badgeHint?: string;
  badgeVariant?: "warn" | "success" | "info";
  iconSrc?: string;
  icon?: React.ComponentType<{
    className?: string;
    style?: React.CSSProperties;
  }>;
}

/** مجموعةُ بطاقاتٍ بعنوانٍ — متناغمة مع شبكة الشاشة الرئيسية الجديدة بنمط macOS. */
export function TileGroup({
  label,
  hint,
  tiles,
}: {
  label: string;
  hint?: string;
  tiles: Tile[];
}) {
  if (tiles.length === 0) return null;
  return (
    <section
      style={{ display: "flex", flexDirection: "column", gap: 10 }}
      aria-label={label}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <h2
          style={{
            fontSize: "0.75rem",
            fontWeight: 800,
            color: CASHIER_THEME.secLabel,
            margin: 0,
            letterSpacing: "0.02em",
          }}
        >
          {label}
        </h2>
        {hint && (
          <span style={{ fontSize: "0.6875rem", color: CASHIER_THEME.muted }}>
            {hint}
          </span>
        )}
        <div
          style={{ flex: 1, height: 1, background: CASHIER_THEME.secLine }}
          aria-hidden
        />
      </div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns:
            "repeat(auto-fit, minmax(min(100%, 245px), 1fr))",
          gap: 12,
        }}
      >
        {tiles.map((t) => {
          const Icon = t.icon;
          const hasBadge = Boolean(t.badge && t.badge > 0);
          const badgeBg =
            t.badgeVariant === "success"
              ? "var(--sem-pos-bg)"
              : t.badgeVariant === "info"
                ? "var(--sem-info-bg)"
                : "var(--sem-warn-bg)";
          const badgeColor =
            t.badgeVariant === "success"
              ? "var(--sem-pos)"
              : t.badgeVariant === "info"
                ? "var(--sem-info)"
                : "var(--sem-warn)";

          return (
            <Link
              key={t.href}
              href={t.href}
              className="group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0A6B53]/40 hover:-translate-y-0.5 hover:border-[#0A6B53]/45 hover:shadow-[0_12px_28px_-10px_rgba(10,107,83,0.18)] active:scale-[0.99]"
              style={{
                position: "relative",
                overflow: "hidden",
                background:
                  "linear-gradient(180deg, color-mix(in oklch, #0A6B53 4%, var(--dash-card-bg)) 0%, var(--dash-card-bg) 70%)",
                border: `1px solid ${CASHIER_THEME.cardBord}`,
                borderRadius: 16,
                padding: "13px 15px",
                textDecoration: "none",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                minHeight: 74,
                boxShadow:
                  "0 2px 6px -1px rgba(15, 23, 42, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.45)",
                transition:
                  "transform 0.18s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.18s ease, border-color 0.18s ease",
              }}
            >
              <span
                aria-hidden
                className="opacity-70 transition-opacity duration-200 group-hover:opacity-100"
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  height: 2.5,
                  background: hasBadge
                    ? badgeColor
                    : "linear-gradient(90deg, #0A6B53, #C8940A)",
                }}
              />
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  minWidth: 0,
                }}
              >
                {t.iconSrc ? (
                  <span
                    aria-hidden
                    className="grid size-12 shrink-0 place-items-center rounded-xl border border-border/65 bg-gradient-to-b from-background/95 to-muted/50 shadow-2xs transition-transform duration-200 group-hover:scale-105"
                  >
                    <img
                      src={t.iconSrc}
                      alt=""
                      aria-hidden
                      draggable={false}
                      style={{
                        width: 36,
                        height: 36,
                        objectFit: "contain",
                        filter: "drop-shadow(0 3px 6px rgba(15, 23, 42, 0.14))",
                      }}
                    />
                  </span>
                ) : Icon ? (
                  <span
                    aria-hidden
                    className="grid size-11 shrink-0 place-items-center rounded-xl border border-border/65 bg-muted/60 text-foreground"
                  >
                    <Icon style={{ width: 18, height: 18 }} />
                  </span>
                ) : null}
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: "0.9375rem",
                      fontWeight: 800,
                      color: CASHIER_THEME.text,
                      lineHeight: 1.3,
                    }}
                  >
                    {t.name}
                  </div>
                  {t.desc && (
                    <div
                      style={{
                        fontSize: "0.75rem",
                        color: CASHIER_THEME.muted,
                        lineHeight: 1.4,
                        marginTop: 2,
                      }}
                    >
                      {t.desc}
                    </div>
                  )}
                </div>
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  flexShrink: 0,
                }}
              >
                {hasBadge && (
                  <span
                    title={t.badgeHint}
                    style={{
                      minWidth: 26,
                      padding: "3px 9px",
                      borderRadius: 999,
                      background: badgeBg,
                      border: `1px solid color-mix(in oklch, ${badgeColor} 30%, transparent)`,
                      color: badgeColor,
                      fontSize: "0.75rem",
                      fontWeight: 900,
                      textAlign: "center",
                    }}
                  >
                    {t.badge && t.badge > 99 ? "99+" : t.badge}
                  </span>
                )}
                <ChevronLeft
                  aria-hidden
                  className="size-4 text-muted-foreground/60 transition-transform duration-200 group-hover:-translate-x-0.5 group-hover:text-foreground"
                />
              </div>
            </Link>
          );
        })}
      </div>
    </section>
  );
}
