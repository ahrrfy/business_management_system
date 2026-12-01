import { ADVANCE_WORKFLOW_STEPS, advanceWorkflowStepIndex } from "@shared/hr";
import { CheckCircle2 } from "lucide-react";

export function AdvanceWorkflowStepper({
  workflowStatus,
}: {
  workflowStatus: string;
}) {
  const currentStep = advanceWorkflowStepIndex(workflowStatus);
  if (currentStep === 0) return null;

  return (
    <div
      className="mt-1 flex flex-wrap items-center gap-1 text-[11px]"
      aria-label="مراحل دورة السلفة"
    >
      {ADVANCE_WORKFLOW_STEPS.map((s) => {
        const done = currentStep > s.step || (currentStep === 3 && s.step === 3);
        const active = currentStep === s.step && currentStep < 3;
        return (
          <span
            key={s.key}
            className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 ${
              done
                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : active
                  ? "bg-amber-500/15 font-medium text-amber-800 dark:text-amber-300"
                  : "bg-muted text-muted-foreground"
            }`}
          >
            {done && <CheckCircle2 className="size-3 shrink-0" aria-hidden />}
            {s.label}
          </span>
        );
      })}
    </div>
  );
}
