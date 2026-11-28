import { useMemo, useState } from "react";
import { useLocation, useSearch } from "wouter";
import { HeartHandshake, Settings2 } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState, LoadingState } from "@/components/PageState";
import { Button } from "@/components/ui/button";
import { BeneficiariesAndLedgerView } from "@/components/zakatSadaqah/BeneficiariesAndLedgerView";
import {
  DisburseCharityDialog,
  type DisburseTarget,
} from "@/components/zakatSadaqah/DisburseCharityDialog";
import { ExecutiveCharityCockpit } from "@/components/zakatSadaqah/ExecutiveCharityCockpit";
import { SadaqahMonthlyPoolView } from "@/components/zakatSadaqah/SadaqahMonthlyPoolView";
import { SadaqahRuleSheet } from "@/components/zakatSadaqah/SadaqahRuleSheet";
import { ZakatAnnualWorksheetView } from "@/components/zakatSadaqah/ZakatAnnualWorksheetView";
import { D } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import { canCrossBranches } from "@shared/predicates";
import {
  SADAQAH_EFFECTIVE_START_MONTH,
  ZAKAT_SADAQAH_UI_TERMS,
} from "@shared/zakatSadaqahTerms";

type HubTabKey = "sadaqah" | "zakat" | "ledger";

const HUB_TABS: Array<{ key: HubTabKey; label: string; shortLabel: string }> = [
  {
    key: "sadaqah",
    label: "صندوق الصدقة الشهري",
    shortLabel: "صدقة الشهر",
  },
  {
    key: "zakat",
    label: "فريضة الزكاة السنوية",
    shortLabel: "زكاة الحول",
  },
  {
    key: "ledger",
    label: "المصارف وسندات الصرف",
    shortLabel: "المصارف",
  },
];

export default function ZakatSadaqahHub() {
  const [, navigate] = useLocation();
  const search = useSearch();
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const rawTab = params.get("tab");
  const activeTab: HubTabKey =
    rawTab === "zakat" || rawTab === "ledger" ? rawTab : "sadaqah";

  const currentYm = useMemo(() => {
    const ym = new Date().toISOString().slice(0, 7);
    return ym < SADAQAH_EFFECTIVE_START_MONTH
      ? SADAQAH_EFFECTIVE_START_MONTH
      : ym;
  }, []);
  const [month, setMonth] = useState(currentYm);
  const [ruleSheetOpen, setRuleSheetOpen] = useState(false);
  const [disburseTarget, setDisburseTarget] = useState<DisburseTarget | null>(
    null,
  );

  const meQuery = trpc.auth.me.useQuery();
  const overviewQuery = trpc.zakatSadaqah.overview.useQuery({ month });

  const hasCompanyWideAccess = useMemo(
    () => (meQuery.data ? canCrossBranches(meQuery.data) : false),
    [meQuery.data],
  );

  const visibleTabs = useMemo(
    () =>
      hasCompanyWideAccess
        ? HUB_TABS
        : HUB_TABS.filter((t) => t.key !== "zakat"),
    [hasCompanyWideAccess],
  );

  const effectiveTab: HubTabKey =
    activeTab === "zakat" && !hasCompanyWideAccess ? "sadaqah" : activeTab;

  const canManage = useMemo(() => {
    const role = meQuery.data?.role;
    return (
      meQuery.data?.isOwner === true ||
      role === "admin" ||
      role === "manager" ||
      role === "accountant"
    );
  }, [meQuery.data]);

  function setTab(next: HubTabKey) {
    const nextParams = new URLSearchParams(search);
    nextParams.set("tab", next);
    navigate(`/zakat-sadaqah?${nextParams.toString()}`, { replace: true });
  }

  function openQuickMonthDisburse() {
    const ov = overviewQuery.data;
    if (!ov) return;
    if (!D(ov.sadaqahKpi.monthNetPayable).gt(0)) return;
    setDisburseTarget({
      kind: "SADAQAH_RUN",
      month: ov.month,
      runId: ov.sadaqahKpi.currentRunId,
      suggestedAmount: ov.sadaqahKpi.monthNetPayable,
      title: `صرف صدقة شهر ${ov.month}`,
    });
  }

  if (overviewQuery.isLoading) {
    return <LoadingState />;
  }
  if (overviewQuery.isError || !overviewQuery.data) {
    return (
      <ErrorState
        message={overviewQuery.error?.message}
        onRetry={() => void overviewQuery.refetch()}
      />
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title={ZAKAT_SADAQAH_UI_TERMS.HUB_TITLE.prose}
        description={ZAKAT_SADAQAH_UI_TERMS.HUB_TITLE.tooltip}
        icon={<HeartHandshake className="size-5 text-primary" />}
        actions={
          canManage ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setRuleSheetOpen(true)}
              >
                <Settings2 className="size-4 me-1.5" />
                ضبط قاعدة الصدقة
              </Button>
              {D(overviewQuery.data.sadaqahKpi.monthNetPayable).gt(0) && (
                <Button size="sm" onClick={openQuickMonthDisburse}>
                  صرف صدقة الشهر
                </Button>
              )}
            </div>
          ) : undefined
        }
      />

      <ExecutiveCharityCockpit
        data={overviewQuery.data}
        canManage={canManage}
        onOpenRuleSheet={() => setRuleSheetOpen(true)}
        onDisburseSadaqah={openQuickMonthDisburse}
        onSwitchTab={setTab}
      />

      <div
        role="tablist"
        aria-label="أقسام منظومة الزكاة والصدقة"
        className="grid grid-cols-3 sm:flex sm:flex-wrap items-center gap-1.5 border-b pb-2"
      >
        {visibleTabs.map((t) => {
          const isSelected = effectiveTab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={isSelected}
              onClick={() => setTab(t.key)}
              className={`rounded-md px-2 sm:px-3.5 py-2 text-xs sm:text-sm font-bold text-center transition-colors ${
                isSelected
                  ? "bg-primary text-primary-foreground shadow-xs"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <span className="sm:hidden">{t.shortLabel}</span>
              <span className="hidden sm:inline">{t.label}</span>
            </button>
          );
        })}
      </div>

      {effectiveTab === "sadaqah" && (
        <SadaqahMonthlyPoolView
          month={month}
          onMonthChange={setMonth}
          canManage={canManage}
          onRequestDisburse={setDisburseTarget}
        />
      )}

      {effectiveTab === "zakat" && hasCompanyWideAccess && (
        <ZakatAnnualWorksheetView
          canManage={canManage}
          onRequestDisburse={setDisburseTarget}
        />
      )}

      {effectiveTab === "ledger" && (
        <BeneficiariesAndLedgerView canManage={canManage} />
      )}

      <SadaqahRuleSheet
        open={ruleSheetOpen}
        onOpenChange={setRuleSheetOpen}
        month={month}
      />

      <DisburseCharityDialog
        target={disburseTarget}
        onClose={() => setDisburseTarget(null)}
      />
    </div>
  );
}
