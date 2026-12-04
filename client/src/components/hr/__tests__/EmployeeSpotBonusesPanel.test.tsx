// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmployeeSpotBonusesPanel } from "../EmployeeSpotBonusesPanel";

const mocks = vi.hoisted(() => ({
  createMutate: vi.fn(),
  createOnSuccess: undefined as ((res: unknown) => Promise<void> | void) | undefined,
  payCashMutate: vi.fn(),
  returnCashMutate: vi.fn(),
  approveMutate: vi.fn(),
  cancelMutate: vi.fn(),
  notifyOk: vi.fn(),
  rows: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/catalogPeopleOperationAccess", () => ({
  useCatalogPeopleOperationAccess: () => ({ can: () => true }),
}));

vi.mock("@/lib/notify", () => ({
  notify: { ok: mocks.notifyOk, err: vi.fn() },
}));
vi.mock("@/lib/confirm", () => ({ confirm: vi.fn(async () => true) }));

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

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      hrEnterprise: {
        spotBonuses: { list: { invalidate: vi.fn() } },
      },
      payroll: {
        list: { invalidate: vi.fn() },
        get: { invalidate: vi.fn() },
        preflightReadiness: { invalidate: vi.fn() },
      },
    }),
    shifts: {
      current: {
        useQuery: () => ({ data: { id: 12 }, isLoading: false }),
      },
    },
    treasury: {
      getOpenShifts: {
        useQuery: () => ({
          data: [
            {
              shiftId: 12,
              userId: 7,
              userName: "أمين الصندوق",
              branchId: 1,
              expectedCash: "500000.00",
            },
          ],
          isLoading: false,
        }),
      },
      getDashboard: {
        useQuery: () => ({
          data: {
            hideTreasury: false,
            treasuryBalances: [{ branchId: 1, balance: "1000000.00" }],
          },
          isLoading: false,
        }),
      },
    },
    hrEnterprise: {
      spotBonuses: {
        list: {
          useQuery: () => ({ data: mocks.rows, isLoading: false }),
        },
        create: {
          useMutation: (opts?: {
            onSuccess?: (res: unknown) => Promise<void> | void;
          }) => {
            mocks.createOnSuccess = opts?.onSuccess;
            return {
              mutate: mocks.createMutate,
              isPending: false,
            };
          },
        },
        approve: {
          useMutation: () => ({
            mutate: mocks.approveMutate,
            isPending: false,
          }),
        },
        payCash: {
          useMutation: () => ({
            mutate: mocks.payCashMutate,
            isPending: false,
          }),
        },
        cancel: {
          useMutation: () => ({
            mutate: mocks.cancelMutate,
            isPending: false,
          }),
        },
        returnCash: {
          useMutation: () => ({
            mutate: mocks.returnCashMutate,
            isPending: false,
          }),
        },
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

function setNativeValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
) {
  const proto = Object.getPrototypeOf(el) as object;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(
    new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }),
  );
  if (el.tagName !== "SELECT") {
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

describe("EmployeeSpotBonusesPanel 1-step & 4-rail payout UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rows = [];
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("submits 1-step PAYROLL_ADDITION with autoApprove: true and direct TRANSFER with executeNow: true", () => {
    act(() =>
      root.render(
        <EmployeeSpotBonusesPanel
          employeeId={5}
          branchId={1}
          isOwner={true}
          can={() => true}
        />,
      ),
    );

    const openBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("منح مكافأة فورية"),
    )!;
    act(() => openBtn.click());

    const amtInput = container.querySelector<HTMLInputElement>("#bonus-amt")!;
    const rsnInput =
      container.querySelector<HTMLTextAreaElement>("#bonus-rsn")!;
    act(() => {
      setNativeValue(amtInput, "150000");
      setNativeValue(rsnInput, "تحقيق مستهدف قياسي");
    });

    const form = container.querySelector("form")!;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(mocks.createMutate).toHaveBeenCalledWith({
      employeeId: 5,
      amount: "150000",
      reason: "تحقيق مستهدف قياسي",
      decisionNumber: undefined,
      disbursementType: "PAYROLL_ADDITION",
      autoApprove: true,
    });

    // Switch channel to direct payout + TRANSFER rail
    const disbSelect =
      container.querySelector<HTMLSelectElement>("#bonus-disb")!;
    act(() => setNativeValue(disbSelect, "CASH_TREASURY"));

    const methodSelect =
      container.querySelector<HTMLSelectElement>("#bonus-grant-method")!;
    act(() => setNativeValue(methodSelect, "TRANSFER"));

    const refInput =
      container.querySelector<HTMLInputElement>("#bonus-grant-ref")!;
    act(() => setNativeValue(refInput, "TRX-9988"));

    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(mocks.createMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        employeeId: 5,
        amount: "150000",
        disbursementType: "CASH_TREASURY",
        executeNow: true,
        paymentMethod: "TRANSFER",
        cashBucket: null,
        shiftId: null,
        referenceNumber: "TRX-9988",
        cardLastFour: null,
      }),
    );
  });

  it("prefills queued 4-rail fields when Owner clicks 1-step pay on an APPROVED spot bonus", () => {
    mocks.rows = [
      {
        id: 77,
        employeeId: 5,
        branchId: 1,
        amount: "200000.00",
        reason: "إنجاز استثنائي",
        disbursementType: "CASH_TREASURY",
        status: "APPROVED",
        paymentMethod: "WALLET",
        cashBucket: null,
        shiftId: null,
        referenceNumber: "WAL-7700",
        cardLastFour: null,
      },
    ];

    act(() =>
      root.render(
        <EmployeeSpotBonusesPanel
          employeeId={5}
          branchId={1}
          isOwner={true}
          can={() => true}
        />,
      ),
    );

    const payBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "صرف المكافأة",
    )!;
    act(() => payBtn.click());

    const refInput =
      container.querySelector<HTMLInputElement>("#bonus-pay-ref")!;
    expect(refInput.value).toBe("WAL-7700");

    const form = container.querySelector("form")!;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(mocks.payCashMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 77,
        paymentMethod: "WALLET",
        cashBucket: null,
        shiftId: null,
        referenceNumber: "WAL-7700",
        cardLastFour: null,
      }),
    );
  });

  it("shows queued-for-owner toast when create returns queuedForOwner: true", async () => {
    act(() =>
      root.render(
        <EmployeeSpotBonusesPanel
          employeeId={5}
          branchId={1}
          isOwner={false}
          can={() => true}
        />,
      ),
    );

    const openBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("منح مكافأة فورية"),
    )!;
    act(() => openBtn.click());

    await act(async () => {
      await mocks.createOnSuccess?.({
        id: 88,
        status: "APPROVED",
        receiptId: null,
        queuedForOwner: true,
      });
    });

    expect(mocks.notifyOk).toHaveBeenCalledWith(
      "تم اعتماد المكافأة الفورية وتوجيهها لصرف المالك",
    );
  });
});
