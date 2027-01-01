// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BranchTreasuryReadinessTable,
  evaluateBranchTreasuryReadiness,
} from "@/components/hr/BranchTreasuryReadinessTable";
import { PayrollPaymentDialog } from "@/components/hr/PayrollPaymentDialog";
import { buildPayrollBatchThermalDoc } from "@/lib/printing/payrollBatchPrint";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).React = React;

const fixtures = vi.hoisted(() => ({
  payMutate: vi.fn(),
  payOnSuccess: null as ((res: any) => Promise<void> | void) | null,
  printVoucher: vi.fn(),
  printBatch: vi.fn(),
  confirmResult: true,
  dashboardLoading: false,
  dashboardCalls: [] as Array<{ input?: { branchId?: number }; enabled?: boolean }>,
  treasuryBalances: [
    { branchId: 1, branchName: "الفرع الرئيسي", balance: "239979230.00" },
    { branchId: 2, branchName: "فرع المبيعات", balance: "0.00" },
  ] as Array<{ branchId: number; branchName: string; balance: string }>,
  branches: [
    { id: 1, name: "الفرع الرئيسي" },
    { id: 2, name: "فرع المبيعات" },
  ],
}));

vi.mock("@/lib/catalogPeopleOperationAccess", () => ({
  useCatalogPeopleOperationAccess: () => ({ can: () => true }),
}));

vi.mock("@/lib/confirm", () => ({
  confirm: vi.fn(() => Promise.resolve(fixtures.confirmResult)),
}));

vi.mock("@/lib/notify", () => ({
  notify: { ok: vi.fn(), err: vi.fn() },
}));

vi.mock("@/lib/printing/triggerHrVoucherPrint", () => ({
  useSafeHrVoucherPrinter: () => fixtures.printVoucher,
}));

vi.mock("@/lib/printing/payrollBatchPrint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/printing/payrollBatchPrint")>();
  return {
    ...actual,
    printPayrollBatchDisbursement: fixtures.printBatch,
  };
});

vi.mock("@/lib/trpc", () => ({
  trpc: {
    auth: {
      me: {
        useQuery: () => ({
          data: { id: 1, name: "المالك", role: "admin", isOwner: true, branchId: 1 },
          isLoading: false,
        }),
      },
    },
    branches: {
      list: {
        useQuery: () => ({ data: fixtures.branches, isLoading: false }),
      },
    },
    shifts: {
      current: {
        useQuery: () => ({ data: null, isLoading: false }),
      },
    },
    treasury: {
      getOpenShifts: {
        useQuery: () => ({ data: [], isLoading: false }),
      },
      getDashboard: {
        useQuery: (input?: { branchId?: number }, opts?: { enabled?: boolean }) => {
          fixtures.dashboardCalls.push({ input, enabled: opts?.enabled });
          if (opts?.enabled === false) {
            return { data: undefined, isLoading: false };
          }
          if (fixtures.dashboardLoading) {
            return { data: undefined, isLoading: true };
          }
          const rows =
            input?.branchId != null
              ? fixtures.treasuryBalances.filter((b) => b.branchId === input.branchId)
              : fixtures.treasuryBalances;
          return {
            data: { hideTreasury: false, treasuryBalances: rows },
            isLoading: false,
          };
        },
      },
    },
    payroll: {
      pay: {
        useMutation: (opts?: { onSuccess?: (res: any) => Promise<void> | void }) => {
          fixtures.payOnSuccess = opts?.onSuccess ?? null;
          return {
            mutate: (payload: any) => fixtures.payMutate(payload),
            isPending: false,
          };
        },
      },
    },
  },
}));

describe("multi-branch payroll UI readiness, centralized switch, fractional rounding & batch printing", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    fixtures.payMutate.mockReset();
    fixtures.printVoucher.mockReset();
    fixtures.printBatch.mockReset();
    fixtures.payOnSuccess = null;
    fixtures.confirmResult = true;
    fixtures.dashboardLoading = false;
    fixtures.dashboardCalls = [];
    fixtures.treasuryBalances = [
      { branchId: 1, branchName: "الفرع الرئيسي", balance: "239979230.00" },
      { branchId: 2, branchName: "فرع المبيعات", balance: "0.00" },
    ];
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("evaluates per-branch shortfall, inactive branches, and best central branch accurately", () => {
    const summary = evaluateBranchTreasuryReadiness(
      [
        { branchId: 1, branchName: "الفرع الرئيسي", count: 35, requiredAmount: "18847500.00" },
        { branchId: 2, branchName: "فرع المبيعات", count: 2, requiredAmount: "1500000.00" },
      ],
      [
        { branchId: 1, branchName: "الفرع الرئيسي", balance: "239979230.00" },
        { branchId: 2, branchName: "فرع المبيعات", balance: "0.00" },
      ],
      { totalRequiredOverride: "20347500.00" },
    );

    expect(summary.blocked).toBe(true);
    expect(summary.hasShortfall).toBe(true);
    expect(summary.hasInactive).toBe(false);
    expect(summary.shortBranchIds).toEqual([2]);
    expect(summary.fundedBranchIds).toEqual([1]);
    expect(summary.bestCentralBranch).toEqual({
      branchId: 1,
      branchName: "الفرع الرئيسي",
      balance: "239979230.00",
    });

    const inactiveSummary = evaluateBranchTreasuryReadiness(
      [{ branchId: 9, branchName: "فرع قديم", count: 1, requiredAmount: "500000.00" }],
      [{ branchId: 1, branchName: "الفرع الرئيسي", balance: "2000000.00" }],
    );
    expect(inactiveSummary.hasInactive).toBe(true);
    expect(inactiveSummary.blocked).toBe(true);
  });

  it("blocks submit on multi-branch shortfall, displays 0.35 fractional item accurately, and switches to centralized payout in one click", async () => {
    const mockRun = {
      id: 21,
      period: "2026-12",
      branchId: 1,
      totalNet: "2351078.35",
      originalTotalNet: "2351078.35",
      employeeCount: 3,
      createdBy: 1,
      items: [
        {
          itemId: 101,
          employeeId: 11,
          employeeName: "ناجي ثامر",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          remainingAmount: "851078.00",
          preferredPayoutMethod: "CASH" as const,
        },
        {
          itemId: 102,
          employeeId: 12,
          employeeName: "حسين علاء",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          remainingAmount: "0.35",
          preferredPayoutMethod: "CASH" as const,
        },
        {
          itemId: 103,
          employeeId: 13,
          employeeName: "موظف الفرع الثاني",
          branchId: 2,
          branchName: "فرع المبيعات",
          remainingAmount: "1500000.00",
          preferredPayoutMethod: "CASH" as const,
        },
      ],
    };

    act(() => {
      root.render(
        <PayrollPaymentDialog open={true} run={mockRun} onClose={vi.fn()} onPaid={vi.fn()} />,
      );
    });

    // Fractional 0.35 renders with 2 decimals + rounding badge instead of misleading 0
    expect(document.body.textContent).toContain("0.35 د.ع");
    expect(document.body.textContent).toContain("تقريب صفري");

    // Per-branch readiness table shows shortage on branch 2
    expect(document.body.textContent).toContain("جاهزية خزائن الفروع للصرف");
    expect(document.body.textContent).toContain("عجز 1,500,000 د.ع");

    // Submit button MUST be disabled pre-flight while branch 2 is short
    const submitBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنفيذ الصرف"),
    );
    expect(submitBtn?.disabled).toBe(true);

    // One-click switch to Centralized from Main Branch
    const centralBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("الصرف المركزي من الفرع الرئيسي"),
    );
    expect(centralBtn).toBeTruthy();
    act(() => {
      centralBtn!.click();
    });

    // Now submit button is enabled and clicking submits payingBranchId: 1
    const submitAfterSwitch = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنفيذ الصرف"),
    );
    expect(submitAfterSwitch?.disabled).toBe(false);

    await act(async () => {
      submitAfterSwitch!.click();
      await Promise.resolve();
    });

    expect(fixtures.payMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 21,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        payingBranchId: 1,
        itemIds: [101, 102, 103],
      }),
    );

    // Batch auto-print triggers printPayrollBatchDisbursement and includes zero-rounded (receiptId: null) settlements
    await act(async () => {
      await fixtures.payOnSuccess?.({
        revisionNo: 0,
        obligations: [],
        replayed: false,
        paidReceiptIds: [901, 902],
        paidEventIds: [501, 502, 503],
        paidEmployeeIds: [11, 12, 13],
        employeePaymentSnapshots: [
          {
            eventId: 501,
            active: true,
            employeeId: 11,
            receiptId: 901,
            amount: "851000.00",
            entitlementSettled: "851078.00",
            employeeBranchId: 1,
            payingBranchId: 1,
          },
          {
            eventId: 502,
            active: true,
            employeeId: 12,
            receiptId: null,
            amount: "0.00",
            entitlementSettled: "0.35",
            employeeBranchId: 1,
            payingBranchId: 1,
          },
          {
            eventId: 503,
            active: true,
            employeeId: 13,
            receiptId: 902,
            amount: "1500000.00",
            entitlementSettled: "1500000.00",
            employeeBranchId: 2,
            payingBranchId: 1,
          },
        ],
      });
    });

    expect(fixtures.printBatch).toHaveBeenCalledOnce();
    const batchArg = fixtures.printBatch.mock.calls[0]?.[0];
    expect(batchArg?.rows).toHaveLength(3);
    expect(batchArg?.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          employeeName: "حسين علاء",
          receiptId: null,
          entitlementAmount: "0.35",
          actualPayout: "0.00",
        }),
      ]),
    );
    expect(fixtures.printVoucher).not.toHaveBeenCalled();
  });

  it("allows selecting funded branches only in one click and prints single voucher when 1 receipt is created", async () => {
    const mockRun = {
      id: 22,
      period: "2026-12",
      branchId: 1,
      totalNet: "2351078.00",
      originalTotalNet: "2351078.00",
      employeeCount: 2,
      createdBy: 1,
      items: [
        {
          itemId: 201,
          employeeId: 21,
          employeeName: "موظف الرئيسي",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          remainingAmount: "851078.00",
          preferredPayoutMethod: "CASH" as const,
        },
        {
          itemId: 202,
          employeeId: 22,
          employeeName: "موظف المبيعات",
          branchId: 2,
          branchName: "فرع المبيعات",
          remainingAmount: "1500000.00",
          preferredPayoutMethod: "CASH" as const,
        },
      ],
    };

    act(() => {
      root.render(
        <PayrollPaymentDialog open={true} run={mockRun} onClose={vi.fn()} onPaid={vi.fn()} />,
      );
    });

    const fundedOnlyBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تحديد الفروع المموَّلة فقط"),
    );
    expect(fundedOnlyBtn).toBeTruthy();
    act(() => {
      fundedOnlyBtn!.click();
    });

    expect(document.body.textContent).toContain("1 من 2 موظف");
    const submitBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنفيذ الصرف"),
    );
    expect(submitBtn?.disabled).toBe(false);

    await act(async () => {
      await fixtures.payOnSuccess?.({
        revisionNo: 0,
        obligations: [],
        replayed: false,
        paidReceiptIds: [777],
      });
    });

    expect(fixtures.printVoucher).toHaveBeenCalledWith(777, undefined, "thermal");
    expect(fixtures.printBatch).not.toHaveBeenCalled();
  });

  it("builds a complete Arabic 80mm batch disbursement thermal doc with receipts, totals, tafqit, and QR", () => {
    const doc = buildPayrollBatchThermalDoc({
      runId: 21,
      period: "2026-12",
      paymentDate: "2027-01-01",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      payingBranchName: "الفرع الرئيسي",
      actorName: "احمد خالد",
      rows: [
        {
          employeeName: "ناجي ثامر",
          branchName: "الفرع الرئيسي",
          receiptId: 901,
          entitlementAmount: "851078.00",
          actualPayout: "851000.00",
        },
        {
          employeeName: "موظف الفرع الثاني",
          branchName: "فرع المبيعات",
          receiptId: 902,
          entitlementAmount: "1500000.00",
          actualPayout: "1500000.00",
        },
      ],
    });

    expect(doc.title).toContain("سند صرف دفعة رواتب جماعي");
    expect(doc.meta.join(" ")).toContain("صرف مركزي من الفرع الرئيسي");
    expect(doc.rows).toHaveLength(2);
    expect(doc.rows?.[0]?.[1]).toBe("REC-901");
    expect(doc.rows?.[1]?.[1]).toBe("REC-902");
    expect(doc.totals?.some((t) => t.label.includes("صافي فرق التقريب"))).toBe(true);
    expect(doc.totals?.some((t) => t.label.includes("تفقيط"))).toBe(true);
    expect(doc.barcodeSet?.barcode128).toBe("PR-21");
    expect(doc.barcodeSet?.qrPayload).toContain("PR-BATCH:21");
  });

  it("renders BranchTreasuryReadinessTable cleanly when all branches are funded", () => {
    const summary = evaluateBranchTreasuryReadiness(
      [{ branchId: 1, branchName: "الفرع الرئيسي", count: 10, requiredAmount: "5000000.00" }],
      [{ branchId: 1, branchName: "الفرع الرئيسي", balance: "20000000.00" }],
    );
    act(() => {
      root.render(<BranchTreasuryReadinessTable summary={summary} />);
    });
    expect(host.textContent).toContain("جميع الخزائن جاهزة");
    expect(host.textContent).toContain("15,000,000 د.ع");
  });

  it("disables submit while treasury dashboard is loading and skips duplicate single-branch query in PER_BRANCH mode", () => {
    fixtures.dashboardLoading = true;
    const mockRun = {
      id: 23,
      period: "2026-12",
      branchId: 1,
      totalNet: "851078.00",
      originalTotalNet: "851078.00",
      employeeCount: 1,
      createdBy: 1,
      items: [
        {
          itemId: 301,
          employeeId: 31,
          employeeName: "ناجي ثامر",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          remainingAmount: "851078.00",
          preferredPayoutMethod: "CASH" as const,
        },
      ],
    };

    act(() => {
      root.render(
        <PayrollPaymentDialog open={true} run={mockRun} onClose={vi.fn()} onPaid={vi.fn()} />,
      );
    });

    const submitBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنفيذ الصرف"),
    );
    expect(submitBtn?.disabled).toBe(true);

    // EmployeePaymentRailFields receives hideSingleBranchPreview=true in PER_BRANCH TREASURY mode,
    // so every enabled query must be PayrollPaymentDialog's aggregate query (no branchId filter),
    // while the child's single-branch query stays explicitly disabled.
    const enabledCalls = fixtures.dashboardCalls.filter((c) => c.enabled !== false);
    expect(enabledCalls.length).toBeGreaterThan(0);
    expect(enabledCalls.every((c) => c.input?.branchId == null)).toBe(true);
    expect(
      fixtures.dashboardCalls.some((c) => c.input?.branchId === 1 && c.enabled === false),
    ).toBe(true);
  });
});
