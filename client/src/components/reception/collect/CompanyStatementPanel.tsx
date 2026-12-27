import type { Dispatch, SetStateAction } from "react";
import type Decimal from "decimal.js";
import { Building2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { D, fmt } from "@/lib/money";
import { CompanyStatementScanQueue } from "@/components/delivery/CompanyStatementScanQueue";
import {
  shipmentStatementCandidates,
  statementClaimSnapshot,
  type CompanyStatementQueueCandidate,
  type StatementDecision,
} from "@/components/delivery/companyStatementQueue";
import { CompanyStatementImport } from "@/components/delivery/CompanyStatementImport";
import type { OpenConsignmentRow } from "./collectTypesAndHelpers";
import { CompanyStatementParcelsList } from "./CompanyStatementParcelsList";
import {
  DEFAULT_CASH_TENDER,
  DeliveryInboundTenderPicker,
  type InboundTenderSelection,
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
  onSubmitStatement: () => Promise<void>;
}

export function CompanyStatementPanel(p: CompanyStatementPanelProps) {
  const statementBusy = p.companyStatementPending || p.hasPendingStatement;
  const tender = p.statementTender ?? DEFAULT_CASH_TENDER;
  const canReceiveSelectedTender = p.canReceiveCash || !tender.hasCashLeg;
  const effectiveFees = p.statementDeductionsNum.gt(0)
    ? p.statementDeductionsNum
    : (p.statementAutomaticFees ?? D(0));
  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-primary/20 bg-primary/5 p-3.5 space-y-3">
        <div className="flex items-center gap-2">
          <Building2 className="size-4 text-primary" />
          <span className="text-sm font-extrabold text-primary">
            بيانات كشف شركة التوصيل
          </span>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="rec-stmt-number" className="mb-1 block text-xs font-bold">
              رقم الكشف المسلَّم من الشركة{" "}
              <span className="text-destructive">*</span>
            </label>
            <Input
              id="rec-stmt-number"
              value={p.statementNumber}
              disabled={statementBusy}
              onChange={(e) => p.setStatementNumber(e.target.value)}
              placeholder="مثال: STMT-2026-09"
              className="h-10 bg-background font-mono font-bold placeholder:font-sans placeholder:text-right"
              dir={p.statementNumber ? "ltr" : "rtl"}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-bold">
              أجور الشحنات المحددة بهذه الدفعة (د.ع)
            </label>
            <MoneyInput
              value={p.statementDeductions}
              disabled={statementBusy}
              onChange={p.setStatementDeductions}
              placeholder="0"
              className="h-10 bg-background"
              ariaLabel="استقطاعات أجور الشركة"
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="rec-stmt-notes" className="mb-1 block text-xs font-bold">
              ملاحظات كشف الشركة (اختياري)
            </label>
            <Input
              id="rec-stmt-notes"
              value={p.statementNotes}
              disabled={statementBusy}
              onChange={(e) => p.setStatementNotes(e.target.value)}
              placeholder="ملاحظات التسوية او مرجع المطابقة مع الشركة..."
              className="h-10 bg-background"
            />
          </div>
        </div>
      </div>

      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={p.appendToStatement}
          disabled={statementBusy}
          onChange={(event) => p.setAppendToStatement(event.target.checked)}
        />
        <span>
          إكمال كشف مسجّل سابقاً: أضف الشحنات المحددة إلى الكشف الأصلي كدفعة مستقلة.
        </span>
      </label>

      <CompanyStatementScanQueue
        candidates={p.statementRows as CompanyStatementQueueCandidate[]}
        queuedIds={p.statementQueueIds}
        collectedById={p.statementAmounts}
        claimSnapshots={p.claimSnapshots}
        decisionsById={p.statementDecisions}
        disabled={p.statementNumber.trim().length < 2 || p.openConsStillLoading || statementBusy}
        removeDisabled={statementBusy}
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
          p.setSelectedStatementLines((cur) => ({
            ...cur,
            ...Object.fromEntries(memberIds.map((id) => [id, false])),
          }));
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
        key={p.selectedPartyId}
        partyId={p.selectedPartyId}
        candidates={p.statementRows as CompanyStatementQueueCandidate[]}
        selectedIds={p.statementSelectedRows.map((row) => row.id)}
        disabled={p.statementNumber.trim().length < 2 || p.openConsStillLoading || statementBusy}
        onApply={(lines) => {
          p.setClaimSnapshots((cur) => ({
            ...cur,
            ...Object.fromEntries(
              lines.flatMap((line) => {
                const candidate = p.statementRows.find((row) => row.id === line.consignmentId);
                return candidate ? [[candidate.id, statementClaimSnapshot(candidate)]] : [];
              }),
            ),
          }));
          p.setSelectedStatementLines((cur) => ({
            ...cur,
            ...Object.fromEntries(lines.map((line) => [line.consignmentId, true])),
          }));
          p.setStatementAmounts((cur) => ({
            ...cur,
            ...Object.fromEntries(lines.map((line) => [line.consignmentId, line.collectedAmount])),
          }));
          p.setStatementQueueIds((cur) =>
            Array.from(new Set([...cur, ...lines.map((line) => line.consignmentId)])),
          );
        }}
      />

      <CompanyStatementParcelsList
        statementRows={p.statementRows}
        displayedStatementRows={p.displayedStatementRows}
        displayedStatementGroups={p.displayedStatementGroups}
        openConsStillLoading={p.openConsStillLoading}
        statementBusy={statementBusy}
        parcelFilter={p.parcelFilter}
        setParcelFilter={p.setParcelFilter}
        selectedStatementLines={p.selectedStatementLines}
        setSelectedStatementLines={p.setSelectedStatementLines}
        setStatementAmounts={p.setStatementAmounts}
        setClaimSnapshots={p.setClaimSnapshots}
        setStatementDecisions={p.setStatementDecisions}
        setStatementQueueIds={p.setStatementQueueIds}
        releaseStatementGroupKeys={p.releaseStatementGroupKeys}
      />

      {(p.statementSelectedRows.length > 0 || p.hasPendingStatement) && (
        <div className="rounded-xl border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)]/20 p-4 space-y-3">
          <p className="text-sm font-extrabold text-[var(--sem-pos)]">
            مطابقة كشف الجهة وتوريد الصافي للمكتبة
          </p>
          {p.hasPendingStatement && (
            <p role="alert" className="text-sm font-bold">
              نتيجة الكشف غير مؤكدة؛ أعد إرسال الطلب المحفوظ نفسه للتحقق من تسجيله.
            </p>
          )}
          <div className="rounded-lg border border-[var(--sem-pos)]/40 bg-background/80 p-2.5 text-xs font-bold tabular-nums">
            تحصيل المندوب {fmt(p.statementSelectedCodTotal.toFixed(2))} − أجوره المستحقة بالمقاصة{" "}
            {fmt(effectiveFees.toFixed(2))} = الصافي المسلم{" "}
            <span className="text-[var(--sem-pos)] font-extrabold">
              {p.statementFeeNeedsExplicit
                ? "يتطلب مطابقة الاستقطاع"
                : `${fmt(p.statementNetExpected.toFixed(2))} د.ع`}
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs border-b border-[var(--sem-pos)]/20 pb-3">
            <div>
              <span className="text-muted-foreground block">طرود الكشف المسلّمة</span>
              <span className="font-extrabold text-sm">{p.statementSelectedRows.length} طرود</span>
            </div>
            <div>
              <span className="text-muted-foreground block">مجموع المطلوب عند الاستلام</span>
              <span className="font-extrabold text-sm">
                {fmt(p.statementSelectedCodTotal.toFixed(2))} د.ع
              </span>
            </div>
            <div>
              <span className="text-muted-foreground block">الصافي المتوقع للتوريد</span>
              <span className="font-extrabold text-sm text-[var(--sem-pos)]">
                {p.statementFeeNeedsExplicit
                  ? "يتطلب مطابقة الاستقطاع"
                  : `${fmt(p.statementNetExpected.toFixed(2))} د.ع`}
              </span>
            </div>
          </div>

          {p.statementRows.length - p.statementSelectedRows.length > 0 && (
            <p className="text-xs text-[var(--sem-warn)] font-bold">
              يبقى معلقاً بذمة الشركة: {p.statementRows.length - p.statementSelectedRows.length} طرود (لم تُذكر بالكشف أو مؤجلة)
            </p>
          )}

          {p.onStatementTenderChange && p.statementNetExpected.gt(0) && p.branchId != null && p.branchId > 0 && (
            <DeliveryInboundTenderPicker
              branchId={p.branchId}
              sessionKey={p.tenderSessionKey ?? `stmt:${p.selectedPartyId}`}
              due={p.statementNetExpected.toFixed(2)}
              disabled={statementBusy}
              value={tender}
              onChange={p.onStatementTenderChange}
            />
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <p className="flex-1 text-sm font-bold">
              المبلغ المستلم:{" "}
              {p.statementFeeNeedsExplicit
                ? "يتطلب مطابقة الاستقطاع"
                : `${fmt(p.statementNetExpected.toFixed(2))} د.ع`}
            </p>
            <Button
              className="bg-[var(--sem-pos)] hover:bg-[var(--sem-pos)]/90 text-background px-6 font-bold"
              disabled={
                !p.canRecordCompanyStatement ||
                p.companyStatementPending ||
                ((!tender.ready ||
                  !canReceiveSelectedTender ||
                  p.statementFeeBlocked ||
                  p.statementFeeNeedsExplicit ||
                  p.statementFeeMismatch ||
                  p.statementDeductionsNum.gt(p.statementSelectedCodTotal)) &&
                  !p.hasPendingStatement) ||
                (!p.statementNumber.trim() && !p.hasPendingStatement)
              }
              onClick={() => void p.onSubmitStatement()}
            >
              {p.companyStatementPending ? "جارٍ التوريد…" : "تسوية الكشف وتوريد الصافي"}
            </Button>
          </div>
          {tender.problem && (
            <p role="alert" className="text-xs font-bold text-destructive">
              {tender.problem}
            </p>
          )}
          {p.statementFeeBlocked && (
            <p role="alert" className="text-sm font-bold text-destructive">
              راجع قيود أجرة الشحنة وجهتها وفرعها وقاعدة العمولة قبل التوريد.
            </p>
          )}
          {p.statementFeeNeedsExplicit && (
            <p role="alert" className="text-sm font-bold text-destructive">
              تعذرت مطابقة مصدر أجرة الشحنة تلقائياً؛ أدخل استقطاع الأجرة المثبت في كشف الشركة.
            </p>
          )}
          {p.statementFeeMismatch && (
            <p role="alert" className="text-sm font-bold text-destructive">
              الاستقطاع لا يطابق أجور الشحنات المحددة؛ راجع الكشف.
            </p>
          )}
          <p className="text-2xs leading-5 text-muted-foreground">
            وسائل الاستلام المعتمدة: نقدي (إلى الدرج أو الخزينة) أو بطاقة (عبر جهاز الدفع المؤكد) أو تقسيم (نقدي + بطاقة).
          </p>
        </div>
      )}
    </div>
  );
}
