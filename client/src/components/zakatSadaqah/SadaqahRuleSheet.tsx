import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ShieldCheck } from "lucide-react";
import { MoneyInput } from "@/components/form/MoneyInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Switch } from "@/components/ui/switch";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useSaveShortcuts } from "@/hooks/useSaveShortcuts";
import { fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { evaluateInvoiceSadaqah } from "@shared/sadaqahRuleEngine";
import {
  SADAQAH_EFFECTIVE_START_DATE,
  SADAQAH_MODE_TERMS,
  formatSadaqahMonthAr,
  sadaqahAllocationStatusCompact,
  type SadaqahDeductionMode,
} from "@shared/zakatSadaqahTerms";

interface SadaqahRuleSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  month: string;
  lockedBranchId?: number | null;
  canUpgradeStatutory?: boolean;
}

export function SadaqahRuleSheet({
  open,
  onOpenChange,
  month,
  lockedBranchId = null,
  canUpgradeStatutory = true,
}: SadaqahRuleSheetProps) {
  const utils = trpc.useUtils();
  const ruleQuery = trpc.zakatSadaqah.getRule.useQuery(undefined, {
    enabled: open,
  });
  const branchesQuery = trpc.branches.list.useQuery(undefined, {
    enabled: open,
  });

  const [isActive, setIsActive] = useState(true);
  const [mode, setMode] = useState<SadaqahDeductionMode>("PROFIT_PERCENTAGE");
  const [minInvoiceAmount, setMinInvoiceAmount] = useState("50000");
  const [ratePercent, setRatePercent] = useState("5");
  const [fixedAmount, setFixedAmount] = useState("250");
  const [branchScopeId, setBranchScopeId] = useState("");
  const [retroactiveCurrentMonth, setRetroactiveCurrentMonth] = useState(true);

  const [sampleSale, setSampleSale] = useState("100000");
  const [sampleProfit, setSampleProfit] = useState("25000");
  const [needsStatutoryUpgrade, setNeedsStatutoryUpgrade] = useState(false);

  useEffect(() => {
    if (!ruleQuery.data) return;
    setIsActive(ruleQuery.data.isActive);
    setMode(ruleQuery.data.mode);
    setMinInvoiceAmount(ruleQuery.data.minInvoiceAmount);
    setRatePercent(ruleQuery.data.ratePercent);
    setFixedAmount(
      ruleQuery.data.fixedAmount === "0.00" ? "250" : ruleQuery.data.fixedAmount,
    );
    setBranchScopeId(
      lockedBranchId != null
        ? String(lockedBranchId)
        : ruleQuery.data.branchScopeId != null
          ? String(ruleQuery.data.branchScopeId)
          : "",
    );
  }, [lockedBranchId, ruleQuery.data]);

  const effectiveBranchScopeId =
    lockedBranchId != null
      ? lockedBranchId
      : branchScopeId
        ? Number(branchScopeId)
        : null;

  const ruleParamsValid =
    /^\d+(\.\d{1,2})?$/.test(minInvoiceAmount || "0") &&
    /^(?:[0-9]|[1-9][0-9])(?:\.\d{1,2})?$/.test(ratePercent || "0") &&
    /^\d+(\.\d{1,2})?$/.test(fixedAmount || "0");

  const sampleInputValid =
    ruleParamsValid &&
    /^\d+(\.\d{1,2})?$/.test(sampleSale || "0") &&
    /^-?\d+(\.\d{1,2})?$/.test(sampleProfit || "0");

  // محاكاة مثال الفاتورة محلياً فوراً (0ms) بلا أي طلب خادم عند الكتابة في حقول المثال
  const sampleEv = useMemo(() => {
    if (!sampleInputValid) return null;
    return evaluateInvoiceSadaqah(
      {
        invoiceId: 0,
        branchId: -1,
        invoiceStatus: "PAID",
        sourceType: "POS",
        netSaleAmount: sampleSale || "0",
        realizedProfit: sampleProfit || "0",
      },
      {
        isActive: true,
        mode,
        minInvoiceAmount: minInvoiceAmount || "0",
        ratePercent: ratePercent || "0",
        fixedAmount: fixedAmount || "0",
        branchScopeId: null,
      },
    );
  }, [
    sampleInputValid,
    sampleSale,
    sampleProfit,
    mode,
    minInvoiceAmount,
    ratePercent,
    fixedAmount,
  ]);

  const debouncedRuleJson = useDebouncedValue(
    JSON.stringify({
      mode,
      minInvoiceAmount: minInvoiceAmount || "0",
      ratePercent: ratePercent || "0",
      fixedAmount: fixedAmount || "0",
      branchScopeId: effectiveBranchScopeId,
      month,
    }),
    350,
  );

  const debouncedPreviewInput = useMemo(
    () =>
      JSON.parse(debouncedRuleJson) as {
        mode: SadaqahDeductionMode;
        minInvoiceAmount: string;
        ratePercent: string;
        fixedAmount: string;
        branchScopeId: number | null;
        month: string;
      },
    [debouncedRuleJson],
  );

  const debouncedValid =
    /^\d+(\.\d{1,2})?$/.test(debouncedPreviewInput.minInvoiceAmount) &&
    /^(?:[0-9]|[1-9][0-9])(?:\.\d{1,2})?$/.test(
      debouncedPreviewInput.ratePercent,
    ) &&
    /^\d+(\.\d{1,2})?$/.test(debouncedPreviewInput.fixedAmount);

  const previewQuery = trpc.zakatSadaqah.previewRule.useQuery(
    {
      ...debouncedPreviewInput,
      sampleInvoiceAmount: "100000",
      sampleInvoiceProfit: "25000",
    },
    {
      enabled: open && debouncedValid,
      placeholderData: (prev) => prev,
      staleTime: 15_000,
    },
  );

  const upgradeStatutoryMutation =
    trpc.zakatSadaqah.upgradeStatutoryProfile.useMutation({
      onSuccess: (res) => {
        setNeedsStatutoryUpgrade(false);
        notify.ok(
          ACTION_LABELS.saved,
          res.status === "ACTIVE"
            ? `تمت ترقية واعتماد الدليل النظامي (الإصدار v${res.version}) بنجاح.`
            : `أُنشئت مسودة الترقية (الإصدار v${res.version})؛ اعتمدها من شاشة الامتثال المحاسبي.`,
        );
      },
      onError: (err) => notify.err(err),
    });

  const saveMutation = trpc.zakatSadaqah.upsertRule.useMutation({
    onSuccess: async () => {
      setNeedsStatutoryUpgrade(false);
      notify.ok(ACTION_LABELS.saved, "تم تحديث قاعدة الصدقة الجارية بنجاح.");
      await Promise.all([
        utils.zakatSadaqah.overview.invalidate(),
        utils.zakatSadaqah.getRule.invalidate(),
        utils.zakatSadaqah.listAllocations.invalidate(),
        utils.zakatSadaqah.listMonthlyRuns.invalidate(),
      ]);
      onOpenChange(false);
    },
    onError: (err) => {
      if (err.data?.code === "PRECONDITION_FAILED") {
        setNeedsStatutoryUpgrade(true);
      }
      notify.err(err);
    },
  });

  function submitRule() {
    if (saveMutation.isPending) return;
    saveMutation.mutate({
      isActive,
      mode,
      minInvoiceAmount: minInvoiceAmount || "0",
      ratePercent: mode === "PROFIT_PERCENTAGE" ? ratePercent || "0" : "0",
      fixedAmount: mode === "FIXED_AMOUNT" ? fixedAmount || "0" : "0",
      branchScopeId: effectiveBranchScopeId,
      retroactiveCurrentMonth: isActive ? retroactiveCurrentMonth : false,
      retroactiveMonth: isActive && retroactiveCurrentMonth ? month : undefined,
    });
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    submitRule();
  }

  useSaveShortcuts({
    enabled: open && !saveMutation.isPending,
    onSave: submitRule,
  });

  const sim = previewQuery.data?.monthSimulation;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="left"
        className="w-full sm:max-w-lg p-0 flex flex-col h-full max-h-dvh"
      >
        <SheetHeader className="px-5 pt-5 pb-3 border-b text-start sm:text-start items-start ps-10 shrink-0 space-y-1">
          <SheetTitle>ضبط قاعدة الصدقة الجارية التلقائية</SheetTitle>
          <SheetDescription className="text-start">
            تسري المنظومة حصراً على الفواتير الصادرة من ({SADAQAH_EFFECTIVE_START_DATE})
            فصاعداً عند تمام بيعها وتوريدها، مع حماية تلقائية تمنع تآكل ربح الفاتورة.
          </SheetDescription>
        </SheetHeader>

        <form onSubmit={onSubmit} className="flex flex-col flex-1 min-h-0">
          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3.5">
            {needsStatutoryUpgrade && (
              <div className="rounded-md border border-warning/40 bg-warning/10 p-3 space-y-2 text-xs">
                <p className="font-semibold">
                  يتطلب القيد المزدوج المفعّل ترقية إصدار الدليل العراقي الموحد لربط حسابات الصدقة والزكاة الجديدة.
                </p>
                {canUpgradeStatutory && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={upgradeStatutoryMutation.isPending}
                    onClick={() => upgradeStatutoryMutation.mutate({})}
                  >
                    تجهيز مسودة ترقية الدليل النظامي الآن
                  </Button>
                )}
              </div>
            )}
            <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/40 p-3">
              <div className="space-y-0.5">
                <Label htmlFor="sadaqah-active-switch" className="font-bold">
                  تفعيل الاستقطاع التلقائي من الفواتير
                </Label>
                <p className="text-xs text-muted-foreground">
                  عند الإيقاف تتوقف الاستقطاعات الجديدة دون المساس برصيد الصندوق المتجمع.
                </p>
              </div>
              <Switch
                id="sadaqah-active-switch"
                checked={isActive}
                onCheckedChange={setIsActive}
              />
            </div>

            <div className="space-y-1.5">
              <Label>نمط احتساب الصدقة</Label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {(["PROFIT_PERCENTAGE", "FIXED_AMOUNT"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={mode === m}
                    onClick={() => setMode(m)}
                    className={`rounded-md border p-2.5 text-start transition-colors ${
                      mode === m
                        ? "border-primary bg-primary/10 font-bold"
                        : "hover:bg-muted/50"
                    }`}
                  >
                    <div className="text-sm">{SADAQAH_MODE_TERMS[m].compact}</div>
                    <div className="text-xs text-muted-foreground mt-0.5 leading-snug">
                      {SADAQAH_MODE_TERMS[m].tooltip}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="min-invoice-amount">
                  الحد الأدنى لصافي الفاتورة (فوق مبلغ)
                </Label>
                <MoneyInput
                  id="min-invoice-amount"
                  value={minInvoiceAmount}
                  onChange={setMinInvoiceAmount}
                  placeholder="50000"
                />
              </div>

              {mode === "PROFIT_PERCENTAGE" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="sadaqah-rate-pct">
                    النسبة من ربح الفاتورة (%)
                  </Label>
                  <MoneyInput
                    id="sadaqah-rate-pct"
                    value={ratePercent}
                    onChange={setRatePercent}
                    placeholder="5"
                  />
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label htmlFor="sadaqah-fixed-amt">
                    المبلغ الثابت لكل فاتورة مؤهلة (د.ع)
                  </Label>
                  <MoneyInput
                    id="sadaqah-fixed-amt"
                    value={fixedAmount}
                    onChange={setFixedAmount}
                    placeholder="250"
                  />
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="sadaqah-branch-scope">نطاق الفروع</Label>
              <AppSelect
                id="sadaqah-branch-scope"
                value={
                  lockedBranchId != null ? String(lockedBranchId) : branchScopeId
                }
                disabled={lockedBranchId != null}
                onValueChange={setBranchScopeId}
              >
                {lockedBranchId == null && (
                  <option value="">جميع فروع الشركة</option>
                )}
                {(branchesQuery.data ?? [])
                  .filter(
                    (b) => lockedBranchId == null || b.id === lockedBranchId,
                  )
                  .map((b) => (
                    <option key={b.id} value={String(b.id)}>
                      {b.name}
                    </option>
                  ))}
              </AppSelect>
            </div>

            {isActive && (
              <div className="flex items-center justify-between gap-3 rounded-md border p-3">
                <div className="space-y-0.5">
                  <Label
                    htmlFor="sadaqah-retroactive"
                    className="text-sm font-medium"
                  >
                    شمول وتحديث كامل فواتير {formatSadaqahMonthAr(month)} التامة
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    يحتسب فواتير الشهر المفتوح الصادرة من {SADAQAH_EFFECTIVE_START_DATE} فصاعدا دون أي أثر رجعي لما قبلها.
                  </p>
                </div>
                <Switch
                  id="sadaqah-retroactive"
                  checked={retroactiveCurrentMonth}
                  onCheckedChange={setRetroactiveCurrentMonth}
                />
              </div>
            )}

            <Card>
              <CardContent className="p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-bold">
                    <ShieldCheck className="size-4 text-primary shrink-0" />
                    <span>محاكي صمام حماية الربح الفوري</span>
                  </div>
                  {sampleEv && (
                    <Badge variant={sampleEv.eligible ? "default" : "secondary"}>
                      {sadaqahAllocationStatusCompact(sampleEv.status)}
                    </Badge>
                  )}
                </div>

                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs px-2"
                    onClick={() => {
                      setSampleSale("100000");
                      setSampleProfit("25000");
                    }}
                  >
                    مثال فاتورة: 100,000 / ربح 25,000
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs px-2"
                    onClick={() => {
                      setMode("FIXED_AMOUNT");
                      setMinInvoiceAmount("500");
                      setFixedAmount("250");
                      setSampleSale("1000");
                      setSampleProfit("250");
                    }}
                  >
                    اختبار صمام الحماية (1,000 / 250 / 250)
                  </Button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label htmlFor="sim-sale" className="text-xs">
                      مثال صافي فاتورة
                    </Label>
                    <MoneyInput
                      id="sim-sale"
                      value={sampleSale}
                      onChange={setSampleSale}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sim-profit" className="text-xs">
                      مثال ربح الفاتورة
                    </Label>
                    <MoneyInput
                      id="sim-profit"
                      value={sampleProfit}
                      onChange={setSampleProfit}
                      allowNegative
                    />
                  </div>
                </div>

                {sampleEv && (
                  <div className="rounded-md bg-muted/60 p-2.5 text-xs space-y-1">
                    <div className="flex justify-between">
                      <span>يخرج للصدقة:</span>
                      <strong className="tabular-nums">
                        {fmtAr(sampleEv.allocatedAmount)} (
                        {sampleEv.sadaqahShareOfProfitPct}%)
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span>المتبقي الصافي للشركة:</span>
                      <strong className="tabular-nums text-money-positive">
                        {fmtAr(sampleEv.companyRetainedProfit)} (
                        {sampleEv.companyShareOfProfitPct}%)
                      </strong>
                    </div>
                    <p className="text-muted-foreground pt-1">
                      {sampleEv.reasonAr}
                    </p>
                  </div>
                )}

                {sim && (
                  <div className="border-t pt-2 text-xs text-muted-foreground flex flex-wrap justify-between gap-2">
                    <span>
                      أثر {formatSadaqahMonthAr(month)}: {sim.qualifyingInvoices}{" "}
                      مؤهلة / {sim.protectedZeroInvoices} محمية بالربح
                    </span>
                    <strong className="text-foreground tabular-nums">
                      المتوقع: {fmtAr(sim.estimatedMonthlySadaqah)}
                    </strong>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          <div className="border-t bg-background px-5 py-3 flex items-center justify-end gap-2 shrink-0">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              {ACTION_LABELS.cancel}
            </Button>
            <SubmitButton
              pending={saveMutation.isPending}
              pendingText={ACTION_LABELS.saving}
            >
              {ACTION_LABELS.saveChanges} (Ctrl+S)
            </SubmitButton>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  );
}
