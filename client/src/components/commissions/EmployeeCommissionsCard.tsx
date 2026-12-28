import { Award, Printer, Receipt, Target, TrendingUp } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fmtDate } from "@/lib/date";
import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import {
  printCommissionStatementThermal,
  printCommissionStatementV2,
  type CommissionStatementV2Data,
} from "@/lib/printing/printCommissionV2";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useDigitalGiftOperationAccess as useCommissionOperationAccess } from "@/lib/digitalGiftOperationAccess";

export interface EmployeeCommissionsCardProps {
  employeeId: number;
}

type EmployeeSummaryData = RouterOutputs["commissions"]["employeeSummary"];
type SummaryHistoryRow = EmployeeSummaryData["history"][number];

const BASIS_LABEL: Record<string, string> = {
  NET_SALES: "صافي المبيعات",
  COLLECTED: "المحصّل فعلياً",
  PROFIT: "صافي الربح",
};

const MODE_LABEL: Record<string, string> = {
  TARGET_PCT: "حسب نسبة تحقيق الهدف",
  AMOUNT_SLAB: "حسب مبلغ المبيعات",
};

function payoutBadge(row: SummaryHistoryRow) {
  switch (row.payoutState) {
    case "standalone_paid":
      return (
        <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium badge-status-active whitespace-nowrap">
          صُرفت مستقلة{row.standaloneVoucherNumber ? ` (${row.standaloneVoucherNumber})` : ""}
        </span>
      );
    case "payroll_paid":
      return (
        <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium badge-status-active whitespace-nowrap">
          صُرفت بالرواتب{row.payrollRunId ? ` #${row.payrollRunId}` : ""}
        </span>
      );
    case "payroll_captured":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 text-primary px-2 py-0.5 text-2xs font-medium whitespace-nowrap">
          مُدرجة بالرواتب{row.payrollRunId ? ` #${row.payrollRunId}` : ""}
        </span>
      );
    case "approved_pending":
      return (
        <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium badge-stock-low whitespace-nowrap">
          معتمدة — بانتظار الصرف
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-muted text-muted-foreground px-2 py-0.5 text-2xs font-medium whitespace-nowrap">
          مسوّدة قيد المراجعة
        </span>
      );
  }
}

function toStatementData(
  summary: EmployeeSummaryData,
  row: SummaryHistoryRow,
): CommissionStatementV2Data {
  return {
    runId: row.runId,
    period: row.period,
    statusLabel: row.status === "approved" ? "معتمدة" : "مسوّدة",
    employeeName: summary.employeeName,
    position: summary.position,
    branchName: row.branchName ?? summary.branchName,
    planName: row.planName,
    planBasis: row.planBasis,
    tierMode: row.tierMode,
    baseSales: row.baseSales,
    baseReturns: row.baseReturns,
    consignDeduction: row.baseConsignDeduction,
    badDebtWriteOffs: row.badDebtWriteOffs,
    carryIn: row.carryIn,
    effectiveBase: row.effectiveBase,
    targetAmount: row.targetAmount,
    achievementPct: row.achievementPct,
    tierApplied: row.tierApplied,
    tierThreshold: row.tierThreshold,
    ratePct: row.ratePct,
    fixedBonus: row.fixedBonus,
    perInvoiceCommission: row.perInvoiceCommission,
    activityBounties: row.activityBounties,
    cashierBonus: row.cashierBonus,
    historicalClawback: row.historicalClawback,
    commissionAmount: row.commissionAmount,
    carryOut: row.carryOut,
    payoutStatus: row.payoutState,
    payrollRunId: row.payrollRunId,
    standaloneVoucherNumber: row.standaloneVoucherNumber,
    standalonePaidAt: row.standalonePaidAt ? fmtDate(row.standalonePaidAt) : null,
    computedAt: row.computedAt ? fmtDate(row.computedAt) : null,
  };
}

export function EmployeeCommissionsCard({
  employeeId,
}: EmployeeCommissionsCardProps) {
  const { can } = useCommissionOperationAccess();
  const canView = can("commissions.employeeSummary");
  const summaryQ = trpc.commissions.employeeSummary.useQuery(
    { employeeId },
    { enabled: canView && Number.isFinite(employeeId) && employeeId > 0 },
  );

  if (!canView) return null;

  if (summaryQ.isLoading) {
    return (
      <Card>
        <CardHeader className="py-3">
          <CardTitle className="text-sm font-bold flex items-center gap-1.5">
            <TrendingUp className="size-4 text-primary" aria-hidden />
            العمولات والأهداف الشهرية
          </CardTitle>
        </CardHeader>
        <CardContent className="text-xs text-muted-foreground">
          جارٍ تحميل ملخص العمولات…
        </CardContent>
      </Card>
    );
  }

  if (summaryQ.isError) {
    return (
      <Card>
        <CardHeader className="py-3">
          <CardTitle className="text-sm font-bold flex items-center gap-1.5">
            <TrendingUp className="size-4 text-primary" aria-hidden />
            العمولات والأهداف الشهرية
          </CardTitle>
        </CardHeader>
        <CardContent className="text-xs text-muted-foreground flex items-center justify-between gap-2">
          <span>تعذّر تحميل بيانات العمولات للموظف.</span>
          <Button size="sm" variant="outline" onClick={() => void summaryQ.refetch()}>
            إعادة المحاولة
          </Button>
        </CardContent>
      </Card>
    );
  }

  const data = summaryQ.data;
  if (!data) return null;

  const pct =
    data.activePeriod.achievementPct != null
      ? Number(data.activePeriod.achievementPct)
      : null;
  const reached = pct != null && pct >= 100;
  const trackPct = pct == null ? 0 : Math.max(0, Math.min(pct, 100));

  return (
    <Card>
      <CardHeader className="py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-bold flex items-center gap-1.5">
            <TrendingUp className="size-4 text-primary" aria-hidden />
            العمولات والأهداف الشهرية
          </CardTitle>
          <span className="text-2xs text-muted-foreground">
            الشهر الجاري:{" "}
            <bdi dir="ltr" className="font-semibold tabular-nums">
              {data.activePeriod.period}
            </bdi>
          </span>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        {!data.hasUserAccount && (
          <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-[var(--sem-warn)]">
            الموظف غير مرتبط بحساب مستخدم — نسبة المبيعات والعمولات تتبع حساب المستخدم الذي يُصدر الفواتير.
          </div>
        )}

        {/* الخطة الحالية + تقدّم الهدف الجاري */}
        <div className="grid gap-3 md:grid-cols-2">
          <div className="rounded-lg border bg-muted/20 p-3 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-foreground flex items-center gap-1.5">
                <Award className="size-3.5 text-primary" aria-hidden />
                خطة العمولة الحالية
              </span>
              {data.currentAssignment && !data.currentAssignment.planIsActive && (
                <Badge variant="outline" className="badge-stock-out text-2xs">
                  معطّلة
                </Badge>
              )}
            </div>
            {data.currentAssignment ? (
              <div className="space-y-1">
                <div className="font-bold text-sm text-foreground">
                  {data.currentAssignment.planName}
                </div>
                <div className="text-2xs text-muted-foreground">
                  {BASIS_LABEL[data.currentAssignment.planBasis] ?? data.currentAssignment.planBasis} ·{" "}
                  {MODE_LABEL[data.currentAssignment.tierMode] ?? data.currentAssignment.tierMode} · منذ{" "}
                  <bdi dir="ltr" className="tabular-nums">
                    {data.currentAssignment.effectiveFrom}
                  </bdi>
                </div>
                {D(data.currentAssignment.perInvoiceFixedAmount).gt(0) && (
                  <div className="text-2xs text-muted-foreground">
                    عمولة فاتورة مقطوعة:{" "}
                    <span dir="ltr" className="tabular-nums font-medium text-foreground">
                      {iqd(data.currentAssignment.perInvoiceFixedAmount)} د.ع
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-muted-foreground">لا توجد خطة عمولة مسندة حالياً.</div>
            )}
          </div>

          <div className="rounded-lg border bg-muted/20 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-foreground flex items-center gap-1.5">
                <Target className="size-3.5 text-primary" aria-hidden />
                تقدّم الشهر الجاري ({data.activePeriod.period})
              </span>
              <span className="font-bold tabular-nums text-money-positive" dir="ltr">
                {iqd(data.activePeriod.projectedCommission)} د.ع
              </span>
            </div>
            <div className="flex items-center justify-between text-2xs text-muted-foreground">
              <span>
                الوعاء الحيّ:{" "}
                <strong className="text-foreground tabular-nums" dir="ltr">
                  {iqd(data.activePeriod.effectiveBase)}
                </strong>
              </span>
              <span>
                الهدف:{" "}
                <strong className="text-foreground tabular-nums" dir="ltr">
                  {data.activePeriod.targetAmount != null
                    ? iqd(data.activePeriod.targetAmount)
                    : "بلا هدف"}
                </strong>
              </span>
            </div>
            {pct != null && (
              <div className="space-y-1">
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full rounded-full ${reached ? "bg-[var(--money-positive)]" : "bg-primary"}`}
                    style={{ width: `${trackPct}%` }}
                  />
                </div>
                <div className="text-end text-2xs font-bold tabular-nums" dir="ltr">
                  {pct.toFixed(1)}%
                </div>
              </div>
            )}
            {(D(data.activePeriod.perInvoiceCommission).gt(0) ||
              D(data.activePeriod.activityBountiesTotal).gt(0) ||
              D(data.activePeriod.cashierBonusAmount).gt(0) ||
              D(data.activePeriod.historicalClawback).gt(0)) && (
              <div className="flex flex-wrap gap-1.5 pt-0.5 text-2xs">
                {D(data.activePeriod.perInvoiceCommission).gt(0) && (
                  <span className="rounded bg-primary/10 text-primary px-1.5 py-0.5 tabular-nums">
                    فواتير: +{iqd(data.activePeriod.perInvoiceCommission)}
                  </span>
                )}
                {D(data.activePeriod.activityBountiesTotal).gt(0) && (
                  <span className="rounded bg-primary/10 text-primary px-1.5 py-0.5 tabular-nums">
                    حوافز: +{iqd(data.activePeriod.activityBountiesTotal)}
                  </span>
                )}
                {D(data.activePeriod.cashierBonusAmount).gt(0) && (
                  <span className="rounded bg-primary/10 text-primary px-1.5 py-0.5 tabular-nums">
                    درج: +{iqd(data.activePeriod.cashierBonusAmount)}
                  </span>
                )}
                {D(data.activePeriod.historicalClawback).gt(0) && (
                  <span className="rounded badge-stock-out px-1.5 py-0.5 tabular-nums">
                    استرداد عكسي: −{iqd(data.activePeriod.historicalClawback)}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        {/* شريط الإجماليات التاريخية */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <div className="rounded border p-2">
            <div className="text-2xs text-muted-foreground">إجمالي المكتسب (معتمد)</div>
            <div className="font-bold tabular-nums text-money-positive" dir="ltr">
              {iqd(data.totals.totalEarned)}
            </div>
          </div>
          <div className="rounded border p-2">
            <div className="text-2xs text-muted-foreground">الاستردادات العكسية</div>
            <div className="font-bold tabular-nums text-money-negative" dir="ltr">
              {D(data.totals.totalClawbacks).gt(0) ? `−${iqd(data.totals.totalClawbacks)}` : "0"}
            </div>
          </div>
          <div className="rounded border p-2">
            <div className="text-2xs text-muted-foreground">مصروف بالرواتب</div>
            <div className="font-bold tabular-nums" dir="ltr">
              {iqd(data.totals.totalPaidPayroll)}
            </div>
          </div>
          <div className="rounded border p-2">
            <div className="text-2xs text-muted-foreground">مصروف مستقلاً</div>
            <div className="font-bold tabular-nums" dir="ltr">
              {iqd(data.totals.totalPaidStandalone)}
            </div>
          </div>
        </div>

        {/* سجل تشغيلات العمولة التاريخية */}
        {data.history.length === 0 ? (
          <div className="rounded-md border border-dashed p-4 text-center text-muted-foreground">
            لا توجد تشغيلات عمولة مسجّلة لهذا الموظف بعد.
          </div>
        ) : (
          <ScrollTableShell>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>الشهر</TableHead>
                  <TableHead>الخطة</TableHead>
                  <TableHead className="text-end">الوعاء</TableHead>
                  <TableHead className="text-end">استرداد عكسي</TableHead>
                  <TableHead className="text-end">العمولة</TableHead>
                  <TableHead>حالة الصرف</TableHead>
                  <TableHead className="text-center">كشف</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.history.map((row) => (
                  <TableRow key={row.lineId}>
                    <TableCell className="tabular-nums font-medium" dir="ltr">
                      {row.period}
                    </TableCell>
                    <TableCell className="max-w-[10rem] truncate" title={row.planName}>
                      {row.planName}
                    </TableCell>
                    <TableCell className="text-end tabular-nums" dir="ltr">
                      {iqd(row.effectiveBase)}
                    </TableCell>
                    <TableCell className="text-end tabular-nums text-money-negative" dir="ltr">
                      {D(row.historicalClawback).gt(0) ? `−${iqd(row.historicalClawback)}` : "—"}
                    </TableCell>
                    <TableCell
                      className={`text-end tabular-nums font-bold ${D(row.commissionAmount).lt(0) ? "text-money-negative" : "text-money-positive"}`}
                      dir="ltr"
                    >
                      {iqd(row.commissionAmount)}
                    </TableCell>
                    <TableCell>{payoutBadge(row)}</TableCell>
                    <TableCell className="text-center">
                      <div className="inline-flex items-center gap-1 whitespace-nowrap">
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-2xs"
                          onClick={() => void printCommissionStatementThermal(toStatementData(data, row))}
                          title="طباعة كشف حراري 80مم"
                        >
                          <Receipt className="size-3.5 me-1" aria-hidden />
                          حراري 80مم
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-2xs"
                          onClick={() => printCommissionStatementV2(toStatementData(data, row))}
                          title="طباعة كشف A4"
                        >
                          <Printer className="size-3.5 me-1" aria-hidden />
                          A4
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </ScrollTableShell>
        )}
      </CardContent>
    </Card>
  );
}
