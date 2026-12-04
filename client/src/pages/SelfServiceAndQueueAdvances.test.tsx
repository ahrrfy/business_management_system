// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MyAdvanceSelfServiceCard } from "@/components/hr/MyAdvanceSelfServiceCard";
import { PendingAdvanceRequestsQueue } from "@/components/hr/PendingAdvanceRequestsQueue";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as unknown as { React: typeof React }).React = React;

const spies = {
  requestMyAdvanceMutate: vi.fn(),
  approveAndDisburseMutate: vi.fn(),
  printVoucherWithAudit: vi.fn().mockResolvedValue(undefined),
  linkedEmployee: {
    id: 101,
    name: "رامي العبيدي",
    branchId: 1,
    preferredPayoutMethod: "CARD" as const,
  } as {
    id: number;
    name: string;
    branchId: number;
    preferredPayoutMethod: "CASH" | "CARD" | "TRANSFER" | "WALLET";
  } | null,
  approveOnSuccess: null as
    | ((res: {
        id: number;
        advanceId: number;
        receiptId: number;
        voucherNumber: string;
        voucher: Record<string, unknown> | null;
      }) => Promise<void> | void)
    | null,
};

vi.mock("@/components/vouchers/voucherExport", () => ({
  printVoucherWithAudit: (...args: unknown[]) =>
    spies.printVoucherWithAudit(...args),
}));

vi.mock("@/hooks/usePrintAudit", () => ({
  usePrintAudit: () => ({
    run: vi.fn(
      async (input: {
        open: (meta: {
          requestId: string;
          actorName: string;
          requestedAt: string;
          reprint: boolean;
        }) => Promise<unknown>;
      }) =>
        input.open({
          requestId: "audit-req-1",
          actorName: "المالك الرئيسي",
          requestedAt: "2026-08-20T09:00:00.000Z",
          reprint: false,
        }),
    ),
    pending: false,
  }),
}));

vi.mock("@/lib/catalogPeopleOperationAccess", () => ({
  useCatalogPeopleOperationAccess: () => ({
    can: () => true,
  }),
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      payroll: {
        myAdvanceDashboard: { invalidate: vi.fn().mockResolvedValue(undefined) },
        advancesList: { invalidate: vi.fn().mockResolvedValue(undefined) },
      },
      vouchers: {
        get: { fetch: vi.fn().mockResolvedValue(null) },
      },
    }),
    payroll: {
      myAdvanceDashboard: {
        useQuery: () => ({
          data: spies.linkedEmployee
            ? {
                linkedEmployee: spies.linkedEmployee,
                capacity: {
                  period: "2026-08",
                  asOf: "2026-08-20",
                  earnedToDate: "1900000.00",
                  earnedCompensation: "1900000.00",
                  approvedAdditions: "0.00",
                  mandatoryDeductions: "0.00",
                  activeMonthlyAdvanceAmount: "0.00",
                  otherEmployeeDeductions: "0.00",
                  reservedPendingAmount: "0.00",
                  availableCapacity: "1900000.00",
                  blocked: false,
                  blockers: [] as string[],
                  warnings: [] as string[],
                },
                activeAdvances: [
                  {
                    id: 55,
                    sourceType: "SALARY_ADVANCE" as const,
                    amount: "200000.00",
                    remaining: "200000.00",
                    monthlyDeduction: "200000.00",
                    installmentsCount: 1,
                    payrollPeriod: "2026-08",
                    deferredForPeriod: null,
                    note: null,
                    createdAt: new Date("2026-08-10T09:00:00.000Z"),
                  },
                ],
                recentRequests: [],
              }
            : {
                linkedEmployee: null,
                capacity: null,
                activeAdvances: [],
                recentRequests: [],
              },
          isLoading: false,
          isError: false,
        }),
      },
      requestMyAdvance: {
        useMutation: () => ({
          mutate: spies.requestMyAdvanceMutate,
          isPending: false,
        }),
      },
      advancesList: {
        useQuery: () => ({
          data: [
            {
              rowKey: "request:77",
              id: 77,
              requestId: 77,
              employeeId: 101,
              employeeUserId: 11,
              employeeName: "رامي العبيدي",
              branchId: 1,
              branchName: "الفرع الرئيسي",
              amount: "400000.00",
              remaining: "0.00",
              installmentsCount: 1,
              monthlyDeduction: "400000.00",
              sourceType: "SALARY_ADVANCE" as const,
              payrollPeriod: "2026-08",
              status: "PENDING_APPROVAL" as const,
              workflowStatus: "PENDING",
              financiallyDisbursed: false,
              receiptId: null,
              note: "ظرف عائلي طارئ",
              reason: "ظرف عائلي طارئ",
              rejectionReason: null,
              requestedPaymentMethod: "CARD" as const,
              requestedCashBucket: null,
              requestedShiftId: null,
              requestedReferenceNumber: null,
              requestedCardLastFour: null,
              preferredPayoutMethod: "CARD" as const,
              createdBy: 11,
              grantedAt: new Date("2026-08-20T08:00:00.000Z"),
              firstName: "رامي",
              fatherName: null,
              grandfatherName: null,
              lastName: "العبيدي",
              position: null,
              employmentStatus: "active",
              voucherNumber: null,
            },
          ],
          isLoading: false,
          refetch: vi.fn().mockResolvedValue(undefined),
        }),
      },
      approveAndDisburseAdvanceRequest: {
        useMutation: (opts?: {
          onSuccess?: typeof spies.approveOnSuccess;
        }) => {
          spies.approveOnSuccess = opts?.onSuccess ?? null;
          return {
            mutate: spies.approveAndDisburseMutate,
            isPending: false,
          };
        },
      },
    },
    hrEnterprise: {
      loans: {
        review: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
      },
    },
    shifts: {
      current: {
        useQuery: () => ({ data: { id: 201 }, isLoading: false }),
      },
    },
    treasury: {
      getOpenShifts: {
        useQuery: () => ({ data: [], isLoading: false }),
      },
      getDashboard: {
        useQuery: () => ({
          data: {
            hideTreasury: false,
            treasuryBalances: [{ branchId: 1, balance: "5000000.00" }],
          },
          isLoading: false,
        }),
      },
    },
  },
}));

describe("Task 7 UI: MyAdvanceSelfServiceCard & PendingAdvanceRequestsQueue", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    spies.linkedEmployee = {
      id: 101,
      name: "رامي العبيدي",
      branchId: 1,
      preferredPayoutMethod: "CARD",
    };
    spies.approveOnSuccess = null;
    vi.clearAllMocks();
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("hides MyAdvanceSelfServiceCard when user has no linkedEmployee and renders capacity + 2-field request trigger when linked", () => {
    spies.linkedEmployee = null;
    act(() => {
      root.render(<MyAdvanceSelfServiceCard />);
    });
    expect(host.textContent).toBe("");

    spies.linkedEmployee = {
      id: 101,
      name: "رامي العبيدي",
      branchId: 1,
      preferredPayoutMethod: "CARD",
    };
    act(() => {
      root.render(<MyAdvanceSelfServiceCard />);
    });
    expect(host.textContent).toContain("المتاح لطلب سلفة هذا الشهر");
    expect(host.textContent).toContain("1,900,000");
    const requestBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("طلب سلفة"),
    );
    expect(requestBtn).toBeDefined();
  });

  it("renders PendingAdvanceRequestsQueue with 1-click [اعتماد وصرف] and automatically calls printVoucherWithAudit on disbursement success", async () => {
    const onChanged = vi.fn().mockResolvedValue(undefined);
    act(() => {
      root.render(
        <PendingAdvanceRequestsQueue
          branchId={1}
          isOwner={true}
          currentUserId={1}
          currentUserName="المالك الرئيسي"
          branchMap={new Map([[1, "الفرع الرئيسي"]])}
          canApproveAndDisburse={true}
          canReview={true}
          onChanged={onChanged}
        />,
      );
    });

    expect(host.textContent).toContain("رامي العبيدي");
    expect(host.textContent).toContain("400,000");
    expect(host.textContent).toContain("ظرف عائلي طارئ");

    const approveDisburseBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("اعتماد وصرف"),
    );
    expect(approveDisburseBtn).toBeDefined();

    expect(spies.approveOnSuccess).toBeTypeOf("function");
    await act(async () => {
      await spies.approveOnSuccess?.({
        id: 77,
        advanceId: 901,
        receiptId: 501,
        voucherNumber: "PAY-1-00501",
        voucher: { id: 501, voucherNumber: "PAY-1-00501", branchId: 1 },
      });
    });

    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(spies.printVoucherWithAudit).toHaveBeenCalledTimes(1);
    expect(spies.printVoucherWithAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        receiptId: 501,
        mode: "thermal",
      }),
    );
  });
});
