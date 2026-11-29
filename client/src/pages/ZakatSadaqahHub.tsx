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
import { canSeeGate } from "@/lib/navVisibility";
import { trpc } from "@/lib/trpc";
import type { OperationPolicy } from "@shared/operationPermissions";
import type { PermissionMap, RoleKey } from "@shared/permissions";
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
  const overviewQuery = trpc.zakatSadaqah.overview.useQuery(
    { month },
    {
      placeholderData: (prev) => prev,
      staleTime: 15_000,
    },
  );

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

  const role = (
    meQuery.data?.isOwner ? "admin" : meQuery.data?.role
  ) as RoleKey | undefined;
  const override = (
    meQuery.data?.isOwner ? null : (meQuery.data?.permissionsOverride ?? null)
  ) as PermissionMap | null;
  const operationPolicy =
    !meQuery.data?.isOwner &&
    (meQuery.data as { operationPolicyEnabled?: boolean } | undefined)
      ?.operationPolicyEnabled
      ? (
          meQuery.data as
            | { resolvedOperationPolicy?: OperationPolicy }
            | undefined
        )?.resolvedOperationPolicy ?? null
      : null;

  const canEditRule = useMemo(
    () =>
      Boolean(role) &&
      canSeeGate(
        {
          operations: ["zakatSadaqah.upsertRule"],
          roles: ["manager", "accountant"],
          module: "treasury",
          level: "FULL",
        },
        role,
        override,
        operationPolicy,
      ),
    [role, override, operationPolicy],
  );

  const canPrepareRun = useMemo(
    () =>
      Boolean(role) &&
      canSeeGate(
        {
          operations: ["zakatSadaqah.prepareRun"],
          roles: ["manager", "accountant"],
          module: "treasury",
          level: "FULL",
        },
        role,
        override,
        operationPolicy,
      ),
    [role, override, operationPolicy],
  );

  const canApproveRun = useMemo(
    () =>
      Boolean(role) &&
      canSeeGate(
        {
          operations: ["zakatSadaqah.approveRun"],
          roles: ["manager", "accountant"],
          module: "treasury",
          level: "FULL",
        },
        role,
        override,
        operationPolicy,
      ),
    [role, override, operationPolicy],
  );

  const canDisburseRun = useMemo(
    () =>
      Boolean(role) &&
      (hasCompanyWideAccess || meQuery.data?.branchId != null) &&
      canSeeGate(
        {
          operations: ["zakatSadaqah.disburseRun"],
          roles: ["manager", "accountant"],
          module: "treasury",
          level: "FULL",
        },
        role,
        override,
        operationPolicy,
      ),
    [role, override, operationPolicy, hasCompanyWideAccess, meQuery.data?.branchId],
  );

  const canSaveZakatDraft = useMemo(
    () =>
      hasCompanyWideAccess &&
      Boolean(role) &&
      canSeeGate(
        {
          operations: ["zakatSadaqah.saveZakatDraft"],
          roles: ["manager", "accountant"],
          module: "treasury",
          level: "FULL",
        },
        role,
        override,
        operationPolicy,
      ),
    [hasCompanyWideAccess, role, override, operationPolicy],
  );

  const canApproveZakat = useMemo(
    () =>
      hasCompanyWideAccess &&
      Boolean(role) &&
      canSeeGate(
        {
          operations: ["zakatSadaqah.approveAssessment"],
          roles: ["manager", "accountant"],
          module: "treasury",
          level: "FULL",
        },
        role,
        override,
        operationPolicy,
      ),
    [hasCompanyWideAccess, role, override, operationPolicy],
  );

  const canDisburseZakat = useMemo(
    () =>
      hasCompanyWideAccess &&
      Boolean(role) &&
      canSeeGate(
        {
          operations: ["zakatSadaqah.disburseZakat"],
          roles: ["manager", "accountant"],
          module: "treasury",
          level: "FULL",
        },
        role,
        override,
        operationPolicy,
      ),
    [hasCompanyWideAccess, role, override, operationPolicy],
  );

  const canManageBeneficiaries = useMemo(
    () =>
      Boolean(role) &&
      canSeeGate(
        {
          operations: ["zakatSadaqah.upsertBeneficiary"],
          roles: ["manager", "accountant"],
          module: "treasury",
          level: "FULL",
        },
        role,
        override,
        operationPolicy,
      ),
    [role, override, operationPolicy],
  );

  const canUpgradeStatutory = useMemo(
    () =>
      hasCompanyWideAccess &&
      Boolean(role) &&
      canSeeGate(
        {
          operations: ["zakatSadaqah.upgradeStatutoryProfile"],
          roles: ["manager", "accountant"],
          module: "treasury",
          level: "FULL",
        },
        role,
        override,
        operationPolicy,
      ),
    [hasCompanyWideAccess, role, override, operationPolicy],
  );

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

  if (overviewQuery.isLoading && !overviewQuery.data) {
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

  const showQuickDisburse =
    canDisburseRun && D(overviewQuery.data.sadaqahKpi.monthNetPayable).gt(0);

  return (
    <div className="space-y-4">
      <PageHeader
        title={ZAKAT_SADAQAH_UI_TERMS.HUB_TITLE.prose}
        description={ZAKAT_SADAQAH_UI_TERMS.HUB_TITLE.tooltip}
        icon={<HeartHandshake className="size-5 text-primary" />}
        actions={
          canEditRule || showQuickDisburse ? (
            <div className="flex flex-wrap items-center gap-2">
              {canEditRule && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setRuleSheetOpen(true)}
                >
                  <Settings2 className="size-4 me-1.5" />
                  ضبط قاعدة الصدقة
                </Button>
              )}
              {showQuickDisburse && (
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
        canEditRule={canEditRule}
        canDisburseSadaqah={canDisburseRun}
        showZakatCard={hasCompanyWideAccess}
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
          activeScopeBranchId={
            !hasCompanyWideAccess ? (meQuery.data?.branchId ?? null) : null
          }
          canPrepareRun={canPrepareRun}
          canApproveRun={canApproveRun}
          canDisburseRun={canDisburseRun}
          onRequestDisburse={setDisburseTarget}
        />
      )}

      {effectiveTab === "zakat" && hasCompanyWideAccess && (
        <ZakatAnnualWorksheetView
          canSaveDraft={canSaveZakatDraft}
          canApprove={canApproveZakat}
          canDisburse={canDisburseZakat}
          onRequestDisburse={setDisburseTarget}
        />
      )}

      {effectiveTab === "ledger" && (
        <BeneficiariesAndLedgerView
          canManageBeneficiaries={canManageBeneficiaries}
        />
      )}

      <SadaqahRuleSheet
        open={ruleSheetOpen}
        onOpenChange={setRuleSheetOpen}
        month={month}
        lockedBranchId={
          !hasCompanyWideAccess ? (meQuery.data?.branchId ?? null) : null
        }
        canUpgradeStatutory={canUpgradeStatutory}
      />

      <DisburseCharityDialog
        target={disburseTarget}
        onClose={() => setDisburseTarget(null)}
      />
    </div>
  );
}
