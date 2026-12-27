import { Input } from "@/components/ui/input";
import { D, fmtAr } from "@/lib/money";
import { IQD_DENOMINATIONS } from "@shared/shiftCashGovernance";
import { useEffect, useMemo, useState } from "react";

const PER_BILL_CAP = 10_000;

interface CashCounterProps {
  value?: Record<number, number>;
  onChange: (counts: Record<number, number>, totalIQD: string) => void;
  disabled?: boolean;
}

export function CashCounter({ value, onChange, disabled }: CashCounterProps) {
  const [internalCounts, setInternalCounts] = useState<Record<number, number>>({});
  const counts = value ?? internalCounts;

  const total = useMemo(() => {
    let t = D(0);
    for (const denom of IQD_DENOMINATIONS) {
      const n = Math.max(0, Math.floor(counts[denom] ?? 0));
      t = t.plus(D(denom).times(n));
    }
    return t.toDecimalPlaces(2).toFixed(2);
  }, [counts]);

  const handleSet = (denom: number, raw: string) => {
    const num = raw === "" ? 0 : Math.max(0, Math.min(PER_BILL_CAP, Math.floor(Number(raw) || 0)));
    const nextCounts = { ...counts, [denom]: num };
    if (!value) {
      setInternalCounts(nextCounts);
    }
    let t = D(0);
    for (const d of IQD_DENOMINATIONS) {
      const n = Math.max(0, Math.floor(nextCounts[d] ?? 0));
      t = t.plus(D(d).times(n));
    }
    const nextTotal = t.toDecimalPlaces(2).toFixed(2);
    onChange(nextCounts, nextTotal);
  };

  return (
    <div className="rounded-xl border border-border/80 bg-card shadow-xs">
      <div className="px-4 py-2.5 border-b flex items-center justify-between">
        <h4 className="text-sm font-semibold">عدّاد فئات العملة (د.ع)</h4>
        <span className="text-xs text-muted-foreground">دليل العد</span>
      </div>
      <div className="p-3 space-y-1.5">
        {IQD_DENOMINATIONS.map((denom) => {
          const n = counts[denom] ?? 0;
          const subtotal = D(denom).times(n).toNumber();
          return (
            <div key={denom} className="grid grid-cols-12 items-center gap-2 text-sm">
              <div className="col-span-3 font-medium tabular-nums" dir="ltr">
                {denom.toLocaleString("en-US")}
              </div>
              <div className="col-span-1 text-center text-muted-foreground">×</div>
              <Input
                type="number"
                min={0}
                max={PER_BILL_CAP}
                step={1}
                inputMode="numeric"
                aria-label={`عدد أوراق فئة ${denom.toLocaleString("en-US")} دينار`}
                value={n || ""}
                disabled={disabled}
                onChange={(e) => handleSet(denom, e.target.value)}
                className="col-span-3 h-11 text-base text-center tabular-nums"
                placeholder="0"
              />
              <div className="col-span-1 text-center text-muted-foreground">=</div>
              <div className="col-span-4 text-end tabular-nums text-muted-foreground" dir="ltr">
                {subtotal > 0 ? fmtAr(subtotal) : "—"}
              </div>
            </div>
          );
        })}
      </div>
      <div className="px-4 py-3 border-t bg-muted/30 flex items-center justify-between">
        <span className="text-sm font-semibold">المجموع المعدود</span>
        <span className="text-lg font-bold tabular-nums text-primary" dir="ltr">
          {fmtAr(total)}
        </span>
      </div>
    </div>
  );
}
