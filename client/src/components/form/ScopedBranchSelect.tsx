import * as React from "react";
import { AppSelect } from "@/components/ui/AppSelect";

export interface BranchOption {
  id: number;
  name: string;
}

export interface BranchScopedActor {
  role?: string | null;
  isOwner?: boolean | null;
  branchId?: number | null;
}

/** المالك والمدير العام وحدهما يعبران الفروع؛ مدير الفرع وموظفو الفرع مقيدون بفرعهم الفعلي. */
export function canUserCrossBranches(
  user: BranchScopedActor | null | undefined,
): boolean {
  return Boolean(user && (user.isOwner === true || user.role === "admin"));
}

/** يعيد معرف الفرع الفعلي للتقارير والفلاتر وترويسات الطباعة والتصدير دون إيهام بـ«كل الفروع». */
export function resolveScopedBranchFilter(
  user: BranchScopedActor | null | undefined,
  selectedBranchId: number | string | null | undefined,
): number | undefined {
  if (!canUserCrossBranches(user)) {
    return user?.branchId != null && Number(user.branchId) > 0
      ? Number(user.branchId)
      : undefined;
  }
  if (
    selectedBranchId == null ||
    selectedBranchId === "" ||
    selectedBranchId === "all" ||
    selectedBranchId === "ALL" ||
    Number(selectedBranchId) <= 0
  ) {
    return undefined;
  }
  return Number(selectedBranchId);
}

/** يعيد اسم الفرع الصادق لترويسات الطباعة والتصدير (لا يعرض «الكل» لمستخدم مقيد بفرع). */
export function resolveScopedBranchLabel(
  user: BranchScopedActor | null | undefined,
  branches: readonly BranchOption[] | undefined,
  selectedBranchId: number | string | null | undefined,
  allLabel = "كل الفروع",
): string {
  const effectiveId = resolveScopedBranchFilter(user, selectedBranchId);
  if (effectiveId != null) {
    return (
      branches?.find((b) => Number(b.id) === effectiveId)?.name ??
      `فرع #${effectiveId}`
    );
  }
  return canUserCrossBranches(user) ? allLabel : "الفرع المخصص";
}

export interface ScopedBranchSelectProps {
  id?: string;
  user: BranchScopedActor | null | undefined;
  branches: readonly BranchOption[] | undefined;
  value: string;
  onValueChange: (value: string) => void;
  allowAllOption?: boolean;
  allOptionValue?: string;
  allOptionLabel?: string;
  className?: string;
  ariaLabel?: string;
}

export function ScopedBranchSelect({
  id,
  user,
  branches = [],
  value,
  onValueChange,
  allowAllOption = true,
  allOptionValue = "",
  allOptionLabel = "كل الفروع",
  className,
  ariaLabel = "الفرع",
}: ScopedBranchSelectProps) {
  const cross = canUserCrossBranches(user);
  const ownBranchId =
    user?.branchId != null && Number(user.branchId) > 0
      ? String(user.branchId)
      : "";

  if (!cross) {
    const ownBranch = branches.find((b) => String(b.id) === ownBranchId);
    return (
      <AppSelect
        id={id}
        aria-label={ariaLabel}
        value={ownBranchId}
        onValueChange={() => undefined}
        disabled
        className={className}
      >
        <option value={ownBranchId}>
          {ownBranch?.name ?? (ownBranchId ? `فرع #${ownBranchId}` : "بلا فرع مسند")}
        </option>
      </AppSelect>
    );
  }

  return (
    <AppSelect
      id={id}
      aria-label={ariaLabel}
      value={value}
      onValueChange={onValueChange}
      className={className}
    >
      {allowAllOption && <option value={allOptionValue}>{allOptionLabel}</option>}
      {branches.map((b) => (
        <option key={b.id} value={String(b.id)}>
          {b.name}
        </option>
      ))}
    </AppSelect>
  );
}
