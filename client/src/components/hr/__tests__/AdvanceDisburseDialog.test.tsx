// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdvanceDisburseDialog } from "../AdvanceDisburseDialog";

const mocks = vi.hoisted(() => ({
  readinessQuery: vi.fn(),
  disburseMutate: vi.fn(),
  refetch: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    auth: {
      me: {
        useQuery: () => ({
          data: { id: 1, role: "admin", isOwner: true, permissionsOverride: null },
        }),
      },
    },
    hrEnterprise: {
      loans: {
        disburseReadiness: { useQuery: mocks.readinessQuery },
        disburse: {
          useMutation: () => ({
            mutate: mocks.disburseMutate,
            isPending: false,
          }),
        },
      },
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
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe("AdvanceDisburseDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  const target = {
    requestId: 42,
    employeeName: "علي حامد",
    amount: "50000.00",
    payrollPeriod: "2026-12",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readinessQuery.mockImplementation((input: { cashBucket: string }) => ({
      data:
        input.cashBucket === "TREASURY"
          ? {
              requestId: 42,
              cashBucket: "TREASURY",
              amount: "50000.00",
              shiftId: null,
              availableBefore: "500000.00",
              availableAfter: "450000.00",
              ready: true,
              blockers: [],
            }
          : {
              requestId: 42,
              cashBucket: "DRAWER",
              amount: "50000.00",
              shiftId: null,
              availableBefore: null,
              availableAfter: null,
              ready: false,
              blockers: ["لا توجد وردية مفتوحة مرتبطة بدرج المنفّذ في هذا الفرع"],
            },
      isLoading: false,
      isError: false,
      refetch: mocks.refetch,
    }));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("restricts non-owners to DRAWER only while owners can switch to TREASURY and disburse", () => {
    act(() =>
      root.render(
        <AdvanceDisburseDialog
          open
          target={target}
          isOwner={false}
          onClose={vi.fn()}
          onDisbursed={vi.fn()}
        />,
      ),
    );
    const nonOwnerOptions = Array.from(
      container.querySelectorAll("#adv-disburse-bucket option"),
    ).map((o) => (o as HTMLOptionElement).value);
    expect(nonOwnerOptions).toEqual(["DRAWER"]);

    const submitNonOwner = Array.from(
      container.querySelectorAll("button"),
    ).find((b) => b.textContent?.includes("تنفيذ الصرف"))!;
    expect(submitNonOwner.hasAttribute("disabled")).toBe(true);

    act(() =>
      root.render(
        <AdvanceDisburseDialog
          open
          target={target}
          isOwner
          onClose={vi.fn()}
          onDisbursed={vi.fn()}
        />,
      ),
    );
    const select = container.querySelector<HTMLSelectElement>(
      "#adv-disburse-bucket",
    )!;
    const ownerOptions = Array.from(select.querySelectorAll("option")).map(
      (o) => o.value,
    );
    expect(ownerOptions).toEqual(["DRAWER", "TREASURY"]);

    act(() => {
      select.value = "TREASURY";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const submitOwner = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("تنفيذ الصرف"),
    )!;
    expect(submitOwner.hasAttribute("disabled")).toBe(false);
    act(() => submitOwner.click());
    expect(mocks.disburseMutate).toHaveBeenCalledWith({
      id: 42,
      cashBucket: "TREASURY",
    });
  });
});
