import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CashCounter } from "@/components/CashCounter";
import { fmt } from "@/lib/money";
import { cn } from "@/lib/utils";
import { DELIVERY_TERMS as DT } from "@shared/deliveryTerminology";

export function DeliverySettleSummaryCard({
  totals,
  countedCash,
  countedBreakdown,
  onCountedChange,
  cashLegTarget,
  allowCashRounding = false,
  onMatchExactNet,
  canRemit,
  submitBlockedReason,
  isPending,
  listStillLoading,
  statementMode,
  statementNumber,
  onSubmit,
}: {
  totals: {
    collected: number;
    fees: number;
    payoutFees?: number;
    net: number;
    deductions: number;
    shortfall: number;
    expected: number;
    leftInTransit: number;
    selectedCount: number;
  };
  countedCash: number;
  countedBreakdown: Record<number, number>;
  onCountedChange: (breakdown: Record<number, number>, total: string) => void;
  cashLegTarget?: number;
  allowCashRounding?: boolean;
  onMatchExactNet?: () => void;
  canRemit: boolean;
  submitBlockedReason?: string | null;
  isPending: boolean;
  listStillLoading: boolean;
  statementMode: boolean;
  statementNumber: string;
  onSubmit: () => void;
}) {
  const isFeePayoutOnly = !statementMode && totals.collected === 0 && (totals.payoutFees ?? 0) > 0;
  const isStatementNetPayableToCompany = statementMode && (totals.payoutFees ?? 0) > 0;
  const targetCash = cashLegTarget ?? totals.net;
  const showCashCounter = targetCash > 0;
  const cashDiff = countedCash - targetCash;
  const needsInput = targetCash > 0.01 && countedCash === 0;
  const isExactMatch = Math.abs(cashDiff) < 0.01;
  const isRoundedMatch =
    allowCashRounding && targetCash > 0 && !needsInput && Math.abs(cashDiff) <= 250.001;
  const isMatch = !needsInput && (isExactMatch || isRoundedMatch);
  const tone = !showCashCounter
    ? "text-money-positive"
    : needsInput
      ? "text-muted-foreground"
      : isMatch
        ? "text-money-positive"
        : "text-money-negative";
  const label = !showCashCounter
    ? "لا نقد مطلوب للدرج"
    : needsInput
      ? "أدخل النقد المعدود لبدء التسوية"
      : isExactMatch
        ? "النقد المعدود مطابق للصافي"
        : isRoundedMatch
          ? "النقد ضمن تقريب الفكة المسموح (≤ 250 د.ع)"
          : "فرق العد — سو المعدود قبل التسوية";

  const isBlocked = isPending || listStillLoading || !isMatch || Boolean(submitBlockedReason);

  return (
    <div className={cn("grid gap-3", showCashCounter && "md:grid-cols-2 xl:grid-cols-1")}>
      <div className="rounded-xl border bg-card p-4 text-sm">
        <div className="flex justify-between border-b py-1.5">
          <span className="text-muted-foreground">إجمالي التحصيل (COD)</span>
          <span dir="ltr" className="font-bold tabular-nums">{fmt(String(totals.collected))} د.ع</span>
        </div>
        {totals.fees > 0 && (
          <div className="flex justify-between border-b py-1.5">
            <span>أجور الجهة المحسومة من التوريد</span>
            <span dir="ltr" className="tabular-nums">{fmt(String(totals.fees))} د.ع</span>
          </div>
        )}
        {totals.deductions > 0 && (
          <div className="flex justify-between border-b py-1.5">
            <span>استقطاع إضافي في الكشف</span>
            <span dir="ltr" className="tabular-nums">{fmt(String(totals.deductions))} د.ع</span>
          </div>
        )}
        {(totals.payoutFees ?? 0) > 0 && (
          <div className="flex justify-between border-b py-1.5 font-bold text-[var(--sem-warn)]">
            <span>{statementMode ? "صافي مستحق لجهة التوصيل" : "أجور مستحقة للمندوب (تُصرف من الدرج)"}</span>
            <span dir="ltr" className="tabular-nums">{fmt(String(totals.payoutFees))} د.ع</span>
          </div>
        )}
        {isStatementNetPayableToCompany && (
          <p className="border-b py-1.5 text-xs font-medium text-[var(--sem-warn)]">
            أجور الشحنات تتجاوز تحصيل هذه الدفعة؛ بتسجيل الكشف تُثبت التسليمات ويبقى الصافي مستحقاً لجهة التوصيل ليُصرف بسند صرف أجور أو يُحسم من كشف لاحق.
          </p>
        )}
        <div className="flex justify-between border-b py-1.5">
          <span className="font-bold">صافي التوريد المستحق</span>
          <span dir="ltr" className="font-extrabold tabular-nums text-primary">{fmt(String(totals.net))} د.ع</span>
        </div>
        {targetCash !== totals.net && totals.net > 0 && (
          <div className="flex justify-between border-b py-1.5">
            <span className="font-bold">النقد المطلوب للدرج</span>
            <span dir="ltr" className="font-extrabold tabular-nums">{fmt(String(targetCash))} د.ع</span>
          </div>
        )}
        {totals.shortfall > 0.01 && (
          <div className="flex items-center justify-between border-b py-1.5 font-bold text-[var(--sem-warn)]">
            <span className="inline-flex items-center gap-1" title={DT.requestedFromCustomer.tooltip}>
              <AlertTriangle aria-hidden className="size-3.5" />
              متبقٍّ على العميل (لم يُقبَض من المندوب بعد)
            </span>
            <span dir="ltr" className="tabular-nums">{fmt(String(totals.shortfall))} د.ع</span>
          </div>
        )}
        <div className={cn("flex items-center justify-between border-t py-1.5 font-bold", tone)}>
          <span>{label}</span>
          <span dir="ltr" className="tabular-nums">{!showCashCounter ? "0 د.ع" : needsInput ? "—" : `${fmt(String(cashDiff))} د.ع`}</span>
        </div>
        {showCashCounter && !isMatch && onMatchExactNet && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-2 w-full font-bold"
            disabled={isPending || listStillLoading}
            onClick={onMatchExactNet}
          >
            النقد مطابق للصافي ({fmt(String(targetCash))} د.ع)
          </Button>
        )}
        {canRemit && (
          <Button
            className="mt-3 w-full"
            variant={isBlocked ? "secondary" : "default"}
            onClick={onSubmit}
            disabled={isBlocked}
            title={
              listStillLoading
                ? "جارٍ تحميل باقي الإرساليات — التوريد بعد اكتمال العدّ"
                : submitBlockedReason
                  ? submitBlockedReason
                  : needsInput
                    ? "أدخل النقد المعدود المطابق للصافي المتوقَّع قبل التوريد"
                    : !isMatch
                      ? "النقد المعدود لا يطابق الصافي — سو الفرق قبل التوريد"
                      : undefined
            }
          >
            {isPending
              ? "جار…"
              : listStillLoading
                ? "جار تحميل باقي الإرساليات…"
                : statementMode
                  ? isStatementNetPayableToCompany
                    ? `تسجيل كشف الشركة ${statementNumber.trim()} (صافي مستحق للجهة ${fmt(String(totals.payoutFees))} د.ع)`
                    : `تسجيل كشف الشركة ${statementNumber.trim()} وتوريد الصافي`
                  : isFeePayoutOnly
                    ? `صرف أجور الشحنات المحددة (${fmt(String(totals.payoutFees))} د.ع)`
                    : (totals.payoutFees ?? 0) > 0
                      ? `تأكيد التسوية وصرف فرق الأجور (${fmt(String(totals.payoutFees))} د.ع)`
                      : "تأكيد التسوية وتوريد الصافي"}
          </Button>
        )}
      </div>
      {showCashCounter && <CashCounter value={countedBreakdown} onChange={onCountedChange} />}
    </div>
  );
}
