/**
 * client/src/components/offers/OfferKpiSummary.tsx
 *
 * Compact macOS KPI indicator strip and single-line operational alert bar.
 */

import { TriangleAlert } from "lucide-react";
import { formatIqd } from "@/lib/money";
import type { OfferOperationalSignals, OfferPerformanceSummary } from "./offersTypes";

export interface OfferKpiSummaryProps {
  summary?: OfferPerformanceSummary;
  signals: OfferOperationalSignals;
  canSeeCost?: boolean;
  isLoading?: boolean;
}

export function OfferKpiSummary({ summary, signals, canSeeCost = false }: OfferKpiSummaryProps) {
  const showProfit = canSeeCost && summary?.grossProfit !== null;
  const alertItems: string[] = [];
  if (showProfit && signals.negative.length > 0) {
    alertItems.push(`${signals.negative.length} عروض تبيع بخسارة (أقل من الكلفة)`);
  }
  if (signals.unusedActive.length > 0) {
    alertItems.push(`${signals.unusedActive.length} عروض فعّالة بلا فواتير بعد`);
  }
  if (signals.expiredActive.length > 0) {
    alertItems.push(`${signals.expiredActive.length} عروض انتهت مدتها وبقيت مفعّلة`);
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border border-border/80 bg-muted/25 px-3.5 py-2 text-xs">
        <div className="flex items-center gap-1.5">
          <span className="text-muted-foreground">العروض الفعّالة الآن:</span>
          <span className="font-extrabold tabular-nums text-[var(--sem-pos)]">{signals.activeNow.length}</span>
          {signals.scheduled.length > 0 && (
            <span className="text-[11px] text-muted-foreground">({signals.scheduled.length} تبدأ قريباً)</span>
          )}
        </div>
        <span className="text-border" aria-hidden>|</span>
        <div className="flex items-center gap-1.5">
          <span className="text-muted-foreground">فواتير شملتها العروض:</span>
          <span className="font-extrabold tabular-nums">{summary?.invoiceCount ?? 0}</span>
        </div>
        <span className="text-border" aria-hidden>|</span>
        <div className="flex items-center gap-1.5">
          <span className="text-muted-foreground">مبيعات العروض الصافية:</span>
          <span className="font-extrabold tabular-nums">{formatIqd(summary?.netSales ?? "0")}</span>
        </div>
        <span className="text-border" aria-hidden>|</span>
        <div className="flex items-center gap-1.5">
          <span className="text-muted-foreground">مجموع الخصومات الممنوحة:</span>
          <span className="font-extrabold tabular-nums">{formatIqd(summary?.discount ?? "0")}</span>
        </div>
        {showProfit && (
          <>
            <span className="text-border" aria-hidden>|</span>
            <div className="flex items-center gap-1.5" title="بعد الكلفة والراجع">
              <span className="text-muted-foreground">صافي الربح من العروض:</span>
              <span className="font-extrabold tabular-nums">{formatIqd(summary?.grossProfit ?? "0")}</span>
            </div>
          </>
        )}
      </div>

      {alertItems.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-1.5 text-xs">
          <TriangleAlert aria-hidden className="size-3.5 shrink-0 text-[var(--sem-warn)]" />
          <span className="font-semibold text-[var(--sem-warn)]">ملاحظات تحتاج متابعة:</span>
          <span className="text-foreground/90">{alertItems.join(" · ")}</span>
        </div>
      )}
    </div>
  );
}
