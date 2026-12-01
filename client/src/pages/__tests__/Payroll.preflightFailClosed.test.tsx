// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Payroll from "@/pages/Payroll";

const mocks = vi.hoisted(() => ({
  approveMutate: vi.fn(),
  confirmResult: true,
  preflight: {
    data: {
      period: "2026-11",
      pendingLoanRequests: [] as unknown[],
      pendingAdvanceReceipts: [] as unknown[],
      pendingTerminations: [] as Array<{
        terminationId: number;
        employeeId: number;
        employeeName: string;
        lastDay: string;
      }>,
      zeroAttendanceExemptEmployees: [] as Array<{
        employeeId: number;
        employeeName: string;
        scheduledHours: string;
        absentDays: number;
      }>,
      hasBlockers: false,
    } as {
      period: string;
      pendingLoanRequests: unknown[];
      pendingAdvanceReceipts: unknown[];
      pendingTerminations: Array<{
        terminationId: number;
        employeeId: number;
        employeeName: string;
        lastDay: string;
      }>;
      zeroAttendanceExemptEmployees: Array<{
        employeeId: number;
        employeeName: string;
        scheduledHours: string;
        absentDays: number;
      }>;
      terminatedInDraftEmployees?: Array<{
        employeeId: number;
        employeeName: string;
        terminationDate: string | null;
      }>;
      hasBlockers: boolean;
    },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      payroll: {
        list: { invalidate: vi.fn() },
        get: { invalidate: vi.fn() },
        preflightReadiness: { invalidate: vi.fn() },
        commissionReadiness: { invalidate: vi.fn() },
      },
    }),
    auth: {
      me: { useQuery: () => ({ data: { id: 1, isOwner: true, role: "admin" } }) },
    },
    payroll: {
      list: {
        useQuery: () => ({
          data: [{ id: 10, period: "2026-11", status: "draft", employeeCount: 1 }],
        }),
      },
      get: {
        useQuery: () => ({
          data: {
            id: 10,
            period: "2026-11",
            status: "draft",
            revisionNo: 0,
            employeeCount: 1,
            items: [
              {
                id: 1,
                employeeId: 5,
                employeeName: "علي حامد",
                payType: "monthly",
                baseSalary: "900000.00",
                allowances: "0.00",
                overtime: "0.00",
                deductions: "0.00",
                net: "900000.00",
                hoursWorked: "0",
                note: null,
                status: "draft",
              },
            ],
            obligations: [],
            employeePaymentSnapshots: [],
          },
        }),
      },
      commissionReadiness: {
        useQuery: () => ({
          data: {
            ready: true,
            status: "none",
            digitalPayoutHold: false,
            capturedPayrollRunId: null,
            eligibleEmployeeCount: 0,
            pendingCompanyRequest: null,
            runCreatedBy: null,
          },
        }),
      },
      preflightReadiness: { useQuery: () => mocks.preflight },
      generate: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      approve: { useMutation: () => ({ mutate: mocks.approveMutate, isPending: false }) },
      cancel: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      updateItem: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      legalSettings: { useQuery: () => ({ data: undefined }) },
    },
    employees: { list: { useQuery: () => ({ data: { rows: [] } }) } },
    branches: { list: { useQuery: () => ({ data: [] }) } },
  },
}));

vi.mock("@/components/PageHeader", () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("@/components/data-table/DataTable", () => ({ DataTable: () => null }));
vi.mock("@/components/hr/PayrollAccrualOperations", () => ({
  PayrollAccrualOperations: () => null,
  PayrollRemittanceRequestPanel: () => null,
}));
vi.mock("@/components/hr/PayrollPaymentDialog", () => ({
  PayrollPaymentDialog: () => null,
}));
vi.mock("@/components/hr/PayrollHistoricalResolutionBar", () => ({
  PayrollHistoricalResolutionBar: () => null,
}));
vi.mock("@/components/payroll/BiometricReadinessBanner", () => ({
  BiometricReadinessBanner: () => null,
}));
vi.mock("@/components/payroll/HistoricalAttendanceAttestation", () => ({
  HistoricalAttendanceAttestation: () => null,
}));
vi.mock("@/lib/confirm", () => ({
  confirm: vi.fn(async () => mocks.confirmResult),
  confirmDelete: vi.fn(async () => true),
}));
vi.mock("@/components/payroll/PayrollPreflightBanner", () => ({
  PayrollPreflightBanner: ({
    onToggleZeroAttendanceEmployee,
    confirmedZeroAttendanceEmployeeIds,
  }: {
    onToggleZeroAttendanceEmployee?: (employeeId: number, checked: boolean) => void;
    confirmedZeroAttendanceEmployeeIds?: number[];
  }) => (
    <div data-testid="preflight-banner">
      {mocks.preflight.data?.zeroAttendanceExemptEmployees?.map((e) => (
        <button
          key={e.employeeId}
          type="button"
          data-testid={`toggle-exempt-${e.employeeId}`}
          data-checked={String(Boolean(confirmedZeroAttendanceEmployeeIds?.includes(e.employeeId)))}
          onClick={() =>
            onToggleZeroAttendanceEmployee?.(
              e.employeeId,
              !confirmedZeroAttendanceEmployeeIds?.includes(e.employeeId),
            )
          }
        >
          تأكيد {e.employeeId}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("@/components/ui/AppSelect", () => ({
  AppSelect: ({ children }: { children?: React.ReactNode }) => <select>{children}</select>,
}));
vi.mock("@/components/ui/dialog", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    Dialog: () => null,
    DialogContent: Pass,
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
  };
});
vi.mock("wouter", () => ({
  Link: ({ children, href }: { children?: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

function findApproveButton(host: HTMLElement): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("اعتماد الاستحقاق"),
  );
}

describe("Payroll preflight fail-closed button gating", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    mocks.preflight = {
      data: {
        period: "2026-11",
        pendingLoanRequests: [],
        pendingAdvanceReceipts: [],
        pendingTerminations: [],
        zeroAttendanceExemptEmployees: [],
        hasBlockers: false,
      },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("disables اعتماد الاستحقاق when preflightReadiness is loading or in error state", async () => {
    mocks.preflight = {
      data: undefined as unknown as typeof mocks.preflight.data,
      isLoading: true,
      isError: false,
      refetch: vi.fn(),
    };
    await act(async () => root.render(<Payroll />));
    expect(findApproveButton(host)?.hasAttribute("disabled")).toBe(true);

    mocks.preflight = {
      data: undefined as unknown as typeof mocks.preflight.data,
      isLoading: false,
      isError: true,
      refetch: vi.fn(),
    };
    await act(async () => root.render(<Payroll />));
    expect(findApproveButton(host)?.hasAttribute("disabled")).toBe(true);

    mocks.preflight = {
      data: {
        period: "2026-11",
        pendingLoanRequests: [],
        pendingAdvanceReceipts: [],
        pendingTerminations: [],
        zeroAttendanceExemptEmployees: [],
        hasBlockers: false,
      },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    };
    await act(async () => root.render(<Payroll />));
    expect(findApproveButton(host)?.hasAttribute("disabled")).toBe(false);
  });

  it("blocks approve when pendingTerminations exist and gates zeroAttendanceExempt behind confirmation checkbox", async () => {
    mocks.approveMutate.mockReset();
    mocks.preflight = {
      data: {
        period: "2026-11",
        pendingLoanRequests: [],
        pendingAdvanceReceipts: [],
        pendingTerminations: [
          {
            terminationId: 90,
            employeeId: 40,
            employeeName: "أحمد",
            lastDay: "2026-11-20",
          },
        ],
        zeroAttendanceExemptEmployees: [],
        hasBlockers: true,
      },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    };
    await act(async () => root.render(<Payroll />));
    expect(findApproveButton(host)?.hasAttribute("disabled")).toBe(true);

    mocks.preflight = {
      data: {
        period: "2026-11",
        pendingLoanRequests: [],
        pendingAdvanceReceipts: [],
        pendingTerminations: [],
        zeroAttendanceExemptEmployees: [
          {
            employeeId: 37,
            employeeName: "علي الباكستاني",
            scheduledHours: "208.00",
            absentDays: 26,
          },
        ],
        hasBlockers: true,
      },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    };
    await act(async () => root.render(<Payroll />));
    expect(findApproveButton(host)?.hasAttribute("disabled")).toBe(true);

    const toggleBtn = host.querySelector('[data-testid="toggle-exempt-37"]') as HTMLButtonElement | null;
    expect(toggleBtn).not.toBeNull();
    await act(async () => {
      toggleBtn!.click();
    });
    expect(findApproveButton(host)?.hasAttribute("disabled")).toBe(false);

    await act(async () => {
      findApproveButton(host)!.click();
    });
    expect(mocks.approveMutate).toHaveBeenCalledWith({
      id: 10,
      confirmedZeroAttendanceEmployeeIds: [37],
    });
  });

  it("blocks approve when terminatedInDraftEmployees exist in the draft run", async () => {
    mocks.preflight = {
      data: {
        period: "2026-11",
        pendingLoanRequests: [],
        pendingAdvanceReceipts: [],
        pendingTerminations: [],
        zeroAttendanceExemptEmployees: [],
        terminatedInDraftEmployees: [
          {
            employeeId: 37,
            employeeName: "علي الباكستاني",
            terminationDate: "2026-10-31",
          },
        ],
        hasBlockers: true,
      },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    };
    await act(async () => root.render(<Payroll />));
    const approveBtn = findApproveButton(host);
    expect(approveBtn?.hasAttribute("disabled")).toBe(true);
    expect(approveBtn?.getAttribute("title")).toContain("احذف المسودة");
  });
});
