import { useMemo, useState } from "react";
import { useLocation, useSearch } from "wouter";
import { HeartHandshake } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState, LoadingState } from "@/components/PageState";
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
import { cn } from "@/lib/utils";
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

  function openQuickZakatDisburse() {
    const ov = overviewQuery.data;
    if (!ov) return;
    if (
      !ov.zakatKpi.latestAssessmentId ||
      !ov.zakatKpi.latestAssessmentNumber ||
      !D(ov.zakatKpi.remainingZakatUnpaid).gt(0)
    ) {
      return;
    }
    setDisburseTarget({
      kind: "ZAKAT_ASSESSMENT",
      assessmentId: ov.zakatKpi.latestAssessmentId,
      assessmentNumber: ov.zakatKpi.latestAssessmentNumber,
      suggestedAmount: ov.zakatKpi.remainingZakatUnpaid,
      title: `صرف شهادة الزكاة ${ov.zakatKpi.latestAssessmentNumber}`,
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

  return (
    <div className="space-y-2.5">
      <PageHeader
        title={ZAKAT_SADAQAH_UI_TERMS.HUB_TITLE.prose}
        description="متابعة صندوق الصدقة الشهري واحتساب الزكاة السنوية وتوثيق سندات الصرف."
        icon={<HeartHandshake className="size-5 text-primary" />}
      />

      <ExecutiveCharityCockpit
        data={overviewQuery.data}
        activeTab={effectiveTab}
        canEditRule={canEditRule}
        canDisburseSadaqah={canDisburseRun}
        canDisburseZakat={canDisburseZakat}
        showZakatCard={hasCompanyWideAccess}
        onOpenRuleSheet={() => setRuleSheetOpen(true)}
        onDisburseSadaqah={openQuickMonthDisburse}
        onDisburseZakat={openQuickZakatDisburse}
        onSwitchTab={setTab}
      />

      <div
        role="tablist"
        aria-label="أقسام منظومة الزكاة والصدقة"
        onKeyDown={(e) => {
          const idx = visibleTabs.findIndex((t) => t.key === effectiveTab);
          if (idx < 0 || visibleTabs.length === 0) return;
          const nextIdx =
            e.key === "ArrowLeft"
              ? (idx + 1) % visibleTabs.length
              : e.key === "ArrowRight"
                ? (idx - 1 + visibleTabs.length) % visibleTabs.length
                : e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? visibleTabs.length - 1
                    : -1;
          if (nextIdx >= 0) {
            e.preventDefault();
            setTab(visibleTabs[nextIdx].key);
            const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
            btns[nextIdx]?.focus();
          }
        }}
        className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {visibleTabs.map((t) => {
          const isSelected = effectiveTab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              tabIndex={isSelected ? 0 : -1}
              aria-selected={isSelected}
              onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
              onClick={() => setTab(t.key)}
              className={cn(
                "inline-flex min-h-8 shrink-0 items-center rounded-lg border border-transparent px-3 text-xs font-bold whitespace-nowrap transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)]",
                isSelected
                  ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                  : "text-muted-foreground hover:text-foreground",
              )}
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
          isOwner={meQuery.data?.isOwner === true}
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
