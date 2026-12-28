// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EmployeeAdvances from "@/pages/EmployeeAdvances";

const state = vi.hoisted(() => ({
  advancesListCalls: [] as Array<Record<string, unknown>>,
  me: { id: 7, role: "manager", isOwner: false },
  rows: [
    {
      rowKey: "request:201",
      id: 201,
      requestId: 201,
      employeeId: 5,
      employeeName: "علي حامد",
      branchId: 1,
      amount: "50000.00",
      remaining: "0.00",
      monthlyDeduction: "50000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: "2026-12",
      status: "PENDING_APPROVAL",
      workflowStatus: "PENDING",
      financiallyDisbursed: false,
      receiptId: null,
      note: "طلب ذاتي",
      createdBy: 7,
      grantedAt: "2026-12-01T10:00:00Z",
      voucherNumber: null,
    },
    {
      rowKey: "request:202",
      id: 202,
      requestId: 202,
      employeeId: 32,
      employeeName: "سيف علي",
      branchId: 1,
      amount: "10000.00",
      remaining: "0.00",
      monthlyDeduction: "10000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: "2026-12",
      status: "PENDING_APPROVAL",
      workflowStatus: "PENDING",
      financiallyDisbursed: false,
      receiptId: null,
      note: "طلب من زميل",
      createdBy: 99,
      grantedAt: "2026-12-01T10:00:00Z",
      voucherNumber: null,
    },
  ],
}));

vi.mock("@/lib/catalogPeopleOperationAccess", () => ({
  useCatalogPeopleOperationAccess: () => ({ can: () => true }),
}));
vi.mock("@shared/permissions", () => ({ moduleAccessAllowed: () => true }));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      payroll: { advancesList: { invalidate: vi.fn() } },
      hrEnterprise: { loans: { listExpired: { invalidate: vi.fn() } } },
    }),
    auth: { me: { useQuery: () => ({ data: state.me }) } },
    employees: {
      formOptions: { useQuery: () => ({ data: { managers: [] } }) },
      list: { useQuery: () => ({ data: { rows: [] } }) },
    },
    branches: { list: { useQuery: () => ({ data: [] }) } },
    payroll: {
      advancesList: {
        useQuery: (input: Record<string, unknown>) => {
          state.advancesListCalls.push(input);
          return {
            data: state.rows,
            isLoading: false,
            isFetching: false,
            isError: false,
            refetch: vi.fn(),
          };
        },
      },
      advanceBalance: { useQuery: () => ({ data: undefined }) },
      advanceGrant: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      advanceCancel: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      advanceWaiveShortage: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
    hrEnterprise: {
      loans: {
        cancel: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        review: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        disburse: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        listExpired: { useQuery: () => ({ data: [] }) },
        resolveExpired: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      },
    },
  },
}));
vi.mock("@/components/ui/AppSelect", () => ({
  AppSelect: ({
    children,
    onValueChange,
    ...props
  }: React.ComponentProps<"select"> & { onValueChange: (value: string) => void }) => (
    <select {...props} onChange={(e) => onValueChange(e.target.value)}>
      {children}
    </select>
  ),
}));
vi.mock("@/components/data-table/DataTable", () => ({
  DataTable: ({
    data,
    columns,
  }: {
    data: Array<Record<string, unknown>>;
    columns: Array<{ id?: string; cell?: (ctx: { row: { original: Record<string, unknown> } }) => React.ReactNode }>;
  }) => {
    const actionsCol = columns.find((c) => c.id === "actions");
    return (
      <div>
        {data.map((row) => (
          <div key={String(row.rowKey)} data-testid={`row-${row.id}`}>
            {actionsCol?.cell?.({ row: { original: row } })}
          </div>
        ))}
      </div>
    );
  },
}));
vi.mock("@/components/hr/EmployeeAdvanceRepaymentPanel", () => ({
  EmployeeAdvanceRepaymentPanel: () => null,
}));
vi.mock("@/components/list", () => ({
  ListToolbar: ({ filters }: { filters?: React.ReactNode }) => <div>{filters}</div>,
  FilterField: ({ children, label }: { children?: React.ReactNode; label: string }) => (
    <label>
      <span>{label}</span>
      {children}
    </label>
  ),
}));
vi.mock("@/components/ui/dialog", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    Dialog: () => null,
    DialogContent: Pass,
    DialogDescription: Pass,
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
    useDialogComposition: () => ({
      isComposing: () => false,
      setComposing: vi.fn(),
      justEndedComposing: () => false,
      markCompositionEnd: vi.fn(),
    }),
  };
});
vi.mock("@/components/hr/PendingAdvanceRequestsQueue", () => ({
  PendingAdvanceRequestsQueue: () => null,
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe("EmployeeAdvances M1 filters & Maker-Checker visibility", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    state.advancesListCalls = [];
    state.me = { id: 7, role: "manager", isOwner: false };
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("queries EXPIRED without current-month period restriction and hides self-approval for non-owners", async () => {
    await act(async () => root.render(<EmployeeAdvances />));

    // Row 201 (createdBy === 7) hides موافقة/رفض for non-owner #7; Row 202 (createdBy === 99) shows them
    const row201Text = host.querySelector('[data-testid="row-201"]')?.textContent ?? "";
    const row202Text = host.querySelector('[data-testid="row-202"]')?.textContent ?? "";
    expect(row201Text).not.toContain("موافقة");
    expect(row201Text).not.toContain("رفض");
    expect(row202Text).toContain("موافقة");
    expect(row202Text).toContain("رفض");

    const statusSelect = host.querySelector<HTMLSelectElement>(
      'select[aria-label="حالة السلفة"]',
    )!;
    const monthInput = host.querySelector<HTMLInputElement>(
      'input[aria-label="شهر السلف"]',
    )!;
    expect(monthInput.disabled).toBe(false);

    await act(async () => {
      statusSelect.value = "EXPIRED";
      statusSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(monthInput.disabled).toBe(true);
    const lastCall = state.advancesListCalls[state.advancesListCalls.length - 1];
    expect(lastCall.status).toBe("EXPIRED");
    expect(lastCall.period).toBeUndefined();
  });
});
