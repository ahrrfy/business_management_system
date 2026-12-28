// بطاقة «أدائي» في صفحة حسابي — عرض ذاتي بحت لأداء الموظف الشهري (وحدة الأهداف والعمولات، S5).
// تختفي كلياً لمن لا موظف/خطة/هدف/استرداد له (myStatus يعيد null). لا تكشف أي زميل ولا تكلفة/ربحاً.
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { fmtDate } from "@/lib/date";
import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import {
  printCommissionStatementThermal,
  printCommissionStatementV2,
  type CommissionStatementV2Data,
} from "@/lib/printing/printCommissionV2";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { Printer, Receipt, TrendingUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { commissionStatusLabel } from "@shared/commissionTerms";

type MyStatusData = NonNullable<RouterOutputs["commissions"]["performance"]["myStatus"]>;
type MyHistoryItem = MyStatusData["history"][number];

/** شرح مختصر لكل رقم في البطاقة — الموظف لا يفتح شاشات العمولات فيحتاج المعنى هنا. */
const HINTS = {
  base: "مبيعاتي بعد خصم المرتجعات وما رُحِّل من الشهر السابق",
  projected: "تقديرية للمتابعة — لا تُصرَف إلا بعد اعتماد كشف عمولات الشهر",
} as const;

function payoutStateBadge(row: Pick<MyHistoryItem, "payoutState" | "standaloneVoucherNumber" | "payrollRunId" | "status">) {
  switch (row.payoutState) {
    case "standalone_paid":
      return (
        <span className="inline-block rounded-full px-2 py-0.5 text-2xs font-medium badge-status-active whitespace-nowrap">
          صُرفت مستقلة{row.standaloneVoucherNumber ? ` (${row.standaloneVoucherNumber})` : ""}
        </span>
      );
    case "payroll_paid":
      return (
        <span className="inline-block rounded-full px-2 py-0.5 text-2xs font-medium badge-status-active whitespace-nowrap">
          صُرفت بالرواتب
        </span>
      );
    case "payroll_captured":
      return (
        <span className="inline-block rounded-full bg-primary/10 text-primary px-2 py-0.5 text-2xs font-medium whitespace-nowrap">
          مُدرجة بالرواتب
        </span>
      );
    case "approved_pending":
      return (
        <span className="inline-block rounded-full px-2 py-0.5 text-2xs font-medium badge-stock-low whitespace-nowrap">
          معتمدة — بانتظار الصرف
        </span>
      );
    default:
      return (
        <span className="inline-block rounded-full bg-muted text-muted-foreground px-2 py-0.5 text-2xs font-medium whitespace-nowrap">
          {commissionStatusLabel(row.status)}
        </span>
      );
  }
}

function historyToStatement(d: MyStatusData, h: MyHistoryItem): CommissionStatementV2Data {
  return {
    runId: h.runId,
    period: h.period,
    statusLabel: h.status === "approved" ? "معتمدة" : "مسوّدة",
    employeeName: d.employeeName,
    position: d.position,
    branchName: d.branchName,
    planName: h.planName,
    planBasis: h.planBasis,
    tierMode: h.tierMode,
    baseSales: h.baseSales,
    baseReturns: h.baseReturns,
    consignDeduction: h.baseConsignDeduction,
    badDebtWriteOffs: h.badDebtWriteOffs,
    carryIn: h.carryIn,
    effectiveBase: h.effectiveBase,
    targetAmount: h.targetAmount,
    achievementPct: h.achievementPct,
    tierApplied: h.tierApplied,
    tierThreshold: h.tierThreshold,
    ratePct: h.ratePct,
    fixedBonus: h.fixedBonus,
    perInvoiceCommission: h.perInvoiceCommission,
    activityBounties: h.activityBounties,
    cashierBonus: h.cashierBonus,
    historicalClawback: h.historicalClawback,
    commissionAmount: h.commissionAmount,
    carryOut: h.carryOut,
    payoutStatus: h.payoutState,
    payrollRunId: h.payrollRunId,
    standaloneVoucherNumber: h.standaloneVoucherNumber,
    standalonePaidAt: h.standalonePaidAt ? fmtDate(h.standalonePaidAt) : null,
    computedAt: h.computedAt ? fmtDate(h.computedAt) : null,
  };
}

function currentToStatement(d: MyStatusData): CommissionStatementV2Data {
  if (d.settledDetail) {
    return historyToStatement(d, d.settledDetail);
  }
  return {
    runId: 0,
    period: d.period,
    statusLabel: "تقديري (حيّ)",
    employeeName: d.employeeName,
    position: d.position,
    branchName: d.branchName,
    planName: d.planName ?? "—",
    planBasis: d.planBasis ?? "NET_SALES",
    tierMode: d.tierMode ?? "TARGET_PCT",
    baseSales: d.sales,
    baseReturns: d.returns,
    consignDeduction: d.consignDeduction,
    badDebtWriteOffs: d.badDebtWriteOffs,
    carryIn: d.carryIn,
    effectiveBase: d.effectiveBase,
    targetAmount: d.target,
    achievementPct: d.achievementPct,
    tierApplied: d.tierApplied,
    tierThreshold: d.tierThreshold,
    ratePct: d.ratePct,
    fixedBonus: d.fixedBonus,
    perInvoiceCommission: d.perInvoiceCommission,
    activityBounties: d.activityBounties,
    cashierBonus: d.cashierBonus,
    historicalClawback: d.historicalClawback,
    commissionAmount: d.projectedCommission,
    carryOut: d.carryOut,
    payoutStatus: "draft",
  };
}

export function MyPerformanceCard() {
  const status = trpc.commissions.performance.myStatus.useQuery(undefined, {
    staleTime: 60_000,
  });
  const d = status.data;
  const feedback = status.isError ? (
    <div
      role="alert"
      className="space-y-2 rounded-md border border-destructive/30 p-3 text-sm"
    >
      <p>
        {d
          ? "تعذر تحديث أدائي. الأرقام المعروضة محفوظة من آخر تحميل ناجح."
          : "تعذر تحميل أدائي. أعد المحاولة."}
      </p>
      <Button variant="outline" size="sm" onClick={() => void status.refetch()}>
        إعادة المحاولة
      </Button>
    </div>
  ) : status.isLoading && !d ? (
    <p role="status" className="text-sm text-muted-foreground">
      جارٍ تحميل أدائي…
    </p>
  ) : null;
  if (!d)
    return feedback ? (
      <Card>
        <CardHeader>
          <CardTitle>أدائي</CardTitle>
        </CardHeader>
        <CardContent>{feedback}</CardContent>
      </Card>
    ) : null;

  const pct = d.achievementPct != null ? Number(d.achievementPct) : null;
  const reached = pct != null && pct >= 100;
  const trackPct = pct == null ? 0 : Math.max(0, Math.min(pct, 100));
  const currentAmount = d.settled ? d.settled.commissionAmount : d.projectedCommission;
  const currentIsNeg = D(currentAmount).lt(0);

  const perInvoice = d.perInvoiceCommission ?? "0";
  const bountiesTotal = d.activityBounties?.totalBounties ?? "0";
  const cashierBonusAmount = d.cashierBonus?.bonusAmount ?? "0";
  const historicalClawback = d.historicalClawback ?? "0";
  const badDebtWriteOffs = d.badDebtWriteOffs ?? "0";
  const hasBreakdown =
    D(perInvoice).gt(0) ||
    D(bountiesTotal).gt(0) ||
    D(cashierBonusAmount).gt(0) ||
    D(historicalClawback).gt(0) ||
    D(badDebtWriteOffs).gt(0);

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base flex items-center gap-2">
            <TrendingUp className="size-4" aria-hidden /> أدائي —{" "}
            <bdi dir="ltr">{d.period}</bdi>
          </CardTitle>
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => void printCommissionStatementThermal(currentToStatement(d))}
              title="طباعة كشف أدائي حراري 80مم"
            >
              <Receipt className="size-3.5 me-1" aria-hidden />
              حراري 80مم
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => printCommissionStatementV2(currentToStatement(d))}
              title="طباعة كشف أدائي A4"
            >
              <Printer className="size-3.5 me-1" aria-hidden />
              A4
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {feedback}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <div className="text-xs text-muted-foreground">
              المبلغ المحتسَب لي هذا الشهر
            </div>
            <div className="text-2xl font-bold tabular-nums" dir="ltr">
              {iqd(d.effectiveBase)}{" "}
              <span className="text-xs font-normal">د.ع</span>
            </div>
            <div className="text-xs text-muted-foreground">
              {HINTS.base}
            </div>
            {Number(d.carryIn) !== 0 && (
              <div
                className="text-xs text-money-negative tabular-nums"
                dir="ltr"
              >
                مرحَّل من الشهر السابق: {iqd(d.carryIn)}
              </div>
            )}
            {Number(d.consignDeduction) > 0 && (
              <div
                className="text-xs text-[var(--sem-warn)] tabular-nums"
                dir="ltr"
              >
                يُستثنى: حصص بضاعة الأمانة −{iqd(d.consignDeduction)}
              </div>
            )}
          </div>
          <div className="text-start">
            <div className="text-xs text-muted-foreground">
              {d.target != null ? "الهدف الشهري" : "لا هدف محدَّداً لهذا الشهر"}
            </div>
            {d.target != null && (
              <div className="text-lg font-bold tabular-nums" dir="ltr">
                {iqd(d.target)}
              </div>
            )}
          </div>
        </div>

        {pct != null && (
          <div>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="text-muted-foreground">نسبة تحقيق الهدف</span>
              <span
                className={`font-bold tabular-nums ${reached ? "text-money-positive" : ""}`}
                dir="ltr"
              >
                {pct.toFixed(1)}%
              </span>
            </div>
            <div
              className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-label="نسبة تحقيق الهدف"
              aria-valuenow={Math.round(trackPct)}
              aria-valuetext={`${pct.toFixed(1)}%`}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={`h-full rounded-full ${reached ? "bg-[var(--money-positive,#059669)]" : "bg-primary"}`}
                style={{ width: `${trackPct}%` }}
              />
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-accent/50 px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">
              {d.settled
                ? `عمولة الشهر (${commissionStatusLabel(d.settled.status)})`
                : `عمولتي المتوقّعة — ${HINTS.projected}`}
            </span>
            {d.settledDetail && payoutStateBadge(d.settledDetail)}
          </div>
          <span
            className={`font-bold tabular-nums ${currentIsNeg ? "text-money-negative" : "text-money-positive"}`}
            dir="ltr"
          >
            {iqd(currentAmount)} د.ع
          </span>
        </div>

        {hasBreakdown && (
          <div className="flex flex-wrap gap-1.5 text-2xs">
            {D(perInvoice).gt(0) && (
              <span className="rounded bg-primary/10 text-primary px-2 py-0.5 tabular-nums">
                عمولة الفواتير: +{iqd(perInvoice)} د.ع
              </span>
            )}
            {D(bountiesTotal).gt(0) && (
              <span className="rounded bg-primary/10 text-primary px-2 py-0.5 tabular-nums">
                حوافز الأنشطة: +{iqd(bountiesTotal)} د.ع
              </span>
            )}
            {D(cashierBonusAmount).gt(0) && (
              <span className="rounded bg-primary/10 text-primary px-2 py-0.5 tabular-nums">
                حافز مطابقة الدرج: +{iqd(cashierBonusAmount)} د.ع
              </span>
            )}
            {D(badDebtWriteOffs).gt(0) && (
              <span className="rounded badge-stock-low px-2 py-0.5 tabular-nums">
                ديون معدومة: −{iqd(badDebtWriteOffs)} د.ع
              </span>
            )}
            {D(historicalClawback).gt(0) && (
              <span className="rounded badge-stock-out px-2 py-0.5 tabular-nums">
                استرداد عكسي (أشهر سابقة): −{iqd(historicalClawback)} د.ع
              </span>
            )}
          </div>
        )}

        {d.planName && (
          <div className="text-xs text-muted-foreground">
            الخطة: {d.planName}
          </div>
        )}

        {d.history.length > 0 && (
          <div>
            <div className="mb-1 text-xs font-medium text-muted-foreground">
              الأشهر السابقة
            </div>
            <div
              role="region"
              aria-label="عمولات الأشهر السابقة"
              tabIndex={0}
              className="max-w-full overflow-x-auto"
            >
              <table className="w-full min-w-[30rem] text-xs [&_th]:px-2 [&_th]:whitespace-nowrap [&_td]:px-2 [&_td]:whitespace-nowrap">
                <thead>
                  <tr className="text-muted-foreground">
                    <th className="py-1 text-start font-normal">الشهر</th>
                    <th className="py-1 text-end font-normal">صافي المبيعات</th>
                    <th className="py-1 text-end font-normal">العمولة</th>
                    <th className="py-1 text-center font-normal">حالة الصرف</th>
                    <th className="py-1 text-center font-normal">طباعة</th>
                  </tr>
                </thead>
                <tbody>
                  {d.history.map((h) => (
                    <tr key={h.period} className="border-t">
                      <td className="py-1 tabular-nums" dir="ltr">
                        {h.period}
                      </td>
                      <td className="py-1 text-end tabular-nums" dir="ltr">
                        {iqd(h.effectiveBase)}
                      </td>
                      <td
                        className={`py-1 text-end tabular-nums font-medium ${D(h.commissionAmount).lt(0) ? "text-money-negative" : ""}`}
                        dir="ltr"
                      >
                        {iqd(h.commissionAmount)}
                      </td>
                      <td className="py-1 text-center">
                        {payoutStateBadge(h)}
                      </td>
                      <td className="py-1 text-center">
                        <span className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              void printCommissionStatementThermal(historyToStatement(d, h))
                            }
                            className="text-2xs text-primary hover:underline inline-flex items-center gap-0.5 cursor-pointer"
                            title="طباعة حراري 80مم"
                          >
                            <Receipt className="size-3" aria-hidden /> 80مم
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              printCommissionStatementV2(historyToStatement(d, h))
                            }
                            className="text-2xs text-muted-foreground hover:underline inline-flex items-center gap-0.5 ms-1.5 cursor-pointer"
                            title="طباعة A4"
                          >
                            <Printer className="size-3" aria-hidden /> A4
                          </button>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
