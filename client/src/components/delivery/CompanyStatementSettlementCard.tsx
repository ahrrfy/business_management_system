import type Decimal from "decimal.js";
import { Button } from "@/components/ui/button";
import { fmt } from "@/lib/money";
import {
  DeliveryInboundTenderPicker,
  type InboundTenderSelection,
} from "@/components/reception/collect/DeliveryInboundTenderPicker";

export interface CompanyStatementSettlementCardProps {
  branchId?: number;
  selectedPartyId: number;
  tenderSessionKey?: string;
  selectedCount: number;
  remainingCount: number;
  hasPendingStatement: boolean;
  companyStatementPending: boolean;
  statementBusy: boolean;
  canRecordCompanyStatement: boolean;
  canReceiveSelectedTender: boolean;
  statementFeeBlocked: boolean;
  statementFeeNeedsExplicit: boolean;
  deductionInvalid: boolean;
  statementNumber: string;
  statementSelectedCodTotal: Decimal;
  effectiveFees: Decimal;
  statementNetExpected: Decimal;
  payoutFees: Decimal;
  hasPositiveNet: boolean;
  payRemainingFeesFromShift: boolean;
  onChangePayRemainingFeesFromShift: (next: boolean) => void;
  tender: InboundTenderSelection;
  onStatementTenderChange?: (next: InboundTenderSelection) => void;
  submitDescribedBy: string;
  onSubmitStatement: (opts?: { payRemainingFeesFromShift?: boolean }) => Promise<void>;
}

export function CompanyStatementSettlementCard(p: CompanyStatementSettlementCardProps) {
  return (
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
        {fmt(p.effectiveFees.toFixed(2))} = الصافي المسلم{" "}
        <span className="text-[var(--sem-pos)] font-extrabold">
          {p.statementFeeNeedsExplicit
            ? "يتطلب مطابقة الاستقطاع"
            : `${fmt(p.statementNetExpected.toFixed(2))} د.ع`}
        </span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs border-b border-[var(--sem-pos)]/20 pb-3">
        <div>
          <span className="text-muted-foreground block">طرود الكشف المسلّمة</span>
          <span className="font-extrabold text-sm">{p.selectedCount} طرود</span>
        </div>
        <div>
          <span className="text-muted-foreground block">مجموع المطلوب عند الاستلام</span>
          <span className="font-extrabold text-sm">
            {fmt(p.statementSelectedCodTotal.toFixed(2))} د.ع
          </span>
        </div>
        <div>
          <span className="text-muted-foreground block">
            {p.payoutFees.gt(0) ? "صافي مستحق لجهة التوصيل" : "الصافي المتوقع للتوريد"}
          </span>
          <span
            className={
              p.payoutFees.gt(0)
                ? "font-extrabold text-sm text-[var(--sem-warn)]"
                : "font-extrabold text-sm text-[var(--sem-pos)]"
            }
          >
            {p.statementFeeNeedsExplicit
              ? "يتطلب مطابقة الاستقطاع"
              : p.payoutFees.gt(0)
                ? `${fmt(p.payoutFees.toFixed(2))} د.ع`
                : `${fmt(p.statementNetExpected.toFixed(2))} د.ع`}
          </span>
        </div>
      </div>

      {p.remainingCount > 0 && (
        <p className="text-xs text-[var(--sem-warn)] font-bold">
          يبقى معلقاً بذمة الشركة: {p.remainingCount} طرود (لم تُذكر بالكشف أو مؤجلة)
        </p>
      )}

      {p.payoutFees.gt(0) && (
        <div
          role="radiogroup"
          aria-label="معالجة الرصيد المستحق لشركة التوصيل"
          className="grid gap-2 sm:grid-cols-2 rounded-lg border border-[var(--sem-warn)]/40 bg-background/85 p-2.5 text-xs"
        >
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="radio"
              name="rec-stmt-fee-payout-mode"
              checked={!p.payRemainingFeesFromShift}
              disabled={p.statementBusy}
              onChange={() => p.onChangePayRemainingFeesFromShift(false)}
              className="mt-0.5"
            />
            <span>
              <strong className="block text-foreground">قيد الرصيد مستحقاً لشركة التوصيل</strong>
              <span className="text-muted-foreground">
                يثبت مستحق الجهة ({fmt(p.payoutFees.toFixed(2))} د.ع) ليُسدَّد أو يُستقطع لاحقاً دون سحب نقد الآن.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="radio"
              name="rec-stmt-fee-payout-mode"
              checked={p.payRemainingFeesFromShift}
              disabled={p.statementBusy}
              onChange={() => p.onChangePayRemainingFeesFromShift(true)}
              className="mt-0.5"
            />
            <span>
              <strong className="block text-foreground">صرف الفرق فوراً من درج الوردية المفتوحة</strong>
              <span className="text-muted-foreground">
                يُصرف مبلغ {fmt(p.payoutFees.toFixed(2))} د.ع نقداً من درج الوردية وتُغلق أجور الدفعة بالكامل.
              </span>
            </span>
          </label>
        </div>
      )}

      {p.onStatementTenderChange && p.hasPositiveNet && p.branchId != null && p.branchId > 0 && (
        <DeliveryInboundTenderPicker
          branchId={p.branchId}
          sessionKey={p.tenderSessionKey ?? `stmt:${p.selectedPartyId}`}
          due={p.statementNetExpected.toFixed(2)}
          disabled={p.statementBusy}
          value={p.tender}
          onChange={p.onStatementTenderChange}
        />
      )}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <p className="flex-1 text-sm font-bold">
          {p.payoutFees.gt(0) ? (
            <>
              صافي مستحق لجهة التوصيل:{" "}
              <span className="text-[var(--sem-warn)]">{fmt(p.payoutFees.toFixed(2))} د.ع</span>
            </>
          ) : (
            <>
              المبلغ المستلم:{" "}
              {p.statementFeeNeedsExplicit
                ? "يتطلب مطابقة الاستقطاع"
                : `${fmt(p.statementNetExpected.toFixed(2))} د.ع`}
            </>
          )}
        </p>
        <Button
          className="bg-[var(--sem-pos)] hover:bg-[var(--sem-pos)]/90 text-background px-6 font-bold"
          aria-describedby={p.submitDescribedBy || undefined}
          disabled={
            !p.canRecordCompanyStatement ||
            p.companyStatementPending ||
            (((p.hasPositiveNet && !p.tender.ready) ||
              !p.canReceiveSelectedTender ||
              p.statementFeeBlocked ||
              p.statementFeeNeedsExplicit) &&
              !p.hasPendingStatement) ||
            (p.statementNumber.trim().length < 2 && !p.hasPendingStatement)
          }
          onClick={() =>
            void p.onSubmitStatement({
              payRemainingFeesFromShift: p.payoutFees.gt(0) && p.payRemainingFeesFromShift,
            })
          }
        >
          {p.companyStatementPending
            ? "جارٍ التوريد…"
            : p.payoutFees.gt(0)
              ? p.payRemainingFeesFromShift
                ? `تسجيل الكشف وصرف ${fmt(p.payoutFees.toFixed(2))} د.ع من الدرج`
                : `تسجيل الكشف وإثبات مستحق الجهة (${fmt(p.payoutFees.toFixed(2))} د.ع)`
              : "تسوية الكشف وتوريد الصافي"}
        </Button>
      </div>
      {p.hasPositiveNet && p.tender.problem && (
        <p id="rec-stmt-err-tender" role="alert" className="text-xs font-bold text-destructive">
          {p.tender.problem}
        </p>
      )}
      {p.statementFeeBlocked && (
        <p id="rec-stmt-err-blocked" role="alert" className="text-sm font-bold text-destructive">
          راجع قيود أجرة الشحنة وجهتها وفرعها وقاعدة العمولة قبل التوريد.
        </p>
      )}
      {p.deductionInvalid && (
        <p id="rec-stmt-err-invalid" role="alert" className="text-sm font-bold text-destructive">
          أدخل مبلغ أجور الشحنات بصيغة رقمية صحيحة (أو اتركه فارغاً للاحتساب التلقائي).
        </p>
      )}
      {p.statementFeeNeedsExplicit && !p.deductionInvalid && (
        <p id="rec-stmt-err-explicit" role="alert" className="text-sm font-bold text-destructive">
          تعذرت مطابقة مصدر أجرة الشحنة تلقائياً؛ أدخل استقطاع الأجرة المثبت في كشف الشركة (أو 0 عند عدم الاستقطاع).
        </p>
      )}
      <p className="text-2xs leading-5 text-muted-foreground">
        وسائل الاستلام المعتمدة: نقدي (إلى الدرج أو الخزينة) أو بطاقة (عبر جهاز الدفع المؤكد) أو تقسيم (نقدي + بطاقة).
      </p>
    </div>
  );
}
