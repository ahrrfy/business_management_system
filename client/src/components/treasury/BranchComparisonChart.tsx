import { fmtAr } from "@/lib/money";
import React, { useMemo } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

interface BranchRow {
  branchId: number;
  branchName: string;
  drawer: number;
  drawerBlindProtected?: boolean;
  treasury?: number; // اختياري للكاشير
}

interface BranchComparisonChartProps {
  data: BranchRow[];
  loading?: boolean;
  showTreasury?: boolean;
  height?: number;
}

const abbreviateNumber = (n: number): string => {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return String(Math.round(n));
};

const BRAND_DRAWER = "var(--chart-1)";
const BRAND_TREASURY = "var(--chart-3)";

interface TooltipPayload {
  name: string;
  value: number;
  color: string;
  payload?: { drawerBlindProtected?: boolean };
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
  const isBlindDrawer = Boolean(payload[0]?.payload?.drawerBlindProtected);
  const total = payload.reduce((s, p) => s + p.value, 0);
  return (
    <div className="rounded-xl border border-border/75 bg-popover/95 px-3 py-2 text-xs text-popover-foreground shadow-lg backdrop-blur-md font-['Cairo',sans-serif]">
      <div className="mb-1.5 border-b border-border/60 pb-1 font-bold">{label}</div>
      <div className="space-y-1">
        {payload.map((p) => {
          const hideVal = isBlindDrawer && p.name === "درج";
          return (
            <div key={p.name} className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-1.5">
                <span className="size-2.5 shrink-0 rounded-full" style={{ background: p.color }} />
                <span className="text-muted-foreground">{p.name}</span>
              </div>
              {hideVal ? (
                <span className="text-2xs font-medium text-muted-foreground">محجوب للجرد الأعمى</span>
              ) : (
                <span className="tabular-nums font-bold text-foreground" dir="ltr">
                  {fmtAr(p.value)}
                </span>
              )}
            </div>
          );
        })}
      </div>
      {!isBlindDrawer && (
        <div className="border-t border-border/60 mt-1.5 pt-1.5 flex items-center justify-between gap-4">
          <span className="text-muted-foreground">الإجمالي</span>
          <span className="tabular-nums font-extrabold text-foreground" dir="ltr">
            {fmtAr(total)}
          </span>
        </div>
      )}
    </div>
  );
}

export function BranchComparisonChart({
  data,
  loading,
  showTreasury = true,
  height = 220,
}: BranchComparisonChartProps) {
  const chartData = useMemo(
    () =>
      data.map((d) => ({
        name: d.branchName,
        درج: d.drawerBlindProtected ? 0 : d.drawer,
        خزينة: showTreasury ? d.treasury ?? 0 : 0,
        drawerBlindProtected: Boolean(d.drawerBlindProtected),
      })),
    [data, showTreasury],
  );

  if (loading) {
    return (
      <div className="rounded-xl border border-border/70 bg-card p-4 animate-pulse">
        <div className="h-3 w-32 bg-muted rounded mb-3" />
        <div className="bg-muted rounded-lg" style={{ height }} />
      </div>
    );
  }

  const isEmpty = chartData.every((d) => d.درج === 0 && d.خزينة === 0);

  return (
    <div className="rounded-xl border border-border/70 bg-card p-4 shadow-2xs font-['Cairo',sans-serif]">
      <h3 className="text-sm font-bold text-foreground mb-3">مقارنة أرصدة الفروع</h3>
      {isEmpty ? (
        <div
          className="flex items-center justify-center text-sm text-muted-foreground bg-muted/30 rounded-lg"
          style={{ height }}
        >
          لا أرصدة لعرضها.
        </div>
      ) : (
        <div role="img" aria-label={`مقارنة أرصدة الفروع: ${chartData.map((d) => d.drawerBlindProtected ? `${d.name} خزينة ${fmtAr(d.خزينة)} (الدرج محجوب للجرد الأعمى)` : `${d.name} ${fmtAr(d.درج + d.خزينة)}`).join("، ")} دينار.`}>
        <ResponsiveContainer width="100%" height={height}>
          <BarChart data={chartData} margin={{ top: 5, right: 8, left: -8, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" className="stroke-border/45" />
            <XAxis dataKey="name" tick={{ fontSize: 12, fontFamily: "Cairo, sans-serif", fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} />
            <YAxis tickFormatter={abbreviateNumber} tick={{ fontSize: 12, fontFamily: "Cairo, sans-serif", fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} />
            <Tooltip content={<FmtTooltip />} />
            <Legend wrapperStyle={{ fontSize: 12, fontFamily: "Cairo, sans-serif" }} />
            <Bar dataKey="درج" stackId="bal" fill={BRAND_DRAWER} radius={showTreasury ? [0, 0, 0, 0] : [4, 4, 0, 0]} />
            {showTreasury && <Bar dataKey="خزينة" stackId="bal" fill={BRAND_TREASURY} radius={[4, 4, 0, 0]} />}
          </BarChart>
        </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
