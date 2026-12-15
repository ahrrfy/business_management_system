import { Badge } from "@/components/ui/badge";
import { Truck, AlertTriangle } from "lucide-react";

function fmtIqd(val: string | number | null | undefined): string {
  const n = Number(val ?? 0);
  if (!Number.isFinite(n)) return "0";
  return Math.round(n).toLocaleString("en-US");
}

export interface CustomerCodBalanceBadgesProps {
  currentBalance?: string | number | null;
  realCreditBalance?: string | number | null;
  inTransitCodAmount?: string | number | null;
  overdueInTransitCod?: string | number | null;
  overdueInTransitCount?: number | null;
  compact?: boolean;
}

/**
 * E3 / R2-10: شارتان متمايزتان بلا التباس بين الذمّة الآجلة الفعلية على العميل
 * ومبالغ الدفع عند الاستلام (COD) التي ما زالت في طريق التوصيل لدى المندوب.
 */
export function CustomerCodBalanceBadges({
  currentBalance,
  realCreditBalance,
  inTransitCodAmount,
  overdueInTransitCod,
  overdueInTransitCount,
  compact = false,
}: CustomerCodBalanceBadgesProps) {
  const inTransit = Number(inTransitCodAmount ?? 0);
  const overdueCod = Number(overdueInTransitCod ?? 0);
  const overdueCnt = Number(overdueInTransitCount ?? 0);
  if (!Number.isFinite(inTransit) || inTransit <= 0) return null;

  const realCredit =
    realCreditBalance != null
      ? Number(realCreditBalance)
      : Math.max(0, Number(currentBalance ?? 0) - inTransit);

  const hasOverdueCod = overdueCod > 0 || overdueCnt > 0;

  return (
    <div
      className={`flex flex-wrap items-center gap-1.5 ${compact ? "mt-1" : "mt-1.5"}`}
      dir="rtl"
    >
      <Badge
        variant="outline"
        className="border-slate-300 bg-slate-50 text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 text-[11px] font-medium"
      >
        ذمة آجلة فعلية: {fmtIqd(realCredit)} د.ع
      </Badge>
      {hasOverdueCod ? (
        <Badge
          variant="outline"
          className="border-amber-400 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-200 text-[11px] font-medium gap-1"
          title="توصيل دفع عند الاستلام تجاوز مهلة ٧ أيام — يُتابع داخلياً مع المندوب دون إزعاج العميل"
        >
          <AlertTriangle className="h-3 w-3 shrink-0" />
          توصيل COD متأخر &gt; ٧ أيام ({fmtIqd(overdueCod)} د.ع) — راجع المندوب
        </Badge>
      ) : (
        <Badge
          variant="outline"
          className="border-sky-300 bg-sky-50 text-sky-900 dark:border-sky-700 dark:bg-sky-950/60 dark:text-sky-200 text-[11px] font-medium gap-1"
          title="مبلغ الفاتورة قيد التحصيل لدى جهة التوصيل ومستثنى من حد الائتمان ومطالبات الواتساب"
        >
          <Truck className="h-3 w-3 shrink-0" />
          في طريق التوصيل (COD): {fmtIqd(inTransit)} د.ع
        </Badge>
      )}
    </div>
  );
}
