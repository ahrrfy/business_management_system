import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { confirm } from "@/lib/confirm";

export interface WorkflowBranchBarProps {
  branchId: number | null | undefined;
  resetBlocked: boolean;
  inline?: boolean;
  branchContext: {
    canOverride: boolean;
    branches: ReadonlyArray<{ id: number; name: string }>;
    branchName: string | null;
    message: string | null;
    retry: () => void;
  };
  onBranchSelected: (branchId: number) => void;
}

export function WorkflowBranchBar({
  branchId,
  resetBlocked,
  inline = false,
  branchContext,
  onBranchSelected,
}: WorkflowBranchBarProps) {
  return (
    <div
      className={
        inline
          ? "flex flex-wrap items-center gap-1.5 text-xs"
          : "flex flex-wrap items-center gap-2 border-b bg-card px-3 py-2 text-sm"
      }
    >
      <span className={inline ? "font-semibold text-muted-foreground" : undefined}>فرع العمل:</span>
      {branchContext.canOverride ? (
        <AppSelect
          aria-label="فرع محطات سير العمل"
          value={branchId ? String(branchId) : ""}
          className={inline ? "h-8 w-40 text-xs font-bold" : "w-56"}
          disabled={resetBlocked}
          onValueChange={async (value) => {
            if (!value || Number(value) === branchId) return;
            const ok = await confirm({
              title: "تغيير فرع العمل",
              description:
                "ستفتح محطات الفرع المختار؛ مسودة الإسناد محفوظة لكل فرع. أكمل أو احفظ أي نموذج آخر قبل الانتقال.",
              confirmText: "تغيير الفرع",
            });
            if (!ok) return;
            onBranchSelected(Number(value));
          }}
        >
          <option value="">اختر الفرع</option>
          {branchContext.branches.map((branch) => (
            <option key={branch.id} value={branch.id}>
              {branch.name}
            </option>
          ))}
        </AppSelect>
      ) : (
        <strong>{branchContext.branchName ?? "لم يحدد فرع العمل"}</strong>
      )}
      {branchContext.message && (
        <span className="text-destructive">
          {branchContext.message}
          <Button
            type="button"
            variant="link"
            size="sm"
            onClick={branchContext.retry}
          >
            إعادة المحاولة
          </Button>
        </span>
      )}
      {!branchId && !branchContext.message && (
        <span className="text-destructive">
          اختر فرعاً مصرحاً به قبل تنفيذ أي إجراء؛ الفرع المطلوب غير متاح لهذه
          الجلسة.
        </span>
      )}
    </div>
  );
}
