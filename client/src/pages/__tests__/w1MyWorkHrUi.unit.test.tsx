// @vitest-environment jsdom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionRowModel } from "@shared/decisionRegistry";

(globalThis as unknown as { React: typeof React; IS_REACT_ACT_ENVIRONMENT: boolean }).React = React;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const uiState = vi.hoisted(() => ({
  url: "/my-work",
  inboxInputs: [] as Array<Record<string, unknown>>,
  inboxRows: [] as DecisionRowModel[],
  inboxKinds: [] as string[],
  isOwner: true,
  userId: 10,
  role: "admin",
  costVisible: true,
  canMap: {} as Record<string, boolean>,
  penaltiesData: [] as any[],
  contractsData: [] as any[],
  saleDetailsData: [] as any[],
  reversibleData: [] as any[],
  saleDetailsEnabled: false,
  printDetailsEnabled: false,
  resolveHistoricalMutate: vi.fn(),
  cancelContractMutate: vi.fn(),
  rejectLossRefundMutate: vi.fn(),
  lossRefundMutate: vi.fn(),
  invalidateSpy: vi.fn(async (..._args: unknown[]) => {}),
}));

vi.mock("wouter", async () => {
  const ReactModule = await import("react");
  return {
    useLocation: () => [uiState.url.split("?")[0] || "/my-work", vi.fn()] as const,
    useSearch: () => (uiState.url.includes("?") ? uiState.url.split("?")[1] : ""),
    Link: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
      ReactModule.createElement("a", { ...props, href }, children),
  };
});

vi.mock("@/components/PageHeader", async () => {
  const ReactModule = await import("react");
  return {
    PageHeader: ({ title }: { title: React.ReactNode }) => ReactModule.createElement("h1", null, title),
  };
});

vi.mock("@/components/ui/AppSelect", async () => {
  const ReactModule = await import("react");
  return {
    AppSelect: ({
      value,
      onValueChange,
      children,
      ...props
    }: React.SelectHTMLAttributes<HTMLSelectElement> & { onValueChange: (v: string) => void }) =>
      ReactModule.createElement(
        "select",
        {
          ...props,
          value,
          onChange: (e: React.ChangeEvent<HTMLSelectElement>) => onValueChange(e.target.value),
        },
        children,
      ),
  };
});

vi.mock("@/components/decision/DecisionRow", async () => {
  const ReactModule = await import("react");
  return {
    DecisionRow: ({ row }: { row: { id: number; kind: string; title: string } }) =>
      ReactModule.createElement(
        "div",
        { "data-testid": "decision-row", "data-kind": row.kind, "data-id": row.id },
        row.title,
      ),
  };
});

vi.mock("@/lib/realtime", () => ({
  useRealtimeEvent: () => {},
}));

vi.mock("@/lib/notify", () => ({
  notify: { ok: vi.fn(), err: vi.fn(), info: vi.fn() },
  errMsg: (e: unknown) => String(e ?? ""),
}));

vi.mock("@/lib/confirm", () => ({
  confirm: vi.fn(async () => true),
}));

vi.mock("@/lib/catalogPeopleOperationAccess", () => ({
  useCatalogPeopleOperationAccess: () => ({
    can: (path: string) => uiState.canMap[path] ?? true,
  }),
}));

vi.mock("@/lib/digitalGiftOperationAccess", () => ({
  useDigitalGiftOperationAccess: () => ({
    can: (path: string) => uiState.canMap[path] ?? true,
    costVisible: () => uiState.costVisible,
    query: (_path: string, q: unknown) => q,
  }),
}));

vi.mock("@/lib/printing/printHrDecisionAndPayrollSheet", () => ({
  printHrDecisionNotice: vi.fn(),
}));

vi.mock("@/components/hr/PenaltyIssueDialog", () => ({
  PenaltyIssueDialog: () => null,
}));

vi.mock("@/components/hr/PenaltyWaiveDialog", () => ({
  PenaltyWaiveDialog: () => null,
}));

vi.mock("@/components/digitalCards/DigitalRefundTenderFields", () => ({
  DigitalRefundTenderFields: () => null,
}));

vi.mock("@/lib/trpc", () => {
  const utils = {
    hrEnterprise: {
      penalties: { list: { invalidate: (...args: unknown[]) => uiState.invalidateSpy(...args) } },
      contracts: { list: { invalidate: (...args: unknown[]) => uiState.invalidateSpy(...args) } },
    },
    payroll: { list: { invalidate: (...args: unknown[]) => uiState.invalidateSpy(...args) } },
    employees: { get: { invalidate: (...args: unknown[]) => uiState.invalidateSpy(...args) } },
    decisions: { inbox: { invalidate: (...args: unknown[]) => uiState.invalidateSpy(...args) } },
    digitalCards: {
      sales: { saleDetails: { invalidate: vi.fn() } },
      reversal: { reversible: { invalidate: vi.fn() } },
    },
    sales: { get: { invalidate: vi.fn() } },
  };
  return {
    trpc: {
      useUtils: () => utils,
      auth: {
        me: {
          useQuery: () => ({
            data: {
              id: uiState.userId,
              role: uiState.role,
              isOwner: uiState.isOwner,
              permissionsOverride: null,
            },
            isLoading: false,
            isError: false,
          }),
        },
      },
      branches: {
        list: { useQuery: () => ({ data: [{ id: 1, name: "الفرع الرئيسي" }], isLoading: false, isError: false }) },
      },
      decisions: {
        inbox: {
          useQuery: (input: Record<string, unknown>) => {
            uiState.inboxInputs.push(input);
            return {
              data: {
                rows: uiState.inboxRows,
                total: uiState.inboxRows.length,
                totalIsExact: true,
                hasMore: false,
                kinds: uiState.inboxKinds,
                failedSources: [],
                truncatedSources: [],
                nextPageCursor: null,
              },
              isLoading: false,
              isError: false,
              isFetching: false,
              refetch: vi.fn(async () => ({})),
            };
          },
        },
      },
      notifications: {
        list: { useQuery: () => ({ data: { rows: [], unreadCount: 0 }, isLoading: false, isError: false, isFetching: false, refetch: vi.fn() }) },
        markRead: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      },
      announcements: {
        mine: { useQuery: () => ({ data: { rows: [], unreadCount: 0 }, isLoading: false, isError: false, isFetching: false, refetch: vi.fn() }) },
        markRead: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        acknowledge: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      },
      storeAdmin: {
        orders: {
          myOrders: { useQuery: () => ({ data: [], isLoading: false, isError: false, refetch: vi.fn() }) },
        },
      },
      payroll: {
        historicalPenaltyPreview: { useQuery: () => ({ data: null, isLoading: false, isError: false }) },
        attestHistoricalPenalty: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      },
      hrEnterprise: {
        penalties: {
          list: {
            useQuery: () => ({
              data: uiState.penaltiesData,
              isLoading: false,
              isError: false,
            }),
          },
          approve: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
          cancel: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
          resolveHistoricalAttestation: {
            useMutation: (opts?: { onSuccess?: (r: unknown, vars: unknown) => void }) => ({
              mutate: (vars: unknown) => {
                uiState.resolveHistoricalMutate(vars);
                opts?.onSuccess?.({ id: (vars as { id: number }).id }, vars);
              },
              isPending: false,
            }),
          },
        },
        contracts: {
          list: {
            useQuery: () => ({
              data: uiState.contractsData,
              isLoading: false,
              isError: false,
            }),
          },
          create: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
          approve: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
          renew: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
          terminate: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
          cancel: {
            useMutation: (opts?: { onSuccess?: () => void }) => ({
              mutate: (vars: unknown) => {
                uiState.cancelContractMutate(vars);
                opts?.onSuccess?.();
              },
              isPending: false,
            }),
          },
        },
      },
      employees: {
        get: { useQuery: () => ({ data: { salary: "1000000", allowances: "0", position: "محاسب" } }) },
      },
      digitalCards: {
        sales: {
          saleDetails: {
            useQuery: (_input: unknown, opts?: { enabled?: boolean }) => {
              uiState.saleDetailsEnabled = Boolean(opts?.enabled);
              return { data: uiState.saleDetailsData, isLoading: false, isError: false };
            },
          },
          printDetails: {
            useQuery: (_input: unknown, opts?: { enabled?: boolean }) => {
              uiState.printDetailsEnabled = Boolean(opts?.enabled);
              return { data: [], isLoading: false, isError: false };
            },
          },
        },
        reversal: {
          reversible: {
            useQuery: () => ({ data: uiState.reversibleData, isLoading: false, isError: false, isFetching: false, error: null }),
          },
          approve: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
          requestLossRefund: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
          lossRefund: { useMutation: () => ({ mutate: uiState.lossRefundMutate, isPending: false }) },
          rejectLossRefund: { useMutation: () => ({ mutate: uiState.rejectLossRefundMutate, isPending: false }) },
          withdrawLossRefund: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        },
      },
    },
  };
});

import MyWork from "@/pages/MyWork";
import { EmployeePenaltiesTab } from "@/components/hr/EmployeePenaltiesTab";
import { EmployeeContractsTab } from "@/components/hr/EmployeeContractsTab";
import { InvoiceDigitalCards } from "@/components/digitalCards/InvoiceDigitalCards";

function makeDecisionRow(overrides: Partial<DecisionRowModel>): DecisionRowModel {
  return {
    kind: "hrEnterprise.penalty.approve",
    id: 1,
    title: "قرار تجريبي",
    subkind: null,
    party: null,
    amount: null,
    currency: "IQD",
    branchId: 1,
    branchName: "الفرع الرئيسي",
    requestedBy: 2,
    requestedByName: "محاسب",
    requestedAt: new Date("2026-12-01T10:00:00Z").toISOString(),
    ageHours: 5,
    sla: { hours: 24, remainingHours: 19, breached: false },
    href: "/hr/employees/1?tab=penalties",
    allowedActions: ["APPROVE", "REJECT"],
    expectedVersion: null,
    confirmations: [],
    requiredReference: null,
    rejectReason: "REQUIRED",
    approveReason: "OPTIONAL",
    reasonMinLength: 3,
    approveBlockedReason: null,
    approveVariants: [],
    summaryItems: [],
    reason: null,
    trigger: null,
    ...overrides,
  };
}

function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("PR-1 Wave 1.1 UI regressions (MyWork, HR Penalties, HR Contracts, Digital Cards)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    uiState.url = "/my-work";
    uiState.inboxInputs = [];
    uiState.inboxRows = [];
    uiState.inboxKinds = [];
    uiState.isOwner = true;
    uiState.userId = 10;
    uiState.role = "admin";
    uiState.costVisible = true;
    uiState.canMap = {};
    uiState.penaltiesData = [];
    uiState.contractsData = [];
    uiState.saleDetailsData = [];
    uiState.reversibleData = [];
    uiState.saleDetailsEnabled = false;
    uiState.printDetailsEnabled = false;
    uiState.resolveHistoricalMutate.mockReset();
    uiState.cancelContractMutate.mockReset();
    uiState.rejectLossRefundMutate.mockReset();
    uiState.lossRefundMutate.mockReset();
    uiState.invalidateSpy.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("MyWork keeps all kind filter chips visible via unfiltered chip query while sending kind to server for pagination", () => {
    uiState.inboxKinds = ["hrEnterprise.penalty.approve", "hrEnterprise.contract.approve"];
    uiState.inboxRows = [
      makeDecisionRow({ id: 101, kind: "hrEnterprise.penalty.approve", title: "عقوبة موظف #101" }),
      makeDecisionRow({ id: 102, kind: "hrEnterprise.penalty.approve", title: "عقوبة موظف #102" }),
      makeDecisionRow({ id: 201, kind: "hrEnterprise.contract.approve", title: "عقد موظف #201" }),
    ];

    act(() => root.render(<MyWork />));

    const chips = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('[aria-label="فرز سريع"] button'));
    const decisionRows = () =>
      Array.from(host.querySelectorAll<HTMLElement>('[data-testid="decision-row"]'));

    expect(decisionRows()).toHaveLength(3);
    // Chips: الكل (3), متأخر (0), اعتماد عقوبة (2), اعتماد عقد (1)
    expect(chips().length).toBe(4);

    const contractChip = chips().find((b) => b.textContent?.includes("عقد"));
    expect(contractChip).toBeTruthy();

    act(() => contractChip!.click());

    // Displayed rows narrow to the 1 contract row
    expect(decisionRows()).toHaveLength(1);
    expect(decisionRows()[0]?.dataset.kind).toBe("hrEnterprise.contract.approve");
    // ALL 4 chips remain visible with original unfiltered counts!
    expect(chips().length).toBe(4);
    expect(chips().some((b) => b.textContent?.includes("عقوبة"))).toBe(true);
    // Server receives kind filter on the paginated inbox query AND unfiltered chip metadata query keeps chips intact
    expect(
      uiState.inboxInputs.some((input) => input.kind === "hrEnterprise.contract.approve"),
    ).toBe(true);
    expect(
      uiState.inboxInputs.some((input) => input.kind == null),
    ).toBe(true);
  });

  it("EmployeePenaltiesTab wraps table in ScrollTableShell, constrains status/allocation cells, and lets Owner resolve historical attestations", () => {
    uiState.isOwner = true;
    uiState.penaltiesData = [
      {
        id: 55,
        employeeId: 9,
        penaltyType: "SALARY_DEDUCTION",
        decisionNumber: "PEN-HIST-55",
        decisionDate: "2026-08-15",
        deductionDays: "1",
        deductionAmount: "50000.00",
        reason: "تأخير متكرر",
        status: "DRAFT",
        payrollRunId: null,
        historicalAttestation: { status: "NEEDS_RECONCILIATION", period: "2026-08" },
      },
      {
        id: 56,
        employeeId: 9,
        penaltyType: "SALARY_DEDUCTION",
        decisionNumber: "PEN-HIST-56",
        decisionDate: "2026-07-10",
        deductionDays: "1",
        deductionAmount: "25000.00",
        reason: "حسم تاريخي سابق",
        status: "APPLIED",
        payrollRunId: null,
        historicalAttestation: {
          status: "RESOLVED",
          period: "2026-07",
          resolution: "MARK_APPLIED_HISTORICAL",
          note: "تمت مطابقة السند والخزينة",
        },
      },
    ];

    act(() => root.render(<EmployeePenaltiesTab employeeId={9} />));

    // Wrapped in ScrollTableShell
    expect(host.querySelector("[data-column-visibility-host]")).toBeTruthy();

    // 6th (Payroll Allocation) & 8th (Status) cells constrained with max-w-[240px] whitespace-normal
    const firstRowCells = host.querySelectorAll("tbody tr:first-child td");
    expect(firstRowCells[5]?.className).toContain("max-w-[240px]");
    expect(firstRowCells[5]?.className).toContain("whitespace-normal");
    expect(firstRowCells[7]?.className).toContain("max-w-[240px]");
    expect(firstRowCells[7]?.className).toContain("whitespace-normal");

    // Resolved row badge
    expect(host.textContent).toContain("مطابقة تاريخية محسومة");

    // Owner action button visible on NEEDS_RECONCILIATION row
    const resolveBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("حسم المطابقة التاريخية"),
    );
    expect(resolveBtn).toBeTruthy();

    act(() => resolveBtn!.click());

    // Dialog shows both options
    expect(document.body.textContent).toContain("تثبيت وإغلاق كمطابقة تاريخية");
    expect(document.body.textContent).toContain("إلغاء المسودة التاريخية");

    const noteInput = document.body.querySelector<HTMLTextAreaElement>("#historical-resolve-note");
    expect(noteInput).toBeTruthy();
    act(() => setFieldValue(noteInput!, "تمت مطابقة السند والخزينة يدوياً"));

    const confirmBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "تثبيت وإغلاق كمطابقة تاريخية",
    );
    expect(confirmBtn).toBeTruthy();
    expect(confirmBtn!.disabled).toBe(false);

    act(() => confirmBtn!.click());

    expect(uiState.resolveHistoricalMutate).toHaveBeenCalledWith({
      id: 55,
      resolution: "MARK_APPLIED_HISTORICAL",
      note: "تمت مطابقة السند والخزينة يدوياً",
    });
  });

  it("EmployeePenaltiesTab hides Owner historical resolution button from non-owner", () => {
    uiState.isOwner = false;
    uiState.penaltiesData = [
      {
        id: 55,
        employeeId: 9,
        penaltyType: "SALARY_DEDUCTION",
        decisionNumber: "PEN-HIST-55",
        decisionDate: "2026-08-15",
        deductionDays: "1",
        deductionAmount: "50000.00",
        reason: "تأخير",
        status: "DRAFT",
        payrollRunId: null,
        historicalAttestation: { status: "NEEDS_RECONCILIATION", period: "2026-08" },
      },
    ];

    act(() => root.render(<EmployeePenaltiesTab employeeId={9} />));

    expect(host.textContent).toContain("لا تتاح الإجراءات قبل المطابقة");
    expect(host.textContent).not.toContain("حسم المطابقة التاريخية");
  });

  it("EmployeeContractsTab renders cancel-draft button on unapproved DRAFT and submits reason via dialog", () => {
    uiState.contractsData = [
      {
        id: 88,
        contractType: "FULL_TIME",
        contractNumber: "CNT-88",
        startDate: "2026-12-01",
        endDate: null,
        probationEndDate: null,
        basicSalary: "900000",
        status: "DRAFT",
        displayStatus: "DRAFT",
        approvedAt: null,
      },
      {
        id: 89,
        contractType: "FIXED_TERM",
        contractNumber: "CNT-89",
        startDate: "2026-11-01",
        endDate: null,
        probationEndDate: null,
        basicSalary: "850000",
        status: "TERMINATED",
        displayStatus: "TERMINATED",
        approvedAt: null,
      },
    ];

    act(() => root.render(<EmployeeContractsTab employeeId={9} />));

    expect(host.textContent).toContain("دوام كامل");
    expect(host.textContent).toContain("مسودة ملغاة");

    const cancelDraftBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("إلغاء المسودة"),
    );
    expect(cancelDraftBtn).toBeTruthy();

    act(() => cancelDraftBtn!.click());

    const reasonInput = document.body.querySelector<HTMLTextAreaElement>("#cancel-draft-reason");
    expect(reasonInput).toBeTruthy();
    act(() => setFieldValue(reasonInput!, "مسودة مكررة بالخطأ"));

    const confirmBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("تأكيد إلغاء المسودة"),
    );
    expect(confirmBtn).toBeTruthy();
    expect(confirmBtn!.disabled).toBe(false);

    act(() => confirmBtn!.click());

    expect(uiState.cancelContractMutate).toHaveBeenCalledWith({
      id: 88,
      reason: "مسودة مكررة بالخطأ",
    });
  });

  it("InvoiceDigitalCards allows admin read without costVisible and enforces owner-only SOD exemption on loss refunds", () => {
    uiState.role = "admin";
    uiState.isOwner = false;
    uiState.userId = 77;
    uiState.costVisible = false;
    uiState.saleDetailsData = [
      {
        id: 301,
        offeringName: "كرت زين 10",
        offeringType: "TELECOM_CARD",
        settlementMode: "PREPAID",
        sellPrice: "15000",
        providerShare: "14000",
        profit: "1000",
        providerReference: "REF-301",
        fulfillmentStatus: "LOSS_REFUND_PENDING",
        studentName: null,
        studentPhone: null,
      },
    ];
    uiState.reversibleData = [
      {
        id: 301,
        sellPrice: "15000",
        providerReference: "REF-301",
        studentName: null,
        settlementMode: "PREPAID",
        fulfillmentStatus: "LOSS_REFUND_PENDING",
        lossRefundRequestedBy: 77,
        lossRefundReason: "بطاقة تالفة",
        pendingRefund: null,
        refundQuote: {
          kind: "LOSS_REFUND",
          detailIds: [301],
          originalMethod: "CASH",
          amount: "15000",
          evidence: null,
        },
      },
    ];

    act(() => root.render(<InvoiceDigitalCards invoiceId={500} />));

    // Manager/admin with costVisible() === false STILL reads admin saleDetails (not blocked)
    expect(uiState.saleDetailsEnabled).toBe(true);
    expect(uiState.printDetailsEnabled).toBe(false);
    // Cost columns remain hidden by showCost
    expect(host.textContent).not.toContain("حصة المزوّد");
    expect(host.textContent).toContain("رد خسارة بانتظار الاعتماد");

    // Open reversal dialog and select own pending loss refund
    const reverseBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("عكس بطاقة"),
    );
    expect(reverseBtn).toBeTruthy();
    act(() => reverseBtn!.click());

    const checkbox = document.body.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).toBeTruthy();
    act(() => checkbox!.click());

    // Non-owner admin (role="admin", isOwner=false) MUST be blocked from approving/rejecting own request
    expect(document.body.textContent).toContain("لا تعتمد طلباً قدّمتَه بنفسك");
    const rejectBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "رفض الطلب",
    );
    expect(rejectBtn?.disabled).toBe(true);
  });
});
