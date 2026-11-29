import { ArrowUpRight, Coins, HeartHandshake, Scale, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { D, fmtAr } from "@/lib/money";
import type { RouterOutputs } from "@/lib/trpc";
import {
  formatSadaqahMonthAr,
  sadaqahModeCompact,
  sadaqahRunStatusCompact,
  zakatAssessmentStatusCompact,
  zakatCycleStateCompact,
  ZAKAT_CYCLE_STATE_TERMS,
  ZAKAT_SADAQAH_UI_TERMS,
  type ZakatCycleState,
} from "@shared/zakatSadaqahTerms";

function zakatCycleBadgeVariant(
  state: ZakatCycleState,
): "success" | "warning" | "danger" | "info" | "secondary" {
  switch (state) {
    case "SETTLED_FOR_YEAR":
      return "success";
    case "DUE_NOW":
      return "warning";
    case "OVERDUE":
      return "danger";
    case "REMINDER_SOON":
      return "info";
    default:
      return "secondary";
  }
}

type OverviewData = RouterOutputs["zakatSadaqah"]["overview"];

interface ExecutiveCharityCockpitProps {
  data: OverviewData;
  canEditRule: boolean;
  canDisburseSadaqah: boolean;
  showZakatCard?: boolean;
  onOpenRuleSheet: () => void;
  onDisburseSadaqah: () => void;
  onSwitchTab: (tab: "sadaqah" | "zakat" | "ledger") => void;
}

export function ExecutiveCharityCockpit({
  data,
  canEditRule,
  canDisburseSadaqah,
  showZakatCard = true,
  onOpenRuleSheet,
  onDisburseSadaqah,
  onSwitchTab,
}: ExecutiveCharityCockpitProps) {
  const netPayableD = D(data.sadaqahKpi.monthNetPayable);
  const openCarryD = D(data.sadaqahKpi.openCarryover);
  const zakatRemainingD = D(data.zakatKpi.remainingZakatUnpaid);

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
      <Card>
        <CardContent className="p-4 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-muted-foreground">
              صندوق صدقة {formatSadaqahMonthAr(data.month)}
            </span>
            <HeartHandshake className="size-4 text-primary shrink-0" />
          </div>
          <div className="text-xl font-extrabold tabular-nums">
            {fmtAr(data.sadaqahKpi.monthNetPayable)}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span>{data.sadaqahKpi.qualifiedInvoicesCount} فاتورة مؤهلة</span>
            {data.sadaqahKpi.currentRunStatus && (
              <Badge variant="secondary">
                {sadaqahRunStatusCompact(data.sadaqahKpi.currentRunStatus)}
              </Badge>
            )}
          </div>
          <div className="text-xs text-muted-foreground space-y-1">
            <div>
              {netPayableD.gt(0)
                ? `واجب الصرف نهاية الشهر: ${data.disbursementDueDate}`
                : data.sadaqahKpi.currentRunStatus === "DISBURSED"
                  ? "تم صرف مستحق الشهر بالكامل"
                  : `فواتير ${data.effectiveStartDate} فصاعدا`}
            </div>
            {data.sadaqahKpi.inFlightDeliveriesCount > 0 && (
              <div>
                قيد التحصيل بالتوصيل: {data.sadaqahKpi.inFlightDeliveriesCount}{" "}
                فاتورة (تحتسب عند التوريد)
              </div>
            )}
          </div>
          {canDisburseSadaqah && netPayableD.gt(0) && (
            <Button
              size="sm"
              className="w-full mt-1"
              onClick={onDisburseSadaqah}
            >
              صرف صدقة الشهر الآن
            </Button>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span
              className="text-xs font-semibold text-muted-foreground"
              title={ZAKAT_SADAQAH_UI_TERMS.PROFIT_GUARD_BADGE.tooltip}
            >
              قاعدة الاستقطاع وحماية الربح
            </span>
            <ShieldCheck className="size-4 text-primary shrink-0" />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={data.rule.isActive ? "default" : "outline"}>
              {data.rule.isActive ? "مفعلة تلقائيا" : "متوقفة حاليا"}
            </Badge>
            <Badge variant="secondary">
              {sadaqahModeCompact(data.rule.mode)}
            </Badge>
          </div>
          <div className="text-xs text-muted-foreground space-y-1">
            <div>
              فوق {fmtAr(data.rule.minInvoiceAmount)} · محمي:{" "}
              {data.sadaqahKpi.protectedInvoicesCount} فاتورة
            </div>
            {openCarryD.gt(0) && (
              <div
                className="font-medium text-foreground"
                title={ZAKAT_SADAQAH_UI_TERMS.CARRYOVER_BALANCE.tooltip}
              >
                مرتجع مرحل للمقاصة: {fmtAr(data.sadaqahKpi.openCarryover)}
              </div>
            )}
          </div>
          {canEditRule && (
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              onClick={onOpenRuleSheet}
            >
              ضبط القاعدة والنسبة
            </Button>
          )}
        </CardContent>
      </Card>

      {showZakatCard && (
        <Card>
          <CardContent className="p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-muted-foreground">
                فريضة الزكاة السنوية (حقوق الملكية)
              </span>
              <Scale className="size-4 text-primary shrink-0" />
            </div>
            <div className="text-xl font-extrabold tabular-nums">
              {data.zakatKpi.latestAssessmentId
                ? fmtAr(
                    zakatRemainingD.gt(0)
                      ? data.zakatKpi.remainingZakatUnpaid
                      : data.zakatKpi.zakatDueAmount,
                  )
                : "لم تحتسب بعد"}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              {data.zakatKpi.annualSchedule && (
                <Badge
                  variant={zakatCycleBadgeVariant(
                    data.zakatKpi.annualSchedule.cycleState,
                  )}
                  title={
                    ZAKAT_CYCLE_STATE_TERMS[
                      data.zakatKpi.annualSchedule.cycleState
                    ].tooltip
                  }
                >
                  {zakatCycleStateCompact(
                    data.zakatKpi.annualSchedule.cycleState,
                  )}
                </Badge>
              )}
              {data.zakatKpi.latestAssessmentNumber ? (
                <>
                  <span>{data.zakatKpi.latestAssessmentNumber}</span>
                  <Badge variant="secondary">
                    {zakatAssessmentStatusCompact(data.zakatKpi.latestStatus)}
                  </Badge>
                </>
              ) : (
                <span>احتساب سنوي معتمد (2.5775%)</span>
              )}
            </div>
            {data.zakatKpi.annualSchedule && (
              <div className="text-xs text-muted-foreground">
                موعد الصرف السنوي:{" "}
                {formatSadaqahMonthAr(
                  data.zakatKpi.annualSchedule.nextDueMonth,
                )}
              </div>
            )}
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              onClick={() => onSwitchTab("zakat")}
            >
              فتح ورقة عمل الزكاة
              <ArrowUpRight className="size-3.5 ms-1" />
            </Button>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-muted-foreground">
              إجمالي المنصرف الموثق خلال العام
            </span>
            <Coins className="size-4 text-primary shrink-0" />
          </div>
          <div className="text-xl font-extrabold tabular-nums text-money-positive">
            {fmtAr(data.ytdDisbursed.totalCharityPaidYtd)}
          </div>
          <div className="text-xs text-muted-foreground space-y-0.5">
            <div>صدقات جارية: {fmtAr(data.ytdDisbursed.sadaqahPaidYtd)}</div>
            <div>زكاة رأس المال: {fmtAr(data.ytdDisbursed.zakatPaidYtd)}</div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="w-full"
            onClick={() => onSwitchTab("ledger")}
          >
            سجل الإيصالات والمصارف
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
