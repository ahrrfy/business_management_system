import { AlertTriangle, ArrowLeftRight, CheckCircle2, Filter, Layers } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { iqd } from "@/lib/hr/ui";
import { D, round2 } from "@/lib/money";

export interface BranchTreasuryRequirement {
  branchId: number;
  branchName: string;
  count: number;
  requiredAmount: string;
}

export interface BranchTreasuryBalanceItem {
  branchId: number;
  branchName: string;
  balance: string;
}

export interface EvaluatedBranchTreasuryRow {
  branchId: number;
  branchName: string;
  count: number;
  required: string;
  available: string | null;
  after: string | null;
  deficit: string | null;
  isInactive: boolean;
  isShort: boolean;
}

export interface BranchTreasuryReadinessSummary {
  rows: EvaluatedBranchTreasuryRow[];
  hasShortfall: boolean;
  hasInactive: boolean;
  blocked: boolean;
  shortBranchIds: number[];
  fundedBranchIds: number[];
  totalRequired: string;
  bestCentralBranch: { branchId: number; branchName: string; balance: string } | null;
}

export function evaluateBranchTreasuryReadiness(
  requirements: readonly BranchTreasuryRequirement[],
  treasuryBalances: readonly BranchTreasuryBalanceItem[] | null | undefined,
  options?: { totalRequiredOverride?: string | null },
): BranchTreasuryReadinessSummary {
  const balanceMap = new Map<number, BranchTreasuryBalanceItem>();
  for (const b of treasuryBalances ?? []) {
    balanceMap.set(Number(b.branchId), b);
  }
  const hasBalanceData = treasuryBalances != null;
  let totalReq = D(0);
  const rows: EvaluatedBranchTreasuryRow[] = requirements
    .slice()
    .sort((a, b) => a.branchId - b.branchId)
    .map((req) => {
      const requiredDec = round2(D(req.requiredAmount));
      totalReq = totalReq.plus(requiredDec);
      const balRow = balanceMap.get(Number(req.branchId));
      const isInactive = hasBalanceData && !balRow;
      const availableDec = balRow ? round2(D(balRow.balance)) : null;
      const afterDec = availableDec != null ? round2(availableDec.minus(requiredDec)) : null;
      const isShort = availableDec != null && requiredDec.gt(availableDec);
      const deficitDec = isShort && availableDec != null ? round2(requiredDec.minus(availableDec)) : null;
      return {
        branchId: Number(req.branchId),
        branchName: balRow?.branchName || req.branchName || `فرع #${req.branchId}`,
        count: req.count,
        required: requiredDec.toFixed(2),
        available: availableDec != null ? availableDec.toFixed(2) : null,
        after: afterDec != null ? afterDec.toFixed(2) : null,
        deficit: deficitDec != null ? deficitDec.toFixed(2) : null,
        isInactive,
        isShort,
      };
    });

  const targetTotal =
    options?.totalRequiredOverride != null
      ? round2(D(options.totalRequiredOverride))
      : round2(totalReq);

  const shortBranchIds = rows.filter((r) => r.isShort || r.isInactive).map((r) => r.branchId);
  const fundedBranchIds = rows.filter((r) => !r.isShort && !r.isInactive).map((r) => r.branchId);
  const hasShortfall = rows.some((r) => r.isShort);
  const hasInactive = rows.some((r) => r.isInactive);

  const centralCandidates = (treasuryBalances ?? [])
    .filter((b) => round2(D(b.balance)).gte(targetTotal))
    .sort((a, b) => D(b.balance).cmp(D(a.balance)));
  const bestCentralBranch = centralCandidates[0]
    ? {
        branchId: Number(centralCandidates[0].branchId),
        branchName: centralCandidates[0].branchName,
        balance: round2(D(centralCandidates[0].balance)).toFixed(2),
      }
    : null;

  return {
    rows,
    hasShortfall,
    hasInactive,
    blocked: hasBalanceData && (hasShortfall || hasInactive),
    shortBranchIds,
    fundedBranchIds,
    totalRequired: targetTotal.toFixed(2),
    bestCentralBranch,
  };
}

export interface BranchTreasuryReadinessTableProps {
  summary: BranchTreasuryReadinessSummary;
  isLoading?: boolean;
  hideTreasury?: boolean;
  unitLabel?: string;
  onSwitchCentralized?: (branchId: number, branchName: string) => void;
  onSelectFundedBranches?: (fundedBranchIds: number[]) => void;
  showTransfersLink?: boolean;
}

export function BranchTreasuryReadinessTable({
  summary,
  isLoading = false,
  hideTreasury = false,
  unitLabel = "موظف",
  onSwitchCentralized,
  onSelectFundedBranches,
  showTransfersLink = true,
}: BranchTreasuryReadinessTableProps) {
  if (hideTreasury || summary.rows.length === 0) return null;

  const fundedCount = summary.rows
    .filter((r) => !r.isShort && !r.isInactive)
    .reduce((acc, r) => acc + r.count, 0);

  return (
    <div className="space-y-2 rounded-md border bg-muted/20 p-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-foreground">
          جاهزية خزائن الفروع للصرف ({summary.rows.length} {summary.rows.length > 1 ? "فروع" : "فرع"})
        </span>
        {isLoading ? (
          <span className="text-muted-foreground">جارٍ فحص أرصدة الخزائن…</span>
        ) : summary.blocked ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-2xs font-medium text-destructive">
            <AlertTriangle className="size-3" aria-hidden />
            يوجد عجز أو فرع غير نشط
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full badge-status-active px-2 py-0.5 text-2xs font-medium">
            <CheckCircle2 className="size-3" aria-hidden />
            جميع الخزائن جاهزة
          </span>
        )}
      </div>

      <div className="overflow-x-auto rounded border bg-card">
        <table className="w-full text-xs">
          <thead className="bg-muted/50 text-muted-foreground">
            <tr>
              <th className="p-2 text-right font-medium">الفرع</th>
              <th className="p-2 text-center font-medium">العدد</th>
              <th className="p-2 text-left font-medium">المطلوب</th>
              <th className="p-2 text-left font-medium">رصيد الخزينة</th>
              <th className="p-2 text-left font-medium">المتوقع / العجز</th>
              <th className="p-2 text-center font-medium">الحالة</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {summary.rows.map((row) => (
              <tr
                key={row.branchId}
                className={row.isShort || row.isInactive ? "bg-destructive/5" : undefined}
              >
                <td className="p-2 font-medium text-foreground">{row.branchName}</td>
                <td className="p-2 text-center tabular-nums">
                  {row.count} {unitLabel}
                </td>
                <td className="p-2 text-left tabular-nums font-medium" dir="ltr">
                  {iqd(row.required)} د.ع
                </td>
                <td className="p-2 text-left tabular-nums" dir="ltr">
                  {row.available != null
                    ? `${iqd(row.available)} د.ع`
                    : row.isInactive
                      ? "فرع معطّل"
                      : "—"}
                </td>
                <td
                  className={`p-2 text-left tabular-nums font-semibold ${
                    row.isShort || row.isInactive ? "text-destructive" : "text-foreground"
                  }`}
                  dir="ltr"
                >
                  {row.isInactive
                    ? "غير نشط"
                    : row.isShort && row.deficit != null
                      ? `عجز ${iqd(row.deficit)} د.ع`
                      : row.after != null
                        ? `${iqd(row.after)} د.ع`
                        : "—"}
                </td>
                <td className="p-2 text-center">
                  {row.isInactive ? (
                    <span className="inline-flex rounded-full bg-destructive/10 px-2 py-0.5 text-2xs font-medium text-destructive">
                      غير نشط
                    </span>
                  ) : row.isShort ? (
                    <span className="inline-flex rounded-full bg-destructive/10 px-2 py-0.5 text-2xs font-medium text-destructive">
                      عجز نقدي
                    </span>
                  ) : (
                    <span className="inline-flex rounded-full badge-status-active px-2 py-0.5 text-2xs font-medium">
                      كافٍ
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {summary.blocked && (
        <div
          role="alert"
          className="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive"
        >
          <p className="font-medium leading-5">
            {summary.hasInactive
              ? "أحد الفروع المشمولة غير نشط ولا يظهر في الخزائن الفعالة. اختر الصرف المركزي من فرع نشط أو استبعد هذا الفرع مؤقتاً."
              : "لا يمكن تنفيذ الصرف بوضع «خزينة كل فرع على حدة» بسبب عجز رصيد في فرع واحد أو أكثر. اختر أحد الحلول المباشرة التالية:"}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {onSwitchCentralized && summary.bestCentralBranch && (
              <Button
                type="button"
                size="sm"
                variant="default"
                className="h-7 px-2.5 text-xs"
                onClick={() =>
                  onSwitchCentralized(
                    summary.bestCentralBranch!.branchId,
                    summary.bestCentralBranch!.branchName,
                  )
                }
              >
                <Layers className="size-3.5" aria-hidden />
                الصرف المركزي من {summary.bestCentralBranch.branchName} ({iqd(summary.bestCentralBranch.balance)} د.ع)
              </Button>
            )}
            {onSelectFundedBranches && summary.fundedBranchIds.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs bg-card text-foreground"
                onClick={() => onSelectFundedBranches(summary.fundedBranchIds)}
              >
                <Filter className="size-3.5" aria-hidden />
                تحديد الفروع المموَّلة فقط ({fundedCount} {unitLabel})
              </Button>
            )}
            {showTransfersLink && (
              <Link
                href="/treasury?tab=transfers"
                className="inline-flex h-7 items-center gap-1 rounded-md border bg-card px-2.5 text-xs font-medium text-foreground hover:bg-muted"
              >
                <ArrowLeftRight className="size-3.5" aria-hidden />
                فتح التحويلات النقدية لتمويل الفرع
              </Link>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
