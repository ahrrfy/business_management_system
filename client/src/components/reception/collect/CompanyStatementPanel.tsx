import Decimal from "decimal.js";
import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { Building2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { D, fmt, round2 } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import { CompanyStatementScanQueue } from "@/components/delivery/CompanyStatementScanQueue";
import {
  generateAutoStatementNumber, parseStatementAmount, shipmentStatementCandidates, statementClaimSnapshot, statementShipmentFees,
  type CompanyStatementQueueCandidate, type StatementDecision,
} from "@/components/delivery/companyStatementQueue";
import { CompanyStatementImport } from "@/components/delivery/CompanyStatementImport";
import { CompanyStatementSettlementCard } from "@/components/delivery/CompanyStatementSettlementCard";
import type { OpenConsignmentRow } from "./collectTypesAndHelpers";
import { CompanyStatementParcelsList } from "./CompanyStatementParcelsList";
import {
  DEFAULT_CASH_TENDER, type InboundTenderSelection,
} from "./DeliveryInboundTenderPicker";

export interface CompanyStatementPanelProps {
  branchId?: number;
  selectedPartyId: number;
  statementNumber: string;
  setStatementNumber: Dispatch<SetStateAction<string>>;
  appendToStatement: boolean;
  setAppendToStatement: Dispatch<SetStateAction<boolean>>;
  statementDeductions: string;
  setStatementDeductions: Dispatch<SetStateAction<string>>;
  statementNotes: string;
  setStatementNotes: Dispatch<SetStateAction<string>>;
  statementRows: OpenConsignmentRow[];
  displayedStatementRows: OpenConsignmentRow[];
  displayedStatementGroups: CompanyStatementQueueCandidate[];
  statementSelectedRows: OpenConsignmentRow[];
  statementQueueIds: number[];
  setStatementQueueIds: Dispatch<SetStateAction<number[]>>;
  selectedStatementLines: Record<number, boolean>;
  setSelectedStatementLines: Dispatch<SetStateAction<Record<number, boolean>>>;
  statementAmounts: Record<number, string>;
  setStatementAmounts: Dispatch<SetStateAction<Record<number, string>>>;
  claimSnapshots: Record<number, string>;
  setClaimSnapshots: Dispatch<SetStateAction<Record<number, string>>>;
  statementDecisions: Record<number, StatementDecision>;
  setStatementDecisions: Dispatch<SetStateAction<Record<number, StatementDecision>>>;
  parcelFilter: string;
  setParcelFilter: Dispatch<SetStateAction<string>>;
  openConsStillLoading: boolean;
  companyStatementPending: boolean;
  hasPendingStatement: boolean;
  canReceiveCash: boolean;
  canRecordCompanyStatement: boolean;
  statementFeeBlocked: boolean;
  statementFeeNeedsExplicit: boolean;
  statementFeeMismatch: boolean;
  statementDeductionsNum: Decimal;
  statementAutomaticFees?: Decimal;
  statementSelectedCodTotal: Decimal;
  statementNetExpected: Decimal;
  statementTender?: InboundTenderSelection;
  tenderSessionKey?: string;
  onStatementTenderChange?: (next: InboundTenderSelection) => void;
  releaseStatementGroupKeys: (
    rowsToRelease: ReadonlyArray<{ id: number; shipmentLeaderConsignmentId?: number | null }>,
  ) => void;
  onSubmitStatement: (opts?: { payRemainingFeesFromShift?: boolean }) => Promise<void>;
}

export function CompanyStatementPanel(p: CompanyStatementPanelProps) {
  const [payRemainingFeesFromShift, setPayRemainingFeesFromShift] = useState(false);
  const partiesQ = trpc.delivery?.listParties?.useQuery?.(
    { activeOnly: false },
    { staleTime: 60_000 },
  );
  const partyDefaultFee = useMemo(() => {
    const found = (partiesQ?.data ?? []).find(
      (party: { id?: number; defaultFee?: string | number | null }) =>
        Number(party.id) === Number(p.selectedPartyId),
    );
    return found?.defaultFee ?? null;
  }, [partiesQ?.data, p.selectedPartyId]);

  useEffect(() => {
    setPayRemainingFeesFromShift(false);
  }, [p.selectedPartyId]);

  const statementBusy = p.companyStatementPending || p.hasPendingStatement;
  const tender = p.statementTender ?? DEFAULT_CASH_TENDER;
  const feePreview = useMemo(
    () =>
      statementShipmentFees(
        p.statementSelectedRows as CompanyStatementQueueCandidate[],
        p.statementAmounts,
        p.statementDecisions,
        partyDefaultFee,
      ),
    [p.statementSelectedRows, p.statementAmounts, p.statementDecisions, partyDefaultFee],
  );
  const autoFees = p.statementAutomaticFees ?? feePreview.total;
  const hasExplicitDeduction = p.statementDeductions.trim().length > 0;
  const parsedDeduction = hasExplicitDeduction ? parseStatementAmount(p.statementDeductions) : null;
  const deductionInvalid = hasExplicitDeduction && parsedDeduction == null;
  const effectiveFees = hasExplicitDeduction ? (parsedDeduction ?? D(0)) : autoFees;
  const payoutFees = round2(
    Decimal.max(0, effectiveFees.minus(p.statementSelectedCodTotal)),
  );
  useEffect(() => {
    if (payoutFees.lte(0) && payRemainingFeesFromShift) {
      setPayRemainingFeesFromShift(false);
    }
  }, [payoutFees, payRemainingFeesFromShift]);

  const hasPositiveNet = p.statementNetExpected.gt(0);
  const canReceiveSelectedTender =
    (!hasPositiveNet && !(payoutFees.gt(0) && payRemainingFeesFromShift)) ||
    p.canReceiveCash ||
    (hasPositiveNet && !tender.hasCashLeg);
  const hasVariance =
    !feePreview.needsExplicit &&
    !p.statementFeeNeedsExplicit &&
    hasExplicitDeduction &&
    parsedDeduction != null &&
    !parsedDeduction.eq(autoFees);
  const autoFeesStr = autoFees.toFixed(2).replace(/\.00$/, "");

  const deductDescribedBy = [
    p.statementSelectedRows.length > 0 ? "rec-stmt-computed-fees" : null,
    deductionInvalid ? "rec-stmt-err-invalid" : null,
    p.statementFeeNeedsExplicit && !deductionInvalid ? "rec-stmt-err-explicit" : null,
    p.statementFeeBlocked ? "rec-stmt-err-blocked" : null,
    hasVariance ? "rec-stmt-variance-note" : null,
    payoutFees.gt(0) ? "rec-stmt-payout-note" : null,
  ].filter(Boolean).join(" ");

  const submitDescribedBy = [
    hasPositiveNet && tender.problem ? "rec-stmt-err-tender" : null,
    p.statementFeeBlocked ? "rec-stmt-err-blocked" : null,
    deductionInvalid ? "rec-stmt-err-invalid" : null,
    p.statementFeeNeedsExplicit && !deductionInvalid ? "rec-stmt-err-explicit" : null,
    hasVariance ? "rec-stmt-variance-note" : null,
    payoutFees.gt(0) ? "rec-stmt-payout-note" : null,
  ].filter(Boolean).join(" ");

  const scanDisabled = p.openConsStillLoading || statementBusy;
  const remainingCount = p.statementRows.length - p.statementSelectedRows.length;

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-primary/20 bg-primary/5 p-3.5 space-y-3">
        <div className="flex items-center gap-2">
          <Building2 className="size-4 text-primary" />
          <span className="text-sm font-extrabold text-primary">بيانات كشف شركة التوصيل</span>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <div className="mb-1 flex items-center justify-between gap-1">
              <label htmlFor="rec-stmt-number" className="block text-xs font-bold">
                رقم الكشف المسلَّم من الشركة <span className="text-destructive">*</span>
              </label>
              {!p.statementNumber.trim() && (
                <Button
                  type="button" variant="ghost" size="sm" disabled={statementBusy}
                  onClick={() => p.setStatementNumber(generateAutoStatementNumber(p.selectedPartyId))}
                  className="h-6 px-1.5 text-2xs font-bold text-primary"
                >
                  توليد رقم تلقائي
                </Button>
              )}
            </div>
            <Input
              id="rec-stmt-number" value={p.statementNumber} disabled={statementBusy}
              onChange={(e) => p.setStatementNumber(e.target.value)} placeholder="مثال: STMT-2026-09"
              className="h-10 bg-background font-mono font-bold placeholder:font-sans placeholder:text-right"
              dir={p.statementNumber ? "ltr" : "rtl"}
            />
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between gap-1">
              <label htmlFor="rec-stmt-deductions" className="block text-xs font-bold">
                أجور الشحنات المحددة بهذه الدفعة (د.ع)
              </label>
              {p.statementSelectedRows.length > 0 && !feePreview.needsExplicit &&
                (!hasExplicitDeduction || hasVariance) && (
                  <Button
                    type="button" variant="ghost" size="sm" disabled={statementBusy}
                    onClick={() => p.setStatementDeductions(autoFeesStr)}
                    className="h-6 px-1.5 text-2xs font-bold text-primary"
                  >
                    مطابقة تلقائية مع المحسوب
                  </Button>
                )}
            </div>
            <MoneyInput
              id="rec-stmt-deductions" value={p.statementDeductions} disabled={statementBusy}
              onChange={p.setStatementDeductions}
              placeholder={p.statementSelectedRows.length > 0 ? fmt(autoFees.toFixed(2)) : "0"}
              className="h-10 bg-background"
              aria-invalid={deductionInvalid || p.statementFeeNeedsExplicit || undefined}
              aria-describedby={deductDescribedBy || undefined}
            />
          </div>
          {p.statementSelectedRows.length > 0 && (
            <div id="rec-stmt-computed-fees" className="sm:col-span-2 rounded-lg border bg-background/85 px-3 py-2 text-xs space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-bold">
                  أجور الشحنات المحسوبة تلقائياً:{" "}
                  <span dir="ltr" className="font-extrabold tabular-nums text-primary">{fmt(autoFees.toFixed(2))} د.ع</span>
                </span>
                {autoFees.gt(0) && (
                  <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
                    {feePreview.breakdown.shopFreeDelivery.gt(0) && (
                      <span className="rounded bg-primary/10 px-1.5 py-0.5 font-bold text-primary">
                        توصيل مجاني على المكتبة: <span dir="ltr">{fmt(feePreview.breakdown.shopFreeDelivery.toFixed(2))}</span>
                      </span>
                    )}
                    {feePreview.breakdown.counterEscrow.gt(0) && (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-bold text-foreground">
                        أمانة كاونتر: <span dir="ltr">{fmt(feePreview.breakdown.counterEscrow.toFixed(2))}</span>
                      </span>
                    )}
                    {feePreview.breakdown.commission.gt(0) && (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-bold text-foreground">
                        عمولة: <span dir="ltr">{fmt(feePreview.breakdown.commission.toFixed(2))}</span>
                      </span>
                    )}
                  </div>
                )}
              </div>
              {hasVariance && parsedDeduction != null && (
                <p id="rec-stmt-variance-note" className="font-bold text-[var(--sem-warn)]">
                  {parsedDeduction.lt(autoFees)
                    ? `استقطاع جزئي أقل من المحسوب — يبقى فرق أجور ${fmt(autoFees.minus(parsedDeduction).toFixed(2))} د.ع مستحقاً لجهة التوصيل.`
                    : `أعلى من أجور الشحنات المحسوبة بفرق ${fmt(parsedDeduction.minus(autoFees).toFixed(2))} د.ع — يُسجَّل الفرق استقطاعاً إضافياً في الكشف.`}
                </p>
              )}
              {payoutFees.gt(0) && (
                <p id="rec-stmt-payout-note" className="font-bold text-[var(--sem-warn)]">
                  صافي مستحق لجهة التوصيل: <span dir="ltr">{fmt(payoutFees.toFixed(2))}</span> د.ع — اختر أدناه قيد الرصيد لذمة الشركة أو صرفه فوراً من درج الوردية.
                </p>
              )}
            </div>
          )}
          <div className="sm:col-span-2">
            <label htmlFor="rec-stmt-notes" className="mb-1 block text-xs font-bold">ملاحظات كشف الشركة (اختياري)</label>
            <Input
              id="rec-stmt-notes" value={p.statementNotes} disabled={statementBusy}
              onChange={(e) => p.setStatementNotes(e.target.value)}
              placeholder="ملاحظات التسوية او مرجع المطابقة مع الشركة..." className="h-10 bg-background"
            />
          </div>
        </div>
      </div>

      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox" checked={p.appendToStatement} disabled={statementBusy}
          onChange={(event) => p.setAppendToStatement(event.target.checked)}
        />
        <span>إكمال كشف مسجّل سابقاً: أضف الشحنات المحددة إلى الكشف الأصلي كدفعة مستقلة.</span>
      </label>

      <CompanyStatementScanQueue
        candidates={p.statementRows as CompanyStatementQueueCandidate[]}
        queuedIds={p.statementQueueIds} collectedById={p.statementAmounts}
        claimSnapshots={p.claimSnapshots} decisionsById={p.statementDecisions}
        partyDefaultFee={partyDefaultFee}
        disabled={scanDisabled} removeDisabled={statementBusy}
        onQueue={(candidate, collected) => {
          p.setClaimSnapshots((cur) => ({ ...cur, [candidate.id]: statementClaimSnapshot(candidate) }));
          p.setStatementQueueIds((ids) => (ids.includes(candidate.id) ? ids : [...ids, candidate.id]));
          p.setSelectedStatementLines((cur) => ({ ...cur, [candidate.id]: true }));
          p.setStatementAmounts((cur) => ({ ...cur, [candidate.id]: collected }));
        }}
        onRemove={(consignmentId) => {
          const members = shipmentStatementCandidates(p.statementRows, consignmentId);
          p.releaseStatementGroupKeys(members);
          const memberIds = members.map((row) => row.id);
          p.setStatementDecisions((cur) =>
            Object.fromEntries(Object.entries(cur).filter(([key]) => !memberIds.includes(Number(key)))),
          );
          p.setStatementQueueIds((ids) => ids.filter((id) => !memberIds.includes(id)));
          p.setSelectedStatementLines((cur) => ({ ...cur, ...Object.fromEntries(memberIds.map((id) => [id, false])) }));
          p.setStatementAmounts((cur) => {
            const next = { ...cur };
            for (const id of memberIds) delete next[id];
            return next;
          });
        }}
        onCollectedChange={(consignmentId, collected) => {
          p.setStatementAmounts((cur) => ({ ...cur, [consignmentId]: collected }));
          p.setStatementDecisions((cur) => ({ ...cur, [consignmentId]: {} }));
        }}
        onDecisionChange={(consignmentId, decision) =>
          p.setStatementDecisions((cur) => ({ ...cur, [consignmentId]: decision }))
        }
      />

      <CompanyStatementImport
        key={p.selectedPartyId} partyId={p.selectedPartyId}
        candidates={p.statementRows as CompanyStatementQueueCandidate[]}
        selectedIds={p.statementSelectedRows.map((row) => row.id)}
        disabled={scanDisabled}
        onDeclaredFeeTotal={(declaredTotal) => p.setStatementDeductions(declaredTotal)}
        onApply={(lines, meta) => {
          if (meta?.declaredFeeTotal != null) {
            p.setStatementDeductions(meta.declaredFeeTotal);
          }
          p.setClaimSnapshots((cur) => ({
            ...cur,
            ...Object.fromEntries(
              lines.flatMap((line) => {
                const candidate = p.statementRows.find((row) => row.id === line.consignmentId);
                return candidate ? [[candidate.id, statementClaimSnapshot(candidate)]] : [];
              }),
            ),
          }));
          p.setSelectedStatementLines((cur) => ({ ...cur, ...Object.fromEntries(lines.map((l) => [l.consignmentId, true])) }));
          p.setStatementAmounts((cur) => ({ ...cur, ...Object.fromEntries(lines.map((l) => [l.consignmentId, l.collectedAmount])) }));
          p.setStatementQueueIds((cur) => Array.from(new Set([...cur, ...lines.map((l) => l.consignmentId)])));
        }}
      />

      <CompanyStatementParcelsList
        statementRows={p.statementRows} displayedStatementRows={p.displayedStatementRows}
        displayedStatementGroups={p.displayedStatementGroups} openConsStillLoading={p.openConsStillLoading}
        statementBusy={statementBusy} parcelFilter={p.parcelFilter} setParcelFilter={p.setParcelFilter}
        selectedStatementLines={p.selectedStatementLines} setSelectedStatementLines={p.setSelectedStatementLines}
        statementAmounts={p.statementAmounts} setStatementAmounts={p.setStatementAmounts} setClaimSnapshots={p.setClaimSnapshots}
        statementDecisions={p.statementDecisions} setStatementDecisions={p.setStatementDecisions}
        partyDefaultFee={partyDefaultFee} setStatementQueueIds={p.setStatementQueueIds}
        releaseStatementGroupKeys={p.releaseStatementGroupKeys}
      />

      {(p.statementSelectedRows.length > 0 || p.hasPendingStatement) && (
        <CompanyStatementSettlementCard
          branchId={p.branchId}
          selectedPartyId={p.selectedPartyId}
          tenderSessionKey={p.tenderSessionKey}
          selectedCount={p.statementSelectedRows.length}
          remainingCount={remainingCount}
          hasPendingStatement={p.hasPendingStatement}
          companyStatementPending={p.companyStatementPending}
          statementBusy={statementBusy}
          canRecordCompanyStatement={p.canRecordCompanyStatement}
          canReceiveSelectedTender={canReceiveSelectedTender}
          statementFeeBlocked={p.statementFeeBlocked}
          statementFeeNeedsExplicit={p.statementFeeNeedsExplicit}
          deductionInvalid={deductionInvalid}
          statementNumber={p.statementNumber}
          statementSelectedCodTotal={p.statementSelectedCodTotal}
          effectiveFees={effectiveFees}
          statementNetExpected={p.statementNetExpected}
          payoutFees={payoutFees}
          hasPositiveNet={hasPositiveNet}
          payRemainingFeesFromShift={payRemainingFeesFromShift}
          onChangePayRemainingFeesFromShift={setPayRemainingFeesFromShift}
          tender={tender}
          onStatementTenderChange={p.onStatementTenderChange}
          submitDescribedBy={submitDescribedBy}
          onSubmitStatement={p.onSubmitStatement}
        />
      )}
    </div>
  );
}
