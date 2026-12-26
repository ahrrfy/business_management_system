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
  activeTab?: "sadaqah" | "zakat" | "ledger";
  canEditRule: boolean;
  canDisburseSadaqah: boolean;
  canDisburseZakat?: boolean;
  showZakatCard?: boolean;
  onOpenRuleSheet: () => void;
  onDisburseSadaqah: () => void;
  onDisburseZakat?: () => void;
  onSwitchTab: (tab: "sadaqah" | "zakat" | "ledger") => void;
}

export function ExecutiveCharityCockpit({
  data,
  activeTab,
  canEditRule,
  canDisburseSadaqah,
  canDisburseZakat = false,
  showZakatCard = true,
  onOpenRuleSheet,
  onDisburseSadaqah,
  onDisburseZakat,
  onSwitchTab,
}: ExecutiveCharityCockpitProps) {
  const netPayableD = D(data.sadaqahKpi.monthNetPayable);
  const openCarryD = D(data.sadaqahKpi.openCarryover);
  const zakatRemainingD = D(data.zakatKpi.remainingZakatUnpaid);
  const canQuickDisburseZakat =
    canDisburseZakat &&
    Boolean(onDisburseZakat) &&
    Boolean(data.zakatKpi.latestAssessmentId) &&
    (data.zakatKpi.latestStatus === "APPROVED" ||
      data.zakatKpi.latestStatus === "PARTIALLY_DISBURSED") &&
    zakatRemainingD.gt(0);

  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
      <Card className="py-2 gap-0 border-border/75 shadow-2xs">
        <CardContent className="px-3 py-0 flex flex-col justify-between gap-1 h-full">
          <div className="flex items-center justify-between gap-1.5">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground truncate">
              <HeartHandshake className="size-3.5 text-primary shrink-0" aria-hidden />
              <span className="truncate">صندوق صدقة {formatSadaqahMonthAr(data.month)}</span>
            </span>
            {canDisburseSadaqah && netPayableD.gt(0) && (
              <Button
                size="sm"
                className="h-6 px-2 text-[11px] shrink-0"
                onClick={onDisburseSadaqah}
              >
                تسجيل صدقة
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-base font-extrabold tabular-nums leading-tight">
              {fmtAr(data.sadaqahKpi.monthNetPayable)}
            </span>
            {data.sadaqahKpi.currentRunStatus && (
              <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
                {sadaqahRunStatusCompact(data.sadaqahKpi.currentRunStatus)}
              </Badge>
            )}
          </div>
          <div className="text-[11px] text-muted-foreground leading-tight truncate">
            <span>{data.sadaqahKpi.qualifiedInvoicesCount} فاتورة مؤهلة</span>
            <span>
              {" · "}
              {netPayableD.gt(0)
                ? `استحقاق ${data.disbursementDueDate}`
                : data.sadaqahKpi.currentRunStatus === "DISBURSED"
                  ? "مصروف بالكامل"
                  : `من ${data.effectiveStartDate}`}
            </span>
            {data.sadaqahKpi.inFlightDeliveriesCount > 0 && (
              <span> · بالتوصيل: {data.sadaqahKpi.inFlightDeliveriesCount}</span>
            )}
          </div>
        </CardContent>
      </Card>

      <Card className="py-2 gap-0 border-border/75 shadow-2xs">
        <CardContent className="px-3 py-0 flex flex-col justify-between gap-1 h-full">
          <div className="flex items-center justify-between gap-1.5">
            <span
              className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground truncate"
              title={ZAKAT_SADAQAH_UI_TERMS.PROFIT_GUARD_BADGE.tooltip}
            >
              <ShieldCheck className="size-3.5 text-primary shrink-0" aria-hidden />
              <span className="truncate">قاعدة الاستقطاع وحماية الربح</span>
            </span>
            {canEditRule && (
              <Button
                variant="outline"
                size="sm"
                className="h-6 px-2 text-[11px] shrink-0"
                onClick={onOpenRuleSheet}
              >
                ضبط القاعدة
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge
              variant={data.rule.isActive ? "default" : "outline"}
              className="text-[10px] px-1.5 py-0"
            >
              {data.rule.isActive ? "مفعلة تلقائيا" : "متوقفة حاليا"}
            </Badge>
            <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
              {sadaqahModeCompact(data.rule.mode)}
            </Badge>
          </div>
          <div className="text-[11px] text-muted-foreground leading-tight truncate">
            <span>
              فوق {fmtAr(data.rule.minInvoiceAmount)} · محمي:{" "}
              {data.sadaqahKpi.protectedInvoicesCount}
            </span>
            {openCarryD.gt(0) && (
              <span
                className="font-medium text-foreground"
                title={ZAKAT_SADAQAH_UI_TERMS.CARRYOVER_BALANCE.tooltip}
              >
                {" "}· مقاصة: {fmtAr(data.sadaqahKpi.openCarryover)}
              </span>
            )}
          </div>
        </CardContent>
      </Card>

      {showZakatCard && (
        <Card className="py-2 gap-0 border-border/75 shadow-2xs">
          <CardContent className="px-3 py-0 flex flex-col justify-between gap-1 h-full">
            <div className="flex items-center justify-between gap-1.5">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground truncate">
                <Scale className="size-3.5 text-primary shrink-0" aria-hidden />
                <span className="truncate">فريضة الزكاة السنوية</span>
              </span>
              {canQuickDisburseZakat ? (
                <Button
                  size="sm"
                  className="h-6 px-2 text-[11px] shrink-0"
                  onClick={onDisburseZakat}
                >
                  تسجيل زكاة
                </Button>
              ) : activeTab !== "zakat" ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-6 px-2 text-[11px] shrink-0"
                  onClick={() => onSwitchTab("zakat")}
                >
                  ورقة الزكاة
                  <ArrowUpRight className="size-3 ms-0.5" aria-hidden />
                </Button>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-base font-extrabold tabular-nums leading-tight">
                {data.zakatKpi.latestAssessmentId
                  ? fmtAr(
                      zakatRemainingD.gt(0)
                        ? data.zakatKpi.remainingZakatUnpaid
                        : data.zakatKpi.zakatDueAmount,
                    )
                  : "لم تحتسب بعد"}
              </span>
              {data.zakatKpi.annualSchedule && (
                <Badge
                  variant={zakatCycleBadgeVariant(
                    data.zakatKpi.annualSchedule.cycleState,
                  )}
                  className="text-[10px] px-1.5 py-0"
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
            </div>
            <div className="text-[11px] text-muted-foreground leading-tight truncate">
              {data.zakatKpi.latestAssessmentNumber ? (
                <span>
                  {data.zakatKpi.latestAssessmentNumber} (
                  {zakatAssessmentStatusCompact(data.zakatKpi.latestStatus)})
                </span>
              ) : (
                <span>نسبة الحول 2.5775%</span>
              )}
              {data.zakatKpi.annualSchedule && (
                <span>
                  {" "}· موعد:{" "}
                  {formatSadaqahMonthAr(
                    data.zakatKpi.annualSchedule.nextDueMonth,
                  )}
                </span>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      <Card className="py-2 gap-0 border-border/75 shadow-2xs">
        <CardContent className="px-3 py-0 flex flex-col justify-between gap-1 h-full">
          <div className="flex items-center justify-between gap-1.5">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground truncate">
              <Coins className="size-3.5 text-primary shrink-0" aria-hidden />
              <span className="truncate">إجمالي المنصرف الموثق للعام</span>
            </span>
            {activeTab !== "ledger" && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px] shrink-0"
                onClick={() => onSwitchTab("ledger")}
              >
                سندات الصرف
              </Button>
            )}
          </div>
          <div className="text-base font-extrabold tabular-nums text-money-positive leading-tight">
            {fmtAr(data.ytdDisbursed.totalCharityPaidYtd)}
          </div>
          <div className="text-[11px] text-muted-foreground leading-tight truncate">
            صدقات: {fmtAr(data.ytdDisbursed.sadaqahPaidYtd)} · زكاة:{" "}
            {fmtAr(data.ytdDisbursed.zakatPaidYtd)}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
