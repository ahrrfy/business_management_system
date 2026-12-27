import { fmtAr } from "@/lib/money";
import React, { useMemo } from "react";
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from "recharts";

export interface MethodSlice {
  key: string;
  label: string;
  inTotal: string;
  outTotal: string;
  count: number;
}

interface PaymentMethodDonutProps {
  data: MethodSlice[];
  loading?: boolean;
  height?: number;
  /** "in" يَعرض المقبوضات، "out" المدفوعات. */
  direction?: "in" | "out";
}

// رموز الرسوم البيانية الموحّدة الداعمة للوضعين الفاتح والداكن من tokens.css.
const INFLOW_COLORS: Record<string, string> = {
  CASH: "var(--chart-cash)",
  CARD: "var(--chart-card)",
  TRANSFER: "var(--chart-transfer)",
  CHECK: "var(--chart-check)",
  WALLET: "var(--chart-wallet)",
};

const OUTFLOW_COLORS: Record<string, string> = {
  CASH: "var(--chart-out)",
  CARD: "var(--chart-card)",
  TRANSFER: "var(--chart-transfer)",
  CHECK: "var(--chart-check)",
  WALLET: "var(--chart-wallet)",
};

interface DonutSliceDatum {
  name: string;
  key: string;
  value: number;
  count: number;
  fill: string;
}

function MethodTooltip({
  active,
  payload,
  total,
}: {
  active?: boolean;
  payload?: { payload?: DonutSliceDatum }[];
  total: number;
}) {
  const item = active ? payload?.[0]?.payload : undefined;
  if (!item) return null;
  const pct = total > 0 ? ((item.value / total) * 100).toFixed(1) : "0.0";
  return (
    <div className="rounded-xl border border-border/75 bg-popover/95 px-3 py-2 text-xs text-popover-foreground shadow-lg backdrop-blur-md font-['Cairo',sans-serif]">
      <div className="mb-1 flex items-center gap-1.5 border-b border-border/60 pb-1 font-bold">
        <span className="size-2.5 shrink-0 rounded-full" style={{ background: item.fill }} />
        <span>{item.name}</span>
      </div>
      <div className="flex items-center justify-between gap-4">
        <span className="text-muted-foreground">المبلغ</span>
        <span className="tabular-nums font-bold text-foreground" dir="ltr">
          {fmtAr(item.value)}
        </span>
      </div>
      <div className="mt-0.5 flex items-center justify-between gap-4">
        <span className="text-muted-foreground">الحصة ({item.count} حركة)</span>
        <span className="tabular-nums font-semibold text-muted-foreground" dir="ltr">
          {pct}%
        </span>
      </div>
    </div>
  );
}

export function PaymentMethodDonut({
  data,
  loading,
  height = 240,
  direction = "in",
}: PaymentMethodDonutProps) {
  const palette = direction === "out" ? OUTFLOW_COLORS : INFLOW_COLORS;
  const slices = useMemo<DonutSliceDatum[]>(
    () =>
      data
        .map((d) => ({
          name: d.label,
          key: d.key,
          value: Number(direction === "in" ? d.inTotal : d.outTotal),
          count: d.count,
          fill: palette[d.key] ?? "var(--muted-foreground)",
        }))
        .filter((d) => d.value > 0),
    [data, direction, palette],
  );

  const total = slices.reduce((sum, s) => sum + s.value, 0);

  if (loading) {
    return (
      <div className="rounded-xl border border-border/70 bg-card p-4 animate-pulse">
        <div className="h-3 w-32 bg-muted rounded mb-3" />
        <div className="bg-muted rounded-full mx-auto" style={{ width: 180, height: 180 }} />
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-border/70 bg-card p-4 shadow-2xs font-['Cairo',sans-serif]">
      <div className="mb-3 flex items-center gap-2">
        <span
          aria-hidden
          className="size-2.5 shrink-0 rounded-full"
          style={{ background: direction === "in" ? "var(--chart-cash)" : "var(--chart-out)" }}
        />
        <h3 className="text-sm font-bold text-foreground">
          {direction === "in" ? "المقبوضات بطرق الدفع" : "المدفوعات بطرق الدفع"}
        </h3>
      </div>

      {slices.length === 0 ? (
        <div
          className="flex items-center justify-center text-sm text-muted-foreground bg-muted/30 rounded-lg"
          style={{ height }}
        >
          لا حركات في الفترة.
        </div>
      ) : (
        <>
          <div className="relative" style={{ height }} role="img" aria-label={`${direction === "in" ? "المقبوضات" : "المدفوعات"} بطرق الدفع — الإجمالي ${fmtAr(total)} دينار. التفصيل في القائمة أدناه.`}>
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Tooltip content={<MethodTooltip total={total} />} />
                <Pie
                  data={slices}
                  dataKey="value"
                  innerRadius="60%"
                  outerRadius="85%"
                  paddingAngle={2}
                  isAnimationActive={false}
                >
                  {slices.map((s) => (
                    <Cell key={s.key} fill={s.fill} stroke="transparent" />
                  ))}
                </Pie>
              </PieChart>
            </ResponsiveContainer>
            <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
              <div className="text-xs text-muted-foreground">الإجمالي</div>
              <div className="text-lg font-extrabold tabular-nums text-foreground" dir="ltr">
                {fmtAr(total)}
              </div>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-1.5 mt-3 text-xs">
            {slices.map((s) => {
              const pct = total > 0 ? ((s.value / total) * 100).toFixed(0) : "0";
              return (
                <div key={s.key} className="flex items-center gap-2">
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                    style={{ background: s.fill }}
                  />
                  <span className="flex-1 truncate">{s.name}</span>
                  <span className="tabular-nums font-semibold text-muted-foreground" dir="ltr">
                    {pct}%
                  </span>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
