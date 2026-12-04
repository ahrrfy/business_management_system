// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PenaltyWaiveDialog } from "../PenaltyWaiveDialog";

(globalThis as unknown as { React: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  waiveMutate: vi.fn(),
  notifyOk: vi.fn(),
  notifyErr: vi.fn(),
}));

vi.mock("@/lib/notify", () => ({
  notify: { ok: mocks.notifyOk, err: mocks.notifyErr },
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      hrEnterprise: {
        penalties: { list: { invalidate: vi.fn() } },
      },
      payroll: {
        list: { invalidate: vi.fn() },
      },
    }),
    hrEnterprise: {
      penalties: {
        waiveRemaining: {
          useMutation: () => ({
            isPending: false,
            mutate: mocks.waiveMutate,
          }),
        },
      },
    },
  },
}));

describe("PenaltyWaiveDialog", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    (
      globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("does not crash with [DecimalError] on partial decimal input '.' and guards submit until valid", () => {
    const onClose = vi.fn();
    act(() => {
      root.render(
        <PenaltyWaiveDialog
          target={{
            id: 7,
            decisionNumber: "PEN-202608-0007",
            remainingAmount: "150000.00",
          }}
          onClose={onClose}
          employeeId={101}
        />,
      );
    });

    const amountInput = document.body.querySelector(
      "#penalty-waive-amount",
    ) as HTMLInputElement;
    const reasonInput = document.body.querySelector(
      "#penalty-waive-reason",
    ) as HTMLTextAreaElement;
    expect(amountInput).toBeTruthy();
    expect(reasonInput).toBeTruthy();

    const setInputValue = (
      el: HTMLInputElement | HTMLTextAreaElement,
      val: string,
    ) => {
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    // Enter valid reason first
    act(() => {
      setInputValue(reasonInput, "إعفاء بقرار المالك");
    });

    // Type "." — previously threw [DecimalError] Invalid argument: . during render!
    expect(() => {
      act(() => {
        setInputValue(amountInput, ".");
      });
    }).not.toThrow();

    const submitBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("اعتماد إعفاء المتبقي"),
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Type trailing dot "50000." -> still guarded from submitting malformed money string
    act(() => {
      setInputValue(amountInput, "50000.");
    });
    expect(submitBtn.disabled).toBe(true);

    // Type valid decimal "50000.50" -> submit enabled and fires cleanly
    act(() => {
      setInputValue(amountInput, "50000.50");
    });
    expect(submitBtn.disabled).toBe(false);
    act(() => {
      submitBtn.click();
    });
    expect(mocks.waiveMutate).toHaveBeenCalledWith({
      id: 7,
      amount: "50000.50",
      reason: "إعفاء بقرار المالك",
    });
  });
});
