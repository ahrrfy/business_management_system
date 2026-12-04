import { useEffect, useRef, type ReactNode } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { MoneyInput } from "@/components/form/MoneyInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { iqd } from "@/lib/hr/ui";
import { D, round2 } from "@/lib/money";
import {
  computeFullOffsetDistribution,
  resolvePrefilledLeaveCompensation,
  terminationEarnedNet,
  terminationNetAbsorbableEntitlements,
  terminationSettlementTotal,
  terminationTotalOffsets,
  type ExcessDebtHandlingMode,
  type TerminationSettlementBreakdown,
} from "@/lib/terminationSettlement";
import { trpc } from "@/lib/trpc";

export interface TerminationBreakdownFieldsProps {
  idPrefix?: string;
  open: boolean;
  employeeId: number | null;
  isOwner: boolean;
  value: TerminationSettlementBreakdown;
  onChange: (
    updater: (
      current: TerminationSettlementBreakdown,
    ) => TerminationSettlementBreakdown,
  ) => void;
  excessDebtHandling: ExcessDebtHandlingMode | "";
  onExcessDebtHandlingChange: (next: ExcessDebtHandlingMode | "") => void;
  excessDebtWaiverReason: string;
  onExcessDebtWaiverReasonChange: (next: string) => void;
  earnedGrossFooter?: ReactNode;
}

export function TerminationBreakdownFields({
  idPrefix = "t",
  open,
  employeeId,
  isOwner,
  value,
  onChange,
  excessDebtHandling,
  onExcessDebtHandlingChange,
  excessDebtWaiverReason,
  onExcessDebtWaiverReasonChange,
  earnedGrossFooter,
}: TerminationBreakdownFieldsProps) {
  const { can } = useCatalogPeopleOperationAccess();
  const validEmp = Boolean(employeeId && employeeId > 0);
  const empNum = validEmp ? Number(employeeId) : 0;

  const advanceBalance = trpc.payroll.advanceBalance.useQuery(
    { employeeId: empNum },
    { enabled: open && validEmp && can("payroll.advanceBalance") },
  );
  const penaltiesQ = trpc.hrEnterprise.penalties.list.useQuery(
    { employeeId: empNum },
    { enabled: open && validEmp && can("hrEnterprise.penalties.list") },
  );
  const leavePreviewQ = trpc.hrEnterprise.leaveEncashment.preview.useQuery(
    { employeeId: empNum },
    { enabled: open && validEmp && can("hrEnterprise.leaveEncashment.preview") },
  );

  const prefillStateRef = useRef<{
    employeeId: number | null;
    autoValue: string | null;
  }>({ employeeId: null, autoValue: null });

  useEffect(() => {
    if (!open) {
      prefillStateRef.current = { employeeId: null, autoValue: null };
      return;
    }
    onChange((current) => {
      const resolved = resolvePrefilledLeaveCompensation({
        prevEmployeeId: prefillStateRef.current.employeeId,
        prevAutoValue: prefillStateRef.current.autoValue,
        employeeId: validEmp ? empNum : null,
        currentLeaveCompensation: current.leaveCompensation,
        preview:
          validEmp && !leavePreviewQ.isLoading ? leavePreviewQ.data : null,
      });
      prefillStateRef.current = {
        employeeId: resolved.nextEmployeeId,
        autoValue: resolved.nextAutoValue,
      };
      return resolved.nextLeaveCompensation === current.leaveCompensation
        ? current
        : { ...current, leaveCompensation: resolved.nextLeaveCompensation };
    });
  }, [open, validEmp, empNum, leavePreviewQ.isLoading, leavePreviewQ.data, onChange]);

  const regularAdvanceStr =
    advanceBalance.data?.regularBalance ?? advanceBalance.data?.balance ?? "0";
  const clawbackBalanceStr = advanceBalance.data?.clawbackBalance ?? "0";
  const openPenaltyTotal = round2(
    (penaltiesQ.data ?? []).reduce(
      (sum, row) => sum.plus(D(row.remainingAmount || 0)),
      D(0),
    ),
  );
  const totalOpenDebts = round2(
    D(regularAdvanceStr).plus(D(clawbackBalanceStr)).plus(openPenaltyTotal),
  );
  const earnedNet = terminationEarnedNet(value);
  const netAbsorbable = D(terminationNetAbsorbableEntitlements(value));
  const totalOffsets = D(terminationTotalOffsets(value));
  const settlementTotal = terminationSettlementTotal(value);
  const hasExcessDebt =
    validEmp &&
    (advanceBalance.isSuccess || penaltiesQ.isSuccess) &&
    totalOpenDebts.gt(netAbsorbable);
  const excessAmount = hasExcessDebt
    ? round2(totalOpenDebts.minus(netAbsorbable)).toFixed(2)
    : "0.00";

  useEffect(() => {
    if (!hasExcessDebt && (excessDebtHandling !== "" || excessDebtWaiverReason !== "")) {
      if (excessDebtHandling !== "") onExcessDebtHandlingChange("");
      if (excessDebtWaiverReason !== "") onExcessDebtWaiverReasonChange("");
    }
  }, [
    hasExcessDebt,
    excessDebtHandling,
    excessDebtWaiverReason,
    onExcessDebtHandlingChange,
    onExcessDebtWaiverReasonChange,
  ]);

  return (
    <div className="rounded-md border p-3 space-y-3" data-testid="termination-breakdown">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="text-sm font-medium">تفكيك التسوية اليدوي المعتمد والمقاصة الشاملة</div>
          <div className="mt-1 text-xs leading-5 text-muted-foreground">
            لا يحسب النظام نسبة أو استحقاقاً قانونياً تلقائياً. تُدخل الموارد البشرية القيم
            التي حُسبت وراجعتها الجهة المختصة، وتُمتص السلف والعقوبات والعمولات المستردة من مجمل المستحقات.
          </div>
        </div>
        {validEmp && totalOpenDebts.gt(0) && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="text-xs shrink-0"
            onClick={() => {
              const dist = computeFullOffsetDistribution({
                netAbsorbableEntitlements: netAbsorbable.toFixed(2),
                regularAdvanceBalance: regularAdvanceStr,
                clawbackBalance: clawbackBalanceStr,
                openPenaltyBalance: openPenaltyTotal.toFixed(2),
              });
              onChange((current) => ({ ...current, ...dist }));
            }}
          >
            توزيع المقاصة حتى سقف المستحقات
          </Button>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-earned-gross`}>إجمالي الأجور المكتسبة حتى آخر يوم (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-earned-gross`} value={value.earnedGrossWages} onChange={(next) => onChange((c) => ({ ...c, earnedGrossWages: next }))} decimals={2} placeholder="0" />
          {earnedGrossFooter}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-wage-reductions`}>تخفيضات الأجر المعتمدة (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-wage-reductions`} value={value.wageReductions} onChange={(next) => onChange((c) => ({ ...c, wageReductions: next }))} decimals={2} placeholder="0" />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-advance-recovery`}>استرداد السلف والقروض (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-advance-recovery`} value={value.advanceRecovery} onChange={(next) => onChange((c) => ({ ...c, advanceRecovery: next }))} decimals={2} placeholder="0" />
          <div className="text-[11px] text-muted-foreground">
            الرصيد النشط:{" "}
            {advanceBalance.isLoading ? ACTION_LABELS.loading : advanceBalance.isError ? (
              <span className="text-destructive">تعذّر جلب رصيد السلفة — أعد فتح النافذة قبل اعتماد أيّ استرداد.</span>
            ) : `${iqd(regularAdvanceStr)} د.ع`}
            ؛ يبقى غير المسترد ذمةً على الموظف ما لم يُعفَ بقرار مالك.
          </div>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-penalty-recovery`}>استرداد العقوبات المالية المعتمدة (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-penalty-recovery`} value={value.penaltyRecovery} onChange={(next) => onChange((c) => ({ ...c, penaltyRecovery: next }))} decimals={2} placeholder="0" />
          <div className="text-[11px] text-muted-foreground">
            العقوبات المعتمدة المتبقية: {penaltiesQ.isLoading ? ACTION_LABELS.loading : `${iqd(openPenaltyTotal.toFixed(2))} د.ع`}
          </div>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-clawback-recovery`}>استرداد العمولات المستردة (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-clawback-recovery`} value={value.commissionClawbackRecovery} onChange={(next) => onChange((c) => ({ ...c, commissionClawbackRecovery: next }))} decimals={2} placeholder="0" />
          <div className="text-[11px] text-muted-foreground">
            ذمم العمولات السالبة النشطة: {advanceBalance.isLoading ? ACTION_LABELS.loading : `${iqd(clawbackBalanceStr)} د.ع`}
          </div>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-income-tax`}>ضريبة الدخل المعتمدة (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-income-tax`} value={value.incomeTax} onChange={(next) => onChange((c) => ({ ...c, incomeTax: next }))} decimals={2} placeholder="0" />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-ss-employee`}>حصة الموظف من الضمان (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-ss-employee`} value={value.employeeSocialSecurity} onChange={(next) => onChange((c) => ({ ...c, employeeSocialSecurity: next }))} decimals={2} placeholder="0" />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-ss-employer`}>حصة الشركة من الضمان (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-ss-employer`} value={value.employerSocialSecurity} onChange={(next) => onChange((c) => ({ ...c, employerSocialSecurity: next }))} decimals={2} placeholder="0" />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-leave`}>تعويض رصيد الإجازات (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-leave`} value={value.leaveCompensation} onChange={(next) => onChange((c) => ({ ...c, leaveCompensation: next }))} decimals={2} placeholder="0" />
          {leavePreviewQ.data && (
            <div className="text-[11px] text-muted-foreground">
              الرصيد المتاح: <span dir="ltr">{leavePreviewQ.data.unusedDays}</span> يوم × <span dir="ltr">{iqd(leavePreviewQ.data.dailyWage)}</span> د.ع = <span dir="ltr">{iqd(leavePreviewQ.data.encashmentAmount)}</span> د.ع (يُخصم الرصيد المعوّض عند الإكمال).
            </div>
          )}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-notice`}>تعويض مدة الإشعار (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-notice`} value={value.noticeCompensation} onChange={(next) => onChange((c) => ({ ...c, noticeCompensation: next }))} decimals={2} placeholder="0" />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-eos`}>استحقاق نهاية الخدمة المعتمد (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-eos`} value={value.eosBenefit} onChange={(next) => onChange((c) => ({ ...c, eosBenefit: next }))} decimals={2} placeholder="0" />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-other`}>مستحق آخر مصنّف (د.ع)</Label>
          <MoneyInput id={`${idPrefix}-other`} value={value.otherSettlement} onChange={(next) => onChange((c) => ({ ...c, otherSettlement: next }))} decimals={2} placeholder="0" />
        </div>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor={`${idPrefix}-other-label`}>تصنيف المستحق الآخر</Label>
          <Input id={`${idPrefix}-other-label`} value={value.otherSettlementLabel} onChange={(event) => onChange((c) => ({ ...c, otherSettlementLabel: event.target.value }))} placeholder="مثال: مكافأة تعاقدية معتمدة" />
        </div>
      </div>

      {hasExcessDebt && (
        <div
          className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 space-y-2.5 text-xs"
          data-testid="termination-excess-debt"
        >
          <div className="font-medium text-[var(--sem-warn)]">
            إجمالي الديون النشطة (<span dir="ltr">{iqd(totalOpenDebts.toFixed(2))}</span> د.ع) يتجاوز إجمالي المستحقات القابلة للمقاصة (<span dir="ltr">{iqd(netAbsorbable.toFixed(2))}</span> د.ع) بفائض{" "}
            <strong dir="ltr">{iqd(excessAmount)} د.ع</strong>.
          </div>
          {!isOwner && (
            <div className="text-destructive font-medium">
              يتطلب البتّ في فائض الديون فوق إجمالي المستحقات تسجيل الإجراء واعتماده من حساب مالك النظام النشط حصراً.
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-excess-debt-handling`}>قرار المالك بشأن فائض الدين غير المغطى</Label>
            <AppSelect
              id={`${idPrefix}-excess-debt-handling`}
              className="h-9 w-full"
              value={excessDebtHandling}
              onValueChange={(next) =>
                onExcessDebtHandlingChange(next as ExcessDebtHandlingMode | "")
              }
            >
              <option value="">— اختر مسار معالجة فائض الدين —</option>
              <option value="KEEP_AS_CLAIMABLE_RECEIVABLE">
                إبقاء الفائض ذمةً نشطة قابلة للمطالبة والتحصيل النقدي
              </option>
              <option value="WRITE_OFF_WITH_WAIVER">
                إعفاء وشطب الفائض بقرار موثق من المالك
              </option>
            </AppSelect>
          </div>
          {excessDebtHandling === "WRITE_OFF_WITH_WAIVER" && (
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-waiver-reason`}>سبب الإعفاء والشطب المعتمد (5 أحرف فأكثر)</Label>
              <Input
                id={`${idPrefix}-waiver-reason`}
                value={excessDebtWaiverReason}
                onChange={(e) => onExcessDebtWaiverReasonChange(e.target.value)}
                placeholder="مثال: تسوية نهائية معتمدة من المالك وإعفاء المتبقي..."
              />
            </div>
          )}
        </div>
      )}

      <div className="rounded-md border bg-background px-3 py-2 flex flex-wrap items-center justify-between gap-3 text-xs">
        <span className="text-muted-foreground">
          صافي الأجر قبل المقاصة: <strong dir="ltr">{iqd(earnedNet)}</strong> · إجمالي المقاصة:{" "}
          <strong dir="ltr">{iqd(totalOffsets.toFixed(2))}</strong>
        </span>
        <span className="tabular-nums font-semibold" dir="ltr">
          المستحقات القابلة للمقاصة: {iqd(netAbsorbable.toFixed(2))} د.ع
        </span>
      </div>

      <div className="rounded-md bg-muted/60 px-3 py-2 flex items-center justify-between gap-3">
        <Label htmlFor={`${idPrefix}-settle`}>إجمالي التسوية المشتق</Label>
        <MoneyInput
          id={`${idPrefix}-settle`}
          className="max-w-48 text-left font-semibold"
          value={settlementTotal}
          onChange={() => undefined}
          decimals={2}
          disabled
        />
      </div>
    </div>
  );
}
