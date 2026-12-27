import React from "react";
import type { WorkflowStation } from "@shared/deliveryWorkflow";
import {
  ArrowLeftRight,
  Ban,
  FilePenLine,
  HandCoins,
  PackageCheck,
  ReceiptText,
  RefreshCcw,
  ScanBarcode,
  Truck,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  WORKFLOW_MODES,
  workflowModeDefinition,
  workflowModeForSection,
  type WorkflowMode,
} from "./workflowModes";

export interface WorkflowModeNavigationProps {
  activeSection: WorkflowStation;
  activeCollectAction?: string | null;
  disabled?: boolean;
  disabledReason?: string;
  nextStep?: string;
  onModeChange(mode: WorkflowMode): void;
  onSectionChange(section: WorkflowStation): void;
  onCollectActionChange?(action: string | null): void;
}

const MODE_ICONS = {
  assignment: Truck,
  money: HandCoins,
  returns: PackageCheck,
} as const;

const MODE_TAB_ACTIVE_CLS: Record<WorkflowMode, string> = {
  assignment:
    "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-primary shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]",
  money:
    "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-[var(--sem-pos)] shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]",
  returns:
    "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-[var(--sem-warn)] shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]",
};

const MODE_ACTION_ACTIVE_CLS: Record<WorkflowMode, string> = {
  assignment:
    "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-primary shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]",
  money:
    "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-[var(--sem-pos)] shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]",
  returns:
    "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-[var(--sem-warn)] shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]",
};

const OPERATION_ICONS = {
  dispatch: ScanBarcode,
  cancelAssignment: Ban,
  edit: FilePenLine,
  collect: HandCoins,
  return: RefreshCcw,
  aftercare: PackageCheck,
} as const;

const COLLECT_SUB_ACTIONS = [
  {
    action: "charges",
    label: "قبض أجر أو سداد مستفيد",
    tooltip: "قبض رسوم تنفيذ أو سداد مستحقات طرف خارجي",
    Icon: ReceiptText,
  },
  {
    action: "refunds",
    label: "استرداد وأمانات زائدة",
    tooltip: "رد أمانات أجرة التوصيل الزائدة أو المستحقة بعد الرجوع",
    Icon: ArrowLeftRight,
  },
] as const;

export function WorkflowModeNavigation({
  activeSection,
  activeCollectAction = null,
  disabled = false,
  disabledReason = "انتظر اكتمال العملية الجارية قبل تغيير المحطة.",
  nextStep = "أكمل العملية الحالية ثم اختر الإجراء التالي.",
  onModeChange,
  onSectionChange,
  onCollectActionChange,
}: WorkflowModeNavigationProps) {
  const activeMode = workflowModeForSection(activeSection);
  const currentMode = workflowModeDefinition(activeMode);
  const showCollectSubActions =
    activeSection === "collect" && typeof onCollectActionChange === "function";

  return (
    <div
      role="region"
      className="shrink-0 space-y-1.5 border-b border-border/80 bg-card/88 px-2.5 py-2 backdrop-blur-xl"
      aria-label="أوضاع سير عمل التوصيل"
    >
      <div
        className="flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        role="tablist"
        aria-label="المحطات الرئيسية"
      >
        {WORKFLOW_MODES.map((mode) => {
          const Icon = MODE_ICONS[mode.key];
          const selected = activeMode === mode.key;
          return (
            <button
              key={mode.key}
              id={`workflow-mode-${mode.key}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls="workflow-active-panel"
              disabled={disabled}
              title={disabled ? `${disabledReason} ${nextStep}` : mode.tooltip}
              onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
              onClick={() => {
                if (!selected) onModeChange(mode.key);
              }}
              className={cn(
                "flex min-h-10 flex-1 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-transparent px-3 py-1.5 text-sm font-extrabold transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)] disabled:cursor-not-allowed disabled:opacity-55",
                selected
                  ? MODE_TAB_ACTIVE_CLS[mode.key]
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon aria-hidden className="size-4" />
              <span>{mode.label}</span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="shrink-0 whitespace-nowrap ps-1 text-xs font-bold text-muted-foreground">
          الإجراء:
        </span>
        <div
          className="inline-flex min-h-9 max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
          aria-label="إجراءات المحطة المختارة"
        >
          {currentMode.operations.map((operation) => {
            const Icon = OPERATION_ICONS[operation.section];
            const selected =
              activeSection === operation.section &&
              (!showCollectSubActions || !activeCollectAction);
            return (
              <button
                key={operation.section}
                id={`workflow-tab-${operation.section}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="workflow-active-panel"
                disabled={disabled}
                title={
                  disabled ? `${disabledReason} ${nextStep}` : operation.tooltip
                }
                onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
                onClick={() => {
                  if (
                    operation.section === "collect" &&
                    showCollectSubActions &&
                    activeCollectAction
                  ) {
                    onCollectActionChange(null);
                    return;
                  }
                  onSectionChange(operation.section);
                }}
                className={cn(
                  "inline-flex min-h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1 text-xs font-bold transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)] disabled:cursor-not-allowed disabled:opacity-55",
                  selected
                    ? MODE_ACTION_ACTIVE_CLS[activeMode]
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon aria-hidden className="size-3.5" />
                {operation.label}
              </button>
            );
          })}
          {showCollectSubActions &&
            COLLECT_SUB_ACTIONS.map((sub) => {
              const SubIcon = sub.Icon;
              const selected = activeCollectAction === sub.action;
              return (
                <button
                  key={sub.action}
                  id={`workflow-tab-collect-${sub.action}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls="workflow-active-panel"
                  disabled={disabled}
                  title={disabled ? `${disabledReason} ${nextStep}` : sub.tooltip}
                  onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
                  onClick={() => onCollectActionChange(sub.action)}
                  className={cn(
                    "inline-flex min-h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1 text-xs font-bold transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)] disabled:cursor-not-allowed disabled:opacity-55",
                    selected
                      ? MODE_ACTION_ACTIVE_CLS[activeMode]
                      : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  <SubIcon aria-hidden className="size-3.5" />
                  {sub.label}
                </button>
              );
            })}
        </div>
        {disabled && (
          <p className="basis-full text-xs text-destructive" role="status">
            {disabledReason} <span className="font-bold">الخطوة التالية:</span>{" "}
            {nextStep}
          </p>
        )}
      </div>
    </div>
  );
}
