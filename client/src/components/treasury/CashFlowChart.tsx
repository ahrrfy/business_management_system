import { fmtAr } from "@/lib/money";
import React, { useMemo, useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

export interface DailyPoint {
  day: string;
  inflow: string;
  outflow: string;
  net: string;
}

interface CashFlowChartProps {
  data: DailyPoint[];
  loading?: boolean;
  height?: number;
}

type Variant = "area" | "line" | "bar";

const shortDate = (d: string) => {
  // d = YYYY-MM-DD ⇒ "MM/DD" بـالأرقام اللاتينية (للقراءة السريعة في chart).
  const [, m, dd] = d.split("-");
  return `${m}/${dd}`;
};

const abbreviateNumber = (n: number): string => {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
};

const BRAND_INFLOW = "var(--chart-cash)";
const BRAND_OUTFLOW = "var(--chart-out)";
const AXIS_TICK = { fontSize: 12, fontFamily: "Cairo, sans-serif", fill: "var(--muted-foreground)" } as const;

export function CashFlowChart({ data, loading, height = 300 }: CashFlowChartProps) {
  const [variant, setVariant] = useState<Variant>("area");

  const chartData = useMemo(
    () =>
      data.map((d) => ({
        day: shortDate(d.day),
        inflow: Number(d.inflow),
        outflow: Number(d.outflow),
        net: Number(d.net),
      })),
    [data],
  );

  // ملخّص نصّي للقارئ الشاشي (WCAG: بديل نصّي للرسم) — إجماليات الفترة.
  const totals = useMemo(
    () => chartData.reduce(
      (a, d) => ({ inflow: a.inflow + d.inflow, outflow: a.outflow + d.outflow, net: a.net + d.net }),
      { inflow: 0, outflow: 0, net: 0 },
    ),
    [chartData],
  );

  if (loading) {
    return (
      <div className="rounded-xl border border-border/70 bg-card p-4 animate-pulse">
        <div className="h-3 w-32 bg-muted rounded mb-3" />
        <div className="bg-muted rounded-lg" style={{ height }} />
      </div>
    );
  }

  const isEmpty = chartData.every((d) => d.inflow === 0 && d.outflow === 0);

  return (
    <div className="rounded-xl border border-border/70 bg-card p-4 shadow-2xs font-['Cairo',sans-serif]">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-bold text-foreground">التدفّق النقدي — {data.length} يوماً</h3>
        <div
          role="tablist"
          aria-label="نمط مخطط التدفق النقدي"
          onKeyDown={(e) => {
            const opts: Variant[] = ["area", "line", "bar"];
            const idx = opts.indexOf(variant);
            const nextIdx =
              e.key === "ArrowLeft"
                ? (idx + 1) % opts.length
                : e.key === "ArrowRight"
                  ? (idx - 1 + opts.length) % opts.length
                  : e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? opts.length - 1
                      : -1;
            if (nextIdx >= 0) {
              e.preventDefault();
              setVariant(opts[nextIdx]);
              const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
              btns[nextIdx]?.focus();
            }
          }}
          className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 text-xs shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {[
            { k: "area", label: "منطقة" },
            { k: "line", label: "خط" },
            { k: "bar", label: "أعمدة" },
          ].map((opt) => (
            <button
              key={opt.k}
              type="button"
              role="tab"
              tabIndex={variant === opt.k ? 0 : -1}
              aria-selected={variant === opt.k}
              onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
              onClick={() => setVariant(opt.k as Variant)}
              className={
                variant === opt.k
                  ? "shrink-0 whitespace-nowrap rounded-lg border border-border/80 bg-[var(--macos-pill-bg,var(--card))] px-2.5 py-1 font-bold text-foreground shadow-[var(--macos-pill-shadow)] transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] dark:border-[#2a3850]"
                  : "shrink-0 whitespace-nowrap rounded-lg border border-transparent px-2.5 py-1 text-muted-foreground transition-[color,background-color,border-color,box-shadow,transform] duration-150 hover:text-foreground active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
              }
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {isEmpty ? (
        <div
          className="flex items-center justify-center text-sm text-muted-foreground bg-muted/30 rounded-lg"
          style={{ height }}
        >
          لا حركات نقدية في الفترة المعروضة.
        </div>
      ) : (
        <div role="img" aria-label={`رسم التدفّق النقدي لـ${data.length} يوماً. إجمالي المقبوضات ${fmtAr(totals.inflow)} دينار، إجمالي المدفوعات ${fmtAr(totals.outflow)} دينار، الصافي ${fmtAr(totals.net)} دينار.`}>
        <ResponsiveContainer width="100%" height={height}>
          {variant === "bar" ? (
            <BarChart data={chartData} margin={{ top: 5, right: 8, left: -8, bottom: 0 }}>
              {/* تمييز غير لوني (WCAG pattern-texture): المدفوعات بتظليل مائل + المقبوضات صلبة — لعمى الألوان أحمر/أخضر. */}
              <defs>
                <pattern id="cashHatchOut" patternUnits="userSpaceOnUse" width="6" height="6" patternTransform="rotate(45)">
                  <rect width="6" height="6" fill={BRAND_OUTFLOW} opacity="0.18" />
                  <line x1="0" y1="0" x2="0" y2="6" stroke={BRAND_OUTFLOW} strokeWidth="2.5" />
                </pattern>
              </defs>
              <CartesianGrid strokeDasharray="3 3" className="stroke-border/45" />
              <XAxis dataKey="day" reversed tick={AXIS_TICK} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={abbreviateNumber} tick={AXIS_TICK} axisLine={false} tickLine={false} />
              <Tooltip content={<FmtTooltip />} />
              <Legend wrapperStyle={{ fontSize: 12, fontFamily: "Cairo, sans-serif" }} />
              <Bar dataKey="inflow" name="مقبوضات" fill={BRAND_INFLOW} radius={[4, 4, 0, 0]} />
              <Bar dataKey="outflow" name="مدفوعات" fill="url(#cashHatchOut)" stroke={BRAND_OUTFLOW} radius={[4, 4, 0, 0]} />
            </BarChart>
          ) : variant === "line" ? (
            <LineChart data={chartData} margin={{ top: 5, right: 8, left: -8, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" className="stroke-border/45" />
              <XAxis dataKey="day" reversed tick={AXIS_TICK} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={abbreviateNumber} tick={AXIS_TICK} axisLine={false} tickLine={false} />
              <Tooltip content={<FmtTooltip />} />
              <Legend wrapperStyle={{ fontSize: 12, fontFamily: "Cairo, sans-serif" }} />
              <Line type="monotone" dataKey="inflow" name="مقبوضات" stroke={BRAND_INFLOW} strokeWidth={2.25} dot={false} />
              <Line type="monotone" dataKey="outflow" name="مدفوعات" stroke={BRAND_OUTFLOW} strokeWidth={2} strokeDasharray="5 4" dot={false} />
            </LineChart>
          ) : (
            <AreaChart data={chartData} margin={{ top: 5, right: 8, left: -8, bottom: 0 }}>
              <defs>
                <linearGradient id="gradIn" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={BRAND_INFLOW} stopOpacity={0.32} />
                  <stop offset="100%" stopColor={BRAND_INFLOW} stopOpacity={0} />
                </linearGradient>
                <linearGradient id="gradOut" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={BRAND_OUTFLOW} stopOpacity={0.26} />
                  <stop offset="100%" stopColor={BRAND_OUTFLOW} stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" className="stroke-border/45" />
              <XAxis dataKey="day" reversed tick={AXIS_TICK} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={abbreviateNumber} tick={AXIS_TICK} axisLine={false} tickLine={false} />
              <Tooltip content={<FmtTooltip />} />
              <Legend wrapperStyle={{ fontSize: 12, fontFamily: "Cairo, sans-serif" }} />
              <Area
                type="monotone"
                dataKey="inflow"
                name="مقبوضات"
                stroke={BRAND_INFLOW}
                strokeWidth={2.25}
                fill="url(#gradIn)"
              />
              <Area
                type="monotone"
                dataKey="outflow"
                name="مدفوعات"
                stroke={BRAND_OUTFLOW}
                strokeWidth={2}
                strokeDasharray="5 4"
                fill="url(#gradOut)"
              />
            </AreaChart>
          )}
        </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}

interface TooltipPayload {
  name: string;
  value: number;
  color: string;
  dataKey?: string;
}

function FmtTooltip({
  active,
  payload,
  label,
}: {
  active?: boolean;
  payload?: TooltipPayload[];
  label?: string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  return (
    <div className="rounded-xl border border-border/75 bg-popover/95 px-3 py-2 text-xs text-popover-foreground shadow-lg backdrop-blur-md font-['Cairo',sans-serif]">
      <div className="mb-1.5 border-b border-border/60 pb-1 font-bold tabular-nums" dir="ltr">
        {label}
      </div>
      <div className="space-y-1">
        {payload.map((p) => {
          const dotColor = p.dataKey === "outflow" ? BRAND_OUTFLOW : p.dataKey === "inflow" ? BRAND_INFLOW : p.color;
          return (
            <div key={p.name} className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-1.5">
                <span className="size-2.5 shrink-0 rounded-full" style={{ background: dotColor }} />
                <span className="text-muted-foreground">{p.name}</span>
              </div>
              <span className="tabular-nums font-bold text-foreground" dir="ltr">
                {fmtAr(p.value)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
