import React from "react";
import { UserCheck } from "lucide-react";
import { Label } from "@/components/ui/label";
import { trpc } from "@/lib/trpc";

export interface UnlinkedHrEmployeeOption {
  id: number;
  fullName: string;
  phone: string;
  position: string;
  hireDate: string;
  branchId: number | null;
}

export interface UserEmployeeLinkFieldProps {
  value: number | null;
  includeEmployeeId?: number | null;
  linkedEmployeeName?: string | null;
  onSelectEmployee: (employee: UnlinkedHrEmployeeOption | null) => void;
  disabled?: boolean;
}

const selectCls =
  "h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export function UserEmployeeLinkField({
  value,
  includeEmployeeId = null,
  linkedEmployeeName,
  onSelectEmployee,
  disabled = false,
}: UserEmployeeLinkFieldProps) {
  const listQuery = trpc.users.unlinkedEmployees.useQuery(
    { includeEmployeeId },
    { staleTime: 20_000 },
  );

  const options: UnlinkedHrEmployeeOption[] = listQuery.data ?? [];

  return (
    <div dir="rtl" className="space-y-1.5" data-testid="user-employee-link-field">
      <Label htmlFor="acc-link-employee" className="inline-flex items-center gap-1.5">
        <UserCheck aria-hidden strokeWidth={1.75} className="size-3.5 text-primary" />
        <span>ربط بملف موظف قائم في الموارد البشرية (اختياري)</span>
      </Label>
      <select
        id="acc-link-employee"
        className={selectCls}
        disabled={disabled || listQuery.isLoading}
        value={value ?? ""}
        onChange={(e) => {
          const raw = e.target.value;
          if (!raw) {
            onSelectEmployee(null);
            return;
          }
          const id = Number(raw);
          const found = options.find((emp) => emp.id === id) ?? null;
          onSelectEmployee(found);
        }}
      >
        <option value="">بلا ربط حالياً (حساب دخول مستقل)</option>
        {value != null &&
          !options.some((emp) => emp.id === value) &&
          linkedEmployeeName && (
            <option value={value}>{linkedEmployeeName} (مرتبط حالياً)</option>
          )}
        {options.map((emp) => (
          <option key={emp.id} value={emp.id}>
            {emp.fullName}
            {emp.position ? ` (${emp.position})` : ""}
          </option>
        ))}
      </select>
      <p className="text-[11px] text-muted-foreground">
        يربط حساب الدخول بملف الموظف في الموارد البشرية لاحتساب العمولات والسلف وبصمة الحضور تلقائياً دون إنشاء سجل مكرر.
      </p>
    </div>
  );
}
