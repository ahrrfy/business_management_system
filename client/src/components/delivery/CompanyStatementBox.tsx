/**
 * صندوق «كشف شركة التوصيل» في تبويب تسوية المناديب (مُستخرَج من DeliveryHub — م١ PR-C):
 * رقم الكشف يقلب الأهلية إلى opt-in، ومعه تاريخه واستقطاعاته وملاحظته؛ وحين يُفعَّل الوضع تظهر
 * **مطابقةُ الكشف** حيّةً قبل التأكيد: مطابق · مختلف · مفقود (المنطق النقيّ في
 * `companyStatementReconciliation.ts`) — إيقاعُ الشركة: كشفٌ ورقيّ يُستورَد ونتيجةٌ تُرى لا تُكتشَف بعد التوريد.
 */
import { useMemo } from "react";
import type Decimal from "decimal.js";
import { FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { D, fmt } from "@/lib/money";
import { cn } from "@/lib/utils";
import {
  generateAutoStatementNumber,
  parseStatementAmount,
  type StatementFeeSourceBreakdown,
} from "./companyStatementQueue";
import {
  STATEMENT_VERDICT_HINT_AR,
  STATEMENT_VERDICT_LABEL_AR,
  reconcileCompanyStatement,
  verdictNumbers,
  type StatementLineVerdict,
  type StatementReconcileLine,
} from "./companyStatementReconciliation";

export interface CompanyStatementBoxProps {
  required?: boolean;
  partyId?: number | string | null;
  statementNumber: string;
  onStatementNumberChange: (v: string) => void;
  statementDate: string;
  onStatementDateChange: (v: string) => void;
  deductions: string;
  onDeductionsChange: (v: string) => void;
  computedFees?: Decimal | null;
  feeBreakdown?: StatementFeeSourceBreakdown | null;
  needsExplicitFee?: boolean;
  feeUncertain?: boolean;
  deductionInvalid?: boolean;
  deductionExcess?: boolean;
  payoutFees?: number;
  notes: string;
  onNotesChange: (v: string) => void;
  /** الطرود القابلة للتسوية كما يراها النظام + ما حدّده الموظّف منها (للمطابقة). */
  lines: StatementReconcileLine[];
  onSelectAll: () => void;
  onClearSelection: () => void;
  displayedCount?: number;
  selectionDisabled?: boolean;
  disabled?: boolean;
}

const VERDICT_CLS: Record<StatementLineVerdict, string> = {
  MATCHED: "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]",
  MISMATCH: "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]",
  MISSING: "bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]",
};
const VERDICTS: readonly StatementLineVerdict[] = ["MATCHED", "MISMATCH", "MISSING"];

export function CompanyStatementBox({
  required = false,
  partyId,
  statementNumber, onStatementNumberChange, statementDate, onStatementDateChange, deductions, onDeductionsChange,
  computedFees, feeBreakdown, needsExplicitFee = false, feeUncertain = false, deductionInvalid = false, deductionExcess = false, payoutFees = 0,
  notes, onNotesChange, lines, onSelectAll, onClearSelection,
  displayedCount = lines.length,
  selectionDisabled = false,
  disabled = false,
}: CompanyStatementBoxProps) {
  const statementMode = required || statementNumber.trim().length > 0;
  const rec = useMemo(() => (statementMode ? reconcileCompanyStatement(lines) : null), [statementMode, lines]);
  const selectedCount = lines.filter((l) => l.selected).length;
  const autoFeeDec = computedFees ?? D(0);
  const hasExplicit = deductions.trim().length > 0;
  const parsedDed = hasExplicit ? parseStatementAmount(deductions) : null;
  const isUncertain = feeUncertain || needsExplicitFee;
  const hasVariance =
    !isUncertain &&
    hasExplicit &&
    parsedDed != null &&
    !parsedDed.eq(autoFeeDec);
  const autoFeeStr = autoFeeDec.toFixed(2).replace(/\.00$/, "");
  const deductHintIds = [
    selectedCount > 0 ? "stmt-deduct-computed" : null,
    deductionInvalid ? "stmt-deduct-invalid" : null,
    needsExplicitFee && !deductionInvalid ? "stmt-deduct-explicit" : null,
    hasVariance ? "stmt-deduct-variance" : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="rounded-xl border border-[var(--sem-info)]/40 bg-[var(--sem-info-bg)]/40 p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-black text-[var(--sem-info)]">
          <FileText aria-hidden className="size-4" />
          كشف شركة التوصيل {required ? <span className="text-destructive">*</span> : <span className="font-normal">(اختياريّ)</span>}
        </div>
        {statementMode && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded bg-card px-2 py-1 font-bold">المحدَّد: <span className="tabular-nums">{selectedCount}</span> من {lines.length}</span>
            <Button size="sm" variant="outline" disabled={selectionDisabled || displayedCount === 0}
              onClick={onSelectAll}>تحديد النتائج المعروضة ({displayedCount})
            </Button>
            <Button size="sm" variant="ghost" disabled={selectionDisabled}
              onClick={onClearSelection}>مسح تحديد النتائج المعروضة
            </Button>
          </div>
        )}
      </div>
      <div className="grid gap-3 md:grid-cols-4">
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-1">
            <Label htmlFor="stmt-no" className="text-xs">رقم الكشف {required && <span className="text-destructive">*</span>}</Label>
            {!statementNumber.trim() && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                onClick={() => onStatementNumberChange(generateAutoStatementNumber(partyId))}
                className="h-6 px-1.5 text-2xs font-bold text-primary"
              >
                توليد رقم تلقائي
              </Button>
            )}
          </div>
          <Input id="stmt-no" value={statementNumber} maxLength={64} dir="ltr"
            disabled={disabled}
            onChange={(e) => onStatementNumberChange(e.target.value)} placeholder="STMT-…" className="h-9" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="stmt-date" className="text-xs">تاريخ الكشف</Label>
          <Input id="stmt-date" type="date" value={statementDate}
            disabled={disabled}
            onChange={(e) => onStatementDateChange(e.target.value)} className="h-9" />
        </div>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-1">
            <Label htmlFor="stmt-deduct" className="text-xs">أجور الشحنات المحددة بهذه الدفعة</Label>
            {selectedCount > 0 && !isUncertain && (!hasExplicit || hasVariance) && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                onClick={() => onDeductionsChange(autoFeeStr)}
                className="h-6 px-1.5 text-2xs font-bold text-primary"
              >
                مطابقة تلقائية مع المحسوب
              </Button>
            )}
          </div>
          <MoneyInput
            id="stmt-deduct"
            value={deductions}
            disabled={disabled}
            onChange={onDeductionsChange}
            placeholder={selectedCount > 0 ? fmt(autoFeeDec.toFixed(2)) : "0"}
            aria-invalid={deductionInvalid || needsExplicitFee || undefined}
            aria-describedby={deductHintIds || undefined}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="stmt-notes" className="text-xs">ملاحظة</Label>
          <Input id="stmt-notes" value={notes} maxLength={500}
            disabled={disabled}
            onChange={(e) => onNotesChange(e.target.value)} placeholder="سبب الفرق مثلاً…" className="h-9" />
        </div>
      </div>
      {selectedCount > 0 && (
        <div id="stmt-deduct-computed" className="mt-2.5 rounded-lg border bg-card/80 px-3 py-2 text-xs space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-bold text-foreground">
              أجور الشحنات المحسوبة تلقائياً:{" "}
              <span dir="ltr" className="font-extrabold tabular-nums text-primary">
                {fmt(autoFeeDec.toFixed(2))} د.ع
              </span>
            </span>
            {feeBreakdown && autoFeeDec.gt(0) && (
              <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
                {feeBreakdown.shopFreeDelivery.gt(0) && (
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 font-bold text-primary">
                    توصيل مجاني على المكتبة: <span dir="ltr">{fmt(feeBreakdown.shopFreeDelivery.toFixed(2))}</span>
                  </span>
                )}
                {feeBreakdown.counterEscrow.gt(0) && (
                  <span className="rounded bg-muted px-1.5 py-0.5 font-bold text-foreground">
                    أمانة كاونتر: <span dir="ltr">{fmt(feeBreakdown.counterEscrow.toFixed(2))}</span>
                  </span>
                )}
                {feeBreakdown.commission.gt(0) && (
                  <span className="rounded bg-muted px-1.5 py-0.5 font-bold text-foreground">
                    عمولة: <span dir="ltr">{fmt(feeBreakdown.commission.toFixed(2))}</span>
                  </span>
                )}
              </div>
            )}
          </div>
          {deductionInvalid && (
            <p id="stmt-deduct-invalid" role="alert" className="font-bold text-destructive">
              أدخل مبلغ أجور الشحنات بصيغة رقمية صحيحة (أو اتركه فارغاً للاحتساب التلقائي).
            </p>
          )}
          {needsExplicitFee && !deductionInvalid && (
            <p id="stmt-deduct-explicit" role="alert" className="font-bold text-destructive">
              تعذّرت مطابقة مصدر أجرة إحدى الشحنات تلقائياً؛ أدخل أجور الشحنات المثبتة في كشف الشركة (أو 0 عند عدم الاستقطاع).
            </p>
          )}
          {hasVariance && parsedDed != null && (
            <p id="stmt-deduct-variance" className="font-bold text-[var(--sem-warn)]">
              {parsedDed.lt(autoFeeDec)
                ? `استقطاع جزئي أقل من المحسوب — يبقى فرق أجور ${fmt(autoFeeDec.minus(parsedDed).toFixed(2))} د.ع مستحقاً لجهة التوصيل.`
                : `أعلى من أجور الشحنات المحسوبة بفرق ${fmt(parsedDed.minus(autoFeeDec).toFixed(2))} د.ع — يُسجَّل الفرق استقطاعاً إضافياً في الكشف.`}
            </p>
          )}
          {payoutFees > 0 && (
            <p className="font-bold text-[var(--sem-warn)]">
              صافي مستحق لجهة التوصيل: <span dir="ltr">{fmt(String(payoutFees))}</span> د.ع — اختر في ملخص التسوية قيد الرصيد لذمة الشركة أو صرفه فوراً من درج الوردية.
            </p>
          )}
        </div>
      )}
      {statementMode && (
        <p className="mt-2 text-2xs font-bold text-[var(--sem-info)]">
          وضعُ الكشف مُفعَّل: الصفوف تبدأ غير محدَّدة. امسح باركود كل بوليصة لإضافتها إلى الطابور، أو حدّد الصف يدوياً عند الحاجة.
        </p>
      )}
      {rec && (
        <div className="mt-3 space-y-1.5 rounded-lg border bg-card p-2.5" role="status" aria-label="نتيجة مطابقة الكشف">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-black">مطابقة الكشف:</span>
            {VERDICTS.map((v) => (
              <span key={v} className={cn("inline-flex items-center gap-1 rounded px-2 py-0.5 font-black tabular-nums", VERDICT_CLS[v])} title={STATEMENT_VERDICT_HINT_AR[v]}>
                {STATEMENT_VERDICT_LABEL_AR[v]} {v === "MATCHED" ? rec.matched : v === "MISMATCH" ? rec.mismatch : rec.missing}
              </span>
            ))}
          </div>
          {(["MISMATCH", "MISSING"] as const).map((v) => {
            const n = verdictNumbers(rec, v);
            if (n.shown.length === 0) return null;
            return (
              <p key={v} className="text-2xs text-muted-foreground">
                <span className="font-bold">{STATEMENT_VERDICT_LABEL_AR[v]}:</span>{" "}
                {v === "MISMATCH"
                  ? rec.lines.filter((l) => l.verdict === "MISMATCH").slice(0, 5).map((l) => (
                      <span key={l.consignmentId} className="me-2 tabular-nums" dir="ltr">{l.consignmentNumber} ({fmt(l.collected)} / {fmt(l.remaining)})</span>
                    ))
                  : n.shown.map((num) => <span key={num} className="me-2 tabular-nums" dir="ltr">{num}</span>)}
                {n.more > 0 && <span>+{n.more}</span>}
              </p>
            );
          })}
        </div>
      )}
    </div>
  );
}
