// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdvanceGrantDialog } from "../AdvanceGrantDialog";

const mocks = vi.hoisted(() => ({
  employeesList: vi.fn(),
  advanceBalance: vi.fn(),
  grantMutate: vi.fn(),
  shiftsCurrent: vi.fn(),
  openShifts: vi.fn(),
  treasuryDashboard: vi.fn(),
}));

vi.mock("@/lib/catalogPeopleOperationAccess", () => ({
  useCatalogPeopleOperationAccess: () => ({ can: () => true }),
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    employees: { list: { useQuery: mocks.employeesList } },
    payroll: {
      advanceBalance: { useQuery: mocks.advanceBalance },
      advanceGrant: {
        useMutation: () => ({
          mutate: mocks.grantMutate,
          isPending: false,
        }),
      },
    },
    shifts: { current: { useQuery: mocks.shiftsCurrent } },
    treasury: {
      getOpenShifts: { useQuery: mocks.openShifts },
      getDashboard: { useQuery: mocks.treasuryDashboard },
    },
  },
}));

vi.mock("@/lib/notify", () => ({ notify: { ok: vi.fn(), err: vi.fn() } }));

vi.mock("@/components/ui/AppSelect", () => ({
  AppSelect: ({
    children,
    onValueChange,
    ...props
  }: React.ComponentProps<"select"> & { onValueChange: (v: string) => void }) => (
    <select {...props} onChange={(e) => onValueChange(e.target.value)}>
      {children}
    </select>
  ),
}));

vi.mock("@/components/form/MoneyInput", () => ({
  MoneyInput: ({
    id,
    value,
    onChange,
  }: {
    id?: string;
    value: string;
    onChange: (v: string) => void;
  }) => (
    <input
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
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
      setComposing: () => {},
      justEndedComposing: () => false,
      markCompositionEnd: () => {},
    }),
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe("AdvanceGrantDialog & EmployeePaymentRailFields Fix Round 1", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.employeesList.mockReturnValue({
      data: {
        rows: [
          { id: 10, fullName: "موظف فرع ١", branchId: 1, branchName: "الرئيسي" },
          { id: 20, fullName: "موظف فرع ٢", branchId: 2, branchName: "المبيعات" },
        ],
      },
    });
    mocks.advanceBalance.mockReturnValue({
      data: {
        balance: "0.00",
        activeCount: 0,
        capacity: {
          asOf: "2026-12-15",
          period: "2026-12",
          earnedCompensation: "1000000.00",
          approvedAdditions: "0.00",
          mandatoryDeductions: "0.00",
          existingSalaryAdvances: "0.00",
          otherEmployeeDeductions: "0.00",
          reservedRequests: "0.00",
          maxAvailable: "1000000.00",
          blocked: false,
          blockers: [],
        },
      },
      isFetching: false,
      isError: false,
    });
    mocks.shiftsCurrent.mockImplementation(({ branchId }: { branchId: number }) => ({
      data: branchId === 1 ? { id: 101 } : branchId === 2 ? { id: 202 } : null,
    }));
    mocks.openShifts.mockImplementation(({ branchId }: { branchId: number }) => ({
      data:
        branchId === 1
          ? [{ shiftId: 101, branchId: 1, userName: "كاشير ١", expectedCash: "900000.00" }]
          : branchId === 2
            ? [{ shiftId: 202, branchId: 2, userName: "كاشير ٢", expectedCash: "800000.00" }]
            : [],
    }));
    mocks.treasuryDashboard.mockReturnValue({
      data: {
        hideTreasury: false,
        treasuryBalances: [
          { branchId: 1, balance: "5000000.00" },
          { branchId: 2, balance: "4000000.00" },
        ],
      },
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("allows non-owner REQUEST_ONLY multi-month loan after switching from invalid TRANSFER and omits rail fields", async () => {
    await act(async () => {
      root.render(
        <AdvanceGrantDialog
          open={true}
          isOwner={false}
          onClose={() => {}}
          onDone={() => {}}
          defaultEmployeeId={10}
        />,
      );
    });

    // Switch paymentMethod to TRANSFER (with empty referenceNumber!) while in REQUEST_AND_DISBURSE
    const methodSelect = container.querySelector("#adv-grant-method") as HTMLSelectElement;
    await act(async () => {
      methodSelect.value = "TRANSFER";
      methodSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Enter amount 300,000 and installmentsCount = 3, then switch execMode to REQUEST_ONLY
    const amountInput = container.querySelector("#adv-amount") as HTMLInputElement;
    const installmentsInput = container.querySelector("#adv-installments") as HTMLInputElement;
    const execModeSelect = container.querySelector("#adv-exec-mode") as HTMLSelectElement;

    await act(async () => {
      const nativeValueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      nativeValueSetter?.call(amountInput, "300000");
      amountInput.dispatchEvent(new Event("input", { bubbles: true }));
      amountInput.dispatchEvent(new Event("change", { bubbles: true }));

      nativeValueSetter?.call(installmentsInput, "3");
      installmentsInput.dispatchEvent(new Event("input", { bubbles: true }));
      installmentsInput.dispatchEvent(new Event("change", { bubbles: true }));

      execModeSelect.value = "REQUEST_ONLY";
      execModeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    const submitBtn = buttons[buttons.length - 1] as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);

    await act(async () => {
      submitBtn.click();
    });

    expect(mocks.grantMutate).toHaveBeenCalledTimes(1);
    const payload = mocks.grantMutate.mock.calls[0]![0];
    expect(payload).toMatchObject({
      employeeId: 10,
      branchId: 1,
      amount: "300000.00",
      installmentsCount: 3,
    });
    expect(payload.disburseImmediately).toBeUndefined();
    expect(payload.paymentMethod).toBeUndefined();
    expect(payload.cashBucket).toBeUndefined();
    expect(payload.shiftId).toBeUndefined();
    expect(payload.referenceNumber).toBeUndefined();
    expect(payload.cardLastFour).toBeUndefined();
  });

  it("clears stale Branch 1 shiftId when switching to an employee in Branch 2 and adopts Branch 2 shift", async () => {
    await act(async () => {
      root.render(
        <AdvanceGrantDialog
          open={true}
          isOwner={false}
          onClose={() => {}}
          onDone={() => {}}
          defaultEmployeeId={10}
        />,
      );
    });

    // Initially employee 10 (Branch 1) -> auto-selected shift 101
    expect(container.textContent).toContain("#101");

    // Switch to employee 20 (Branch 2)
    const empSelect = container.querySelector("#adv-emp") as HTMLSelectElement;
    await act(async () => {
      empSelect.value = "20";
      empSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Enter amount 100,000 and submit immediate disbursement on Branch 2's shift 202 (NOT stale 101!)
    const amountInput = container.querySelector("#adv-amount") as HTMLInputElement;
    await act(async () => {
      const nativeValueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      nativeValueSetter?.call(amountInput, "100000");
      amountInput.dispatchEvent(new Event("input", { bubbles: true }));
      amountInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    const submitBtn = buttons[buttons.length - 1] as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);

    await act(async () => {
      submitBtn.click();
    });

    expect(mocks.grantMutate).toHaveBeenCalledTimes(1);
    expect(mocks.grantMutate.mock.calls[0]![0]).toMatchObject({
      employeeId: 20,
      branchId: 2,
      disburseImmediately: true,
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 202,
    });
  });
});
