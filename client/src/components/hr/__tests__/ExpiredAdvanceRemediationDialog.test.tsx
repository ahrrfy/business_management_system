// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExpiredAdvanceRemediationDialog } from "../ExpiredAdvanceRemediationDialog";

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  expiredRows: [
    {
      id: 77,
      employeeId: 5,
      employeeName: "علي حامد مدحت الطائي",
      branchId: 1,
      branchName: "الفرع الرئيسي",
      amount: "114000.00",
      payrollPeriod: "2026-11",
      status: "APPROVED",
      receiptId: null,
      reason: "سلفة شهر 11",
      clientRequestId: "req-77",
      createdAt: "2026-11-15T10:00:00Z",
      reviewedAt: null,
    },
    {
      id: 78,
      employeeId: 32,
      employeeName: "سيف علي هندي الخالدي",
      branchId: 1,
      branchName: "الفرع الرئيسي",
      amount: "10000.00",
      payrollPeriod: "2026-11",
      status: "PENDING",
      receiptId: null,
      reason: "سلفة ثانية",
      clientRequestId: "req-78",
      createdAt: "2026-11-18T10:00:00Z",
      reviewedAt: null,
    },
  ],
}));

vi.mock("@/lib/notify", () => ({ notify: { ok: vi.fn(), err: vi.fn() } }));
vi.mock("@/lib/confirm", () => ({ confirm: vi.fn(async () => true) }));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      hrEnterprise: { loans: { listExpired: { invalidate: vi.fn() } } },
    }),
    hrEnterprise: {
      loans: {
        listExpired: { useQuery: () => ({ data: mocks.expiredRows, isLoading: false }) },
        resolveExpired: { useMutation: () => ({ mutate: mocks.mutate, isPending: false }) },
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
vi.mock("@/components/ui/dialog", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    Dialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
      open ? <div>{children}</div> : null,
    DialogContent: Pass,
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: ({ children }: { children?: React.ReactNode }) => <h2>{children}</h2>,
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

describe("ExpiredAdvanceRemediationDialog", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("renders full form body and submits using listExpired fallback when target is null", async () => {
    await act(async () =>
      root.render(
        <ExpiredAdvanceRemediationDialog
          open={true}
          target={null}
          isOwner={true}
          onClose={vi.fn()}
          onResolved={vi.fn()}
        />,
      ),
    );

    expect(host.textContent).toContain("علي حامد مدحت الطائي");
    expect(host.textContent).toContain("#77");
    expect(host.querySelector("#exp-adv-pick")).not.toBeNull();

    const reasonInput = host.querySelector<HTMLTextAreaElement>("#exp-adv-reason")!;
    expect(reasonInput).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        reasonInput,
        "إلغاء الطلب المنتهي لعدم الصرف",
      );
      reasonInput.dispatchEvent(new Event("input", { bubbles: true }));
      reasonInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const submitBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنفيذ المعالجة"),
    )!;
    expect(submitBtn.hasAttribute("disabled")).toBe(false);

    await act(async () => {
      submitBtn.click();
    });

    expect(mocks.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        loanRequestId: 77,
        action: "CANCEL",
        reason: "إلغاء الطلب المنتهي لعدم الصرف",
      }),
    );
  });
});
