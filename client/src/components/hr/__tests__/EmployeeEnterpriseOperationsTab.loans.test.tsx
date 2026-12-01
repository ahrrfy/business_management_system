// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmployeeEnterpriseOperationsTab } from "../EmployeeEnterpriseOperationsTab";

const mocks = vi.hoisted(() => ({
  reviewMutate: vi.fn(),
  isOwner: true,
  currentUserId: 7,
}));

vi.mock("@/lib/catalogPeopleOperationAccess", () => ({
  useCatalogPeopleOperationAccess: () => ({ can: () => true }),
}));

vi.mock("@/lib/notify", () => ({ notify: { ok: vi.fn(), err: vi.fn() } }));
vi.mock("@/lib/confirm", () => ({ confirm: vi.fn(async () => true) }));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      payroll: {
        advancesList: { invalidate: vi.fn() },
        advanceBalance: { invalidate: vi.fn() },
      },
      hrEnterprise: {
        transfers: { list: { invalidate: vi.fn() } },
        spotBonuses: { list: { invalidate: vi.fn() } },
        loans: { listExpired: { invalidate: vi.fn() } },
      },
      employees: {
        get: { invalidate: vi.fn() },
        list: { invalidate: vi.fn() },
      },
    }),
    auth: {
      me: {
        useQuery: () => ({
          data: { id: mocks.currentUserId, isOwner: mocks.isOwner },
        }),
      },
    },
    branches: { list: { useQuery: () => ({ data: [] }) } },
    payroll: {
      advancesList: {
        useQuery: () => ({
          data: [
            {
              rowKey: "request:101",
              id: 101,
              requestId: 101,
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
              note: "سلفة حالية",
              createdBy: 7,
              grantedAt: "2026-12-01T10:00:00Z",
              voucherNumber: null,
            },
            {
              rowKey: "request:102",
              id: 102,
              requestId: 102,
              employeeId: 5,
              employeeName: "علي حامد",
              branchId: 1,
              amount: "114000.00",
              remaining: "0.00",
              monthlyDeduction: "114000.00",
              sourceType: "SALARY_ADVANCE",
              payrollPeriod: "2026-11",
              status: "EXPIRED",
              workflowStatus: "EXPIRED",
              financiallyDisbursed: false,
              receiptId: null,
              note: "سلفة شهر 11",
              createdBy: 7,
              grantedAt: "2026-11-15T10:00:00Z",
              voucherNumber: null,
            },
          ],
          isLoading: false,
        }),
      },
      advanceBalance: { useQuery: () => ({ data: undefined }) },
    },
    hrEnterprise: {
      transfers: {
        list: { useQuery: () => ({ data: [], isLoading: false }) },
        request: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        approve: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      },
      spotBonuses: {
        list: { useQuery: () => ({ data: [], isLoading: false }) },
        create: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        approve: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        payCash: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        cancel: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      },
      leaveEncashment: { preview: { useQuery: () => ({ data: undefined }) } },
      loans: {
        request: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        requestAndDisburse: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
        review: {
          useMutation: () => ({ mutate: mocks.reviewMutate, isPending: false }),
        },
        cancel: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      },
    },
  },
}));

vi.mock("@/components/ui/dialog", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    Dialog: ({
      open,
      children,
    }: {
      open: boolean;
      children?: React.ReactNode;
    }) => (open ? <div>{children}</div> : null),
    DialogContent: Pass,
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

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe("EmployeeEnterpriseOperationsTab loans lifecycle visibility", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isOwner = true;
    mocks.currentUserId = 7;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("shows approve/reject to an active Owner even when createdBy === effectiveUserId, and shows expired remediation", () => {
    act(() =>
      root.render(
        <EmployeeEnterpriseOperationsTab
          employeeId={5}
          branchId={1}
          currentUserId={7}
        />,
      ),
    );
    const buttons = Array.from(container.querySelectorAll("button")).map((b) =>
      b.textContent?.trim(),
    );
    expect(buttons).toContain("موافقة");
    expect(buttons).toContain("رفض");
    expect(buttons).toContain("معالجة السلفة المنتهية");
    expect(container.textContent).toContain("1. طلب سلفة");

    const approveBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "موافقة",
    )!;
    act(() => approveBtn.click());
    expect(mocks.reviewMutate).toHaveBeenCalledWith({
      id: 101,
      action: "APPROVE",
    });
  });

  it("hides approve/reject on self-created requests for non-owner users (Maker-Checker)", () => {
    mocks.isOwner = false;
    act(() =>
      root.render(
        <EmployeeEnterpriseOperationsTab
          employeeId={5}
          branchId={1}
          currentUserId={7}
        />,
      ),
    );
    const buttons = Array.from(container.querySelectorAll("button")).map((b) =>
      b.textContent?.trim(),
    );
    expect(buttons).not.toContain("موافقة");
    expect(buttons).not.toContain("رفض");
  });

  it("prefers authenticated me.data.id over mismatched currentUserId prop for Maker-Checker guard", () => {
    mocks.isOwner = false;
    mocks.currentUserId = 7;
    act(() =>
      root.render(
        <EmployeeEnterpriseOperationsTab
          employeeId={5}
          branchId={1}
          currentUserId={99}
        />,
      ),
    );
    const buttons = Array.from(container.querySelectorAll("button")).map((b) =>
      b.textContent?.trim(),
    );
    expect(buttons).not.toContain("موافقة");
    expect(buttons).not.toContain("رفض");
  });
});
