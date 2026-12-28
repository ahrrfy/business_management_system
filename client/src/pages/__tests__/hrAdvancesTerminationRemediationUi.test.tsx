// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PayrollPreflightReadiness } from "@shared/hr";
import { EmployeeEnterpriseOperationsTab } from "@/components/hr/EmployeeEnterpriseOperationsTab";
import EmployeeAdvances from "@/pages/EmployeeAdvances";
import Payroll from "@/pages/Payroll";
import EmployeeDetail from "@/pages/EmployeeDetail";
import HrRemediation from "@/pages/HrRemediation";

const uiState = vi.hoisted(() => ({
  me: {
    id: 7,
    role: "admin",
    isOwner: true,
    branchId: 1,
    name: "مالك الاختبار",
  },
  search: "?period=2026-11",
  advancesRows: [] as Array<Record<string, unknown>>,
  advanceCapacity: {
    employeeId: 5,
    branchId: 1,
    period: "2026-11",
    asOf: "2026-11-20",
    earnedCompensation: "374275.00",
    approvedAdditions: "0.00",
    mandatoryDeductions: "0.00",
    existingSalaryAdvances: "0.00",
    otherEmployeeDeductions: "0.00",
    reservedRequests: "0.00",
    maxAvailable: "374275.00",
    blocked: false,
    blockers: [] as string[],
    warnings: [] as string[],
    excludedAttendanceDates: [] as string[],
  },
  preflightData: {
    period: "2026-11",
    pendingLoanRequests: [],
    pendingAdvanceReceipts: [],
    pendingTerminations: [],
    zeroAttendanceExemptEmployees: [],
    terminatedInDraftEmployees: [],
    hasBlockers: false,
  } as PayrollPreflightReadiness,
  employeeData: null as Record<string, unknown> | null,
  auditData: null as Record<string, unknown> | null,
  confirmResult: true,
  confirmMock: vi.fn(async () => true),
  reviewMutate: vi.fn(),
  advanceGrantMutate: vi.fn(),
  approveMutate: vi.fn(),
  resolveExpiredMutateAsync: vi.fn(async () => ({ action: "CANCEL" })),
  reverseItemMutate: vi.fn(),
  remediateRetroMutate: vi.fn(),
  cancelOrphanMutate: vi.fn(),
  cancelTermMutate: vi.fn(),
  auditRefetch: vi.fn(async () => ({})),
  notifyOk: vi.fn(),
  notifyErr: vi.fn(),
}));

vi.mock("@/lib/catalogPeopleOperationAccess", () => ({
  useCatalogPeopleOperationAccess: () => ({ can: () => true }),
}));
vi.mock("@shared/permissions", () => ({
  moduleAccessAllowed: () => true,
}));
vi.mock("@/lib/confirm", () => ({
  confirm: uiState.confirmMock,
  confirmDelete: vi.fn(async () => true),
}));
vi.mock("@/lib/notify", () => ({
  notify: { ok: uiState.notifyOk, err: uiState.notifyErr },
}));
vi.mock("@/lib/countQueue", () => ({
  newClientRequestId: () => "e2e-ui-req-000001",
}));
vi.mock("wouter", () => ({
  useSearch: () => uiState.search,
  useLocation: () => ["/hr/employees/37", vi.fn()],
  useParams: () => ({ id: "37" }),
  Link: ({
    children,
    href,
    className,
  }: {
    children?: React.ReactNode;
    href: string;
    className?: string;
  }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));
vi.mock("@/components/PageHeader", () => ({
  PageHeader: ({
    title,
    description,
    actions,
  }: {
    title: React.ReactNode;
    description?: React.ReactNode;
    actions?: React.ReactNode;
  }) => (
    <header>
      <h1>{title}</h1>
      {description ? <p>{description}</p> : null}
      {actions ? <div>{actions}</div> : null}
    </header>
  ),
}));
vi.mock("@/components/data-table/DataTable", () => ({
  DataTable: ({
    data,
    columns,
    emptyState,
  }: {
    data: Array<Record<string, unknown>>;
    columns: Array<{
      id?: string;
      accessorKey?: string;
      cell?: (ctx: {
        row: { original: Record<string, unknown> };
      }) => React.ReactNode;
    }>;
    emptyState?: React.ReactNode;
  }) => (
    <div data-testid="ui-datatable">
      {data.length === 0 && emptyState ? <div>{emptyState}</div> : null}
      {data.map((row, idx) => (
        <div key={idx} data-testid="ui-datatable-row">
          {columns.map((col, cIdx) => (
            <div key={col.id ?? col.accessorKey ?? cIdx}>
              {col.cell
                ? col.cell({ row: { original: row } })
                : String(row[col.accessorKey ?? ""] ?? "")}
            </div>
          ))}
        </div>
      ))}
    </div>
  ),
}));
vi.mock("@/components/ui/AppSelect", () => ({
  AppSelect: ({
    children,
    value,
    onValueChange,
    id,
    className,
    "aria-label": ariaLabel,
  }: {
    children?: React.ReactNode;
    value?: string;
    onValueChange: (val: string) => void;
    id?: string;
    className?: string;
    "aria-label"?: string;
  }) => (
    <select
      id={id}
      className={className}
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      {children}
    </select>
  ),
}));
vi.mock("@/components/ui/dialog", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  return {
    Dialog: ({
      open,
      children,
    }: {
      open: boolean;
      children?: React.ReactNode;
    }) => (open ? <div role="dialog">{children}</div> : null),
    DialogContent: Pass,
    DialogDescription: Pass,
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
vi.mock("@/components/form/ScopedBranchSelect", () => ({
  canUserCrossBranches: (u?: { isOwner?: boolean }) => Boolean(u?.isOwner),
  resolveScopedBranchFilter: () => undefined,
  ScopedBranchSelect: () => <div data-testid="branch-select" />,
}));
vi.mock("@/components/list", () => ({
  ListToolbar: ({
    add,
    filters,
  }: {
    add?: { label: string; onClick: () => void };
    filters?: React.ReactNode;
  }) => (
    <div>
      {add ? (
        <button type="button" onClick={add.onClick}>
          {add.label}
        </button>
      ) : null}
      {filters}
    </div>
  ),
  FilterField: ({
    children,
    label,
  }: {
    children?: React.ReactNode;
    label: string;
  }) => (
    <label>
      <span>{label}</span>
      {children}
    </label>
  ),
}));
vi.mock("@/components/hr/EmployeeAdvanceRepaymentPanel", () => ({
  EmployeeAdvanceRepaymentPanel: () => null,
}));
vi.mock("@/components/hr/PendingAdvanceRequestsQueue", () => ({
  PendingAdvanceRequestsQueue: () => null,
}));
vi.mock("@/components/hr/EmployeeCompensationHubTab", () => ({
  EmployeeCompensationHubTab: () => null,
}));
vi.mock("@/components/hr/EmployeeTransfersPanel", () => ({
  EmployeeTransfersPanel: () => null,
}));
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
vi.mock("@/components/BarcodeDisplay", () => ({ BarcodeDisplay: () => null }));
vi.mock("@/components/hr/DeviceLinkCard", () => ({ DeviceLinkCard: () => null }));
vi.mock("@/components/hr/EmployeeStatementCard", () => ({
  EmployeeStatementCard: () => null,
}));
vi.mock("@/components/hr/EmployeeDocumentsTab", () => ({
  EmployeeDocumentsTab: () => null,
}));
vi.mock("@/components/hr/EmployeeContractsTab", () => ({
  EmployeeContractsTab: () => null,
}));
vi.mock("@/components/hr/EmployeeCustodyTab", () => ({
  EmployeeCustodyTab: () => null,
}));
vi.mock("@/components/hr/EmployeePenaltiesTab", () => ({
  EmployeePenaltiesTab: () => null,
}));
vi.mock("@/components/UsagePanel", () => ({ UsagePanel: () => null }));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      payroll: {
        advancesList: { invalidate: vi.fn() },
        advanceBalance: { invalidate: vi.fn() },
        list: { invalidate: vi.fn() },
        get: { invalidate: vi.fn() },
        preflightReadiness: { invalidate: vi.fn() },
        commissionReadiness: { invalidate: vi.fn() },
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
        useQuery: () => ({ data: uiState.me, isLoading: false }),
      },
    },
    branches: {
      list: {
        useQuery: () => ({
          data: [{ id: 1, name: "الفرع الرئيسي" }],
        }),
      },
    },
    treasury: {
      getOpenShifts: {
        useQuery: () => ({
          data: [{ shiftId: 44, userName: "أمين الصندوق", branchId: 1, status: "OPEN" }],
        }),
      },
    },
    employees: {
      formOptions: { useQuery: () => ({ data: { managers: [] } }) },
      list: {
        useQuery: () => ({
          data: {
            rows: [
              {
                id: 5,
                fullName: "علي حامد مدحت الطائي",
                branchId: 1,
                branchName: "الفرع الرئيسي",
              },
            ],
          },
        }),
      },
      get: {
        useQuery: () => ({
          data: uiState.employeeData,
          isLoading: false,
          error: null,
        }),
      },
      usage: { useQuery: () => ({ data: null }) },
      setStatus: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      delete: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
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
      leaveEncashment: {
        preview: { useQuery: () => ({ data: undefined }) },
      },
      loans: {
        request: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        requestAndDisburse: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
        review: {
          useMutation: () => ({ mutate: uiState.reviewMutate, isPending: false }),
        },
        cancel: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        disburseReadiness: {
          useQuery: () => ({ data: undefined, isLoading: false }),
        },
        disburse: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        listExpired: {
          useQuery: () => ({ data: [], isLoading: false }),
        },
        resolveExpired: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
      },
    },
    payroll: {
      advancesList: {
        useQuery: () => ({
          data: uiState.advancesRows,
          isLoading: false,
          isFetching: false,
          isError: false,
          refetch: vi.fn(),
        }),
      },
      advanceBalance: {
        useQuery: () => ({
          data: {
            balance: "0.00",
            activeCount: 0,
            capacity: uiState.advanceCapacity,
          },
          isFetching: false,
          isError: false,
        }),
      },
      advanceGrant: {
        useMutation: () => ({
          mutate: uiState.advanceGrantMutate,
          isPending: false,
        }),
      },
      advanceCancel: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false }),
      },
      advanceWaiveShortage: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false }),
      },
      deferInstallment: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false }),
      },
      list: {
        useQuery: () => ({
          data: [
            {
              id: 10,
              period: "2026-11",
              status: "draft",
              employeeCount: 1,
            },
          ],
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
                employeeName: "علي حامد مدحت الطائي",
                payType: "monthly",
                baseSalary: "358524.00",
                allowances: "0.00",
                overtime: "15751.00",
                deductions: "0.00",
                net: "374275.00",
                hoursWorked: "208",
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
      preflightReadiness: {
        useQuery: () => ({
          data: uiState.preflightData,
          isLoading: false,
          isError: false,
          refetch: vi.fn(),
        }),
      },
      generate: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      approve: {
        useMutation: () => ({
          mutate: uiState.approveMutate,
          isPending: false,
        }),
      },
      cancel: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      updateItem: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      legalSettings: { useQuery: () => ({ data: undefined }) },
    },
    hrRemediation: {
      dryRunAudit: {
        useQuery: (_input: unknown, opts?: { enabled?: boolean }) => ({
          data: opts?.enabled ? uiState.auditData : undefined,
          isError: false,
          isFetching: false,
          refetch: uiState.auditRefetch,
        }),
      },
      resolveExpiredAdvance: {
        useMutation: () => ({
          mutateAsync: uiState.resolveExpiredMutateAsync,
          isPending: false,
        }),
      },
      reversePaidPayrollItem: {
        useMutation: () => ({
          mutate: uiState.reverseItemMutate,
          isPending: false,
        }),
      },
      remediateRetroactiveTermination: {
        useMutation: () => ({
          mutate: uiState.remediateRetroMutate,
          isPending: false,
        }),
      },
      cancelOrphanPendingTerminations: {
        useMutation: () => ({
          mutate: uiState.cancelOrphanMutate,
          isPending: false,
        }),
      },
    },
    promotions: {
      cancelTermination: {
        useMutation: () => ({
          mutate: uiState.cancelTermMutate,
          isPending: false,
        }),
      },
    },
  },
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

function setControlValue(
  el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
) {
  const proto =
    el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function readUiSource(relPath: string): string {
  return readFileSync(
    path.resolve(import.meta.dirname, "..", "..", relPath),
    "utf8",
  );
}

function readRouterSource(name: string): string {
  return readFileSync(
    path.resolve(import.meta.dirname, "..", "..", "..", "..", "server", "routers", name),
    "utf8",
  );
}

describe("HR Advances, Payroll, Termination & Remediation UI E2E (Layer 1)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    uiState.me = {
      id: 7,
      role: "admin",
      isOwner: true,
      branchId: 1,
      name: "مالك الاختبار",
    };
    uiState.search = "?period=2026-11";
    uiState.advancesRows = [];
    uiState.employeeData = null;
    uiState.auditData = null;
    uiState.preflightData = {
      period: "2026-11",
      pendingLoanRequests: [],
      pendingAdvanceReceipts: [],
      pendingTerminations: [],
      zeroAttendanceExemptEmployees: [],
      terminatedInDraftEmployees: [],
      hasBlockers: false,
    };
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("T1-F2-04: EmployeeEnterpriseOperationsTab shows Owner self-created approve/reject buttons and renders 3-step stepper badges across lifecycle states", async () => {
    uiState.advancesRows = [
      {
        rowKey: "request:501",
        id: 501,
        requestId: 501,
        employeeId: 5,
        employeeName: "علي حامد مدحت الطائي",
        branchId: 1,
        amount: "50000.00",
        remaining: "0.00",
        monthlyDeduction: "50000.00",
        sourceType: "SALARY_ADVANCE",
        payrollPeriod: "2026-11",
        status: "PENDING_APPROVAL",
        workflowStatus: "PENDING",
        financiallyDisbursed: false,
        receiptId: null,
        note: "طلب من المالك",
        createdBy: 7,
        grantedAt: "2026-11-15T10:00:00Z",
        voucherNumber: null,
      },
      {
        rowKey: "request:502",
        id: 502,
        requestId: 502,
        employeeId: 5,
        employeeName: "علي حامد مدحت الطائي",
        branchId: 1,
        amount: "10000.00",
        remaining: "0.00",
        monthlyDeduction: "10000.00",
        sourceType: "SALARY_ADVANCE",
        payrollPeriod: "2026-11",
        status: "APPROVED",
        workflowStatus: "APPROVED",
        financiallyDisbursed: false,
        receiptId: null,
        note: "معتمد جاهز للصرف",
        createdBy: 7,
        grantedAt: "2026-11-16T10:00:00Z",
        voucherNumber: null,
      },
      {
        rowKey: "advance:503",
        id: 503,
        requestId: null,
        employeeId: 5,
        employeeName: "علي حامد مدحت الطائي",
        branchId: 1,
        amount: "4000.00",
        remaining: "4000.00",
        monthlyDeduction: "4000.00",
        sourceType: "SALARY_ADVANCE",
        payrollPeriod: "2026-11",
        status: "ACTIVE",
        workflowStatus: "ACTIVE",
        financiallyDisbursed: true,
        receiptId: 910,
        note: "مصروفة فعلياً",
        createdBy: 7,
        grantedAt: "2026-11-17T10:00:00Z",
        voucherNumber: "PV-1-10",
      },
    ];

    uiState.me = { id: 7, role: "admin", isOwner: true, branchId: 1, name: "المالك" };
    await act(async () =>
      root.render(
        <EmployeeEnterpriseOperationsTab
          employeeId={5}
          branchId={1}
          currentUserId={7}
        />,
      ),
    );

    const buttons = Array.from(host.querySelectorAll("button")).map((b) =>
      b.textContent?.trim(),
    );
    expect(buttons).toContain("موافقة");
    expect(buttons).toContain("رفض");
    expect(buttons).toContain("فحص وصرف");
    expect(host.textContent).toContain("1. طلب سلفة");
    expect(host.textContent).toContain("2. اعتماد الطلب");
    expect(host.textContent).toContain("3. صرف نقدي");
    expect(host.textContent).toContain("بانتظار الاعتماد — بلا أثر مالي");
    expect(host.textContent).toContain("معتمدة ولم تُصرف");
    expect(host.textContent).toContain("مصروفة — تخصم كاملة في شهر 2026-11");

    // Non-owner hides self-approval buttons on createdBy === effectiveUserId
    uiState.me = {
      id: 7,
      role: "manager",
      isOwner: false,
      branchId: 1,
      name: "مدير",
    };
    await act(async () =>
      root.render(
        <EmployeeEnterpriseOperationsTab
          employeeId={5}
          branchId={1}
          currentUserId={7}
        />,
      ),
    );
    const nonOwnerButtons = Array.from(host.querySelectorAll("button")).map((b) =>
      b.textContent?.trim(),
    );
    expect(nonOwnerButtons).not.toContain("موافقة");
    expect(nonOwnerButtons).not.toContain("رفض");
  });

  it("T1-F2-05: EmployeeAdvances dialog preserves capacity contract (#adv-emp, #adv-amount, حد السلفة الشهرية المتاح, تسجيل الطلب) and shows Owner 1-step TREASURY option", async () => {
    // 1) Non-owner view: request-only mode yields "تسجيل الطلب"
    uiState.me = {
      id: 20,
      role: "manager",
      isOwner: false,
      branchId: 1,
      name: "مدير فرع",
    };
    await act(async () => root.render(<EmployeeAdvances />));
    const openBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("منح سلفة"),
    )!;
    await act(async () => openBtn.click());

    const empSelect = host.querySelector("#adv-emp") as HTMLSelectElement;
    expect(empSelect).not.toBeNull();
    await act(async () => setControlValue(empSelect, "5"));
    expect(host.textContent).toContain("حد السلفة الشهرية المتاح");
    expect(host.textContent).toContain("374,275");
    expect(host.querySelector("#adv-amount")).not.toBeNull();
    const nonOwnerModeSelect = host.querySelector("#adv-exec-mode") as HTMLSelectElement;
    expect(nonOwnerModeSelect).not.toBeNull();
    await act(async () => setControlValue(nonOwnerModeSelect, "REQUEST_ONLY"));
    expect(
      Array.from(host.querySelectorAll("button")).some((b) =>
        b.textContent?.includes("تسجيل الطلب"),
      ),
    ).toBe(true);

    // 2) Owner view: shows #adv-exec-mode + #adv-grant-bucket with TREASURY option & immediate disbursement
    uiState.me = {
      id: 1,
      role: "admin",
      isOwner: true,
      branchId: 1,
      name: "المالك",
    };
    await act(async () => root.render(<EmployeeAdvances />));

    const modeSelect = host.querySelector("#adv-exec-mode") as HTMLSelectElement;
    expect(modeSelect).not.toBeNull();
    expect(modeSelect.textContent).toContain("تسجيل طلب فقط");
    expect(modeSelect.textContent).toContain("تنفيذ وصرف فوري ذرّي");

    await act(async () => setControlValue(modeSelect, "REQUEST_AND_DISBURSE"));
    const bucketSelect = host.querySelector(
      "#adv-grant-bucket",
    ) as HTMLSelectElement;
    expect(bucketSelect).not.toBeNull();
    expect(bucketSelect.textContent).toContain("خزينة الفرع (صلاحية المالك)");
    expect(bucketSelect.textContent).toContain("درج ورديتي المفتوحة");
    await act(async () => setControlValue(bucketSelect, "TREASURY"));

    const amtField = host.querySelector("#adv-amount") as HTMLInputElement;
    await act(async () => setControlValue(amtField, "50000"));
    const submitImmediateBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("اعتماد وصرف فوري"),
    );
    expect(submitImmediateBtn).toBeDefined();
    expect(submitImmediateBtn?.hasAttribute("disabled")).toBe(false);
  });

  it("T1-F4-05: Payroll page renders PayrollPreflightBanner with pending loans & receipts and blocks approve button", async () => {
    uiState.preflightData = {
      period: "2026-11",
      pendingLoanRequests: [
        {
          requestId: 501,
          employeeId: 5,
          employeeName: "علي حامد مدحت الطائي",
          branchId: 1,
          amount: "114000.00",
          status: "PENDING",
          payrollPeriod: "2026-11",
          receiptId: null,
          reason: "سلفة",
          createdAt: "2026-11-15T10:00:00Z",
        },
        {
          requestId: 502,
          employeeId: 32,
          employeeName: "سيف علي هندي الخالدي",
          branchId: 1,
          amount: "10000.00",
          status: "APPROVED",
          payrollPeriod: "2026-11",
          receiptId: null,
          reason: null,
          createdAt: "2026-11-18T10:00:00Z",
        },
      ],
      pendingAdvanceReceipts: [
        {
          receiptId: 901,
          referenceNumber: "EMP-ADV-7-abc",
          voucherNumber: "PV-1-99",
          employeeId: 7,
          employeeName: "محمد جاسم",
          branchId: 1,
          amount: "50000.00",
          createdAt: "2026-11-20T10:00:00Z",
        },
      ],
      pendingTerminations: [],
      zeroAttendanceExemptEmployees: [],
      hasBlockers: true,
    };

    await act(async () => root.render(<Payroll />));

    const region = host.querySelector('[aria-label="فحص ما قبل مسيّر الرواتب"]');
    expect(region).not.toBeNull();
    const bannerText = region?.textContent ?? "";
    expect(bannerText).toContain("علي حامد مدحت الطائي");
    expect(bannerText).toContain("114,000");
    expect(bannerText).toContain("سيف علي هندي الخالدي");
    expect(bannerText).toContain("10,000");
    expect(bannerText).toContain("PV-1-99");
    expect(bannerText).toContain("محمد جاسم");

    const links = Array.from(host.querySelectorAll("a")).map((a) =>
      a.getAttribute("href"),
    );
    expect(links).toContain("/hr?tab=advances");
    expect(links).toContain("/vouchers");
    expect(links).toContain("/hr/employees/5");

    const approveBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("اعتماد الاستحقاق"),
    );
    expect(approveBtn?.hasAttribute("disabled")).toBe(true);
  });

  it("T1-F6-05: EmployeeDetail renders pending termination banner with official path link and preserves termination official-path contracts", async () => {
    uiState.employeeData = {
      id: 37,
      userId: 37,
      fullName: "علي الباكستاني",
      position: "فني",
      department: "الطباعة",
      branchName: "الفرع الرئيسي",
      employmentStatus: "active",
      hireDate: "2025-01-01",
      terminationDate: null,
      terminationReason: null,
      payType: "monthly",
      salary: "540000.00",
      allowances: "0.00",
      phone: "07700000037",
      email: null,
      governorate: null,
      district: null,
      addressLandmark: null,
      annualLeaveBalance: 14,
      sickLeaveBalance: 7,
      managerName: null,
      colorTag: null,
      photoUrl: null,
      dayRates: {},
      education: [],
      deviceLinks: [],
      pendingTermination: {
        id: 88,
        lastDay: "2026-10-31",
        terminationType: "استقالة",
      },
    };

    await act(async () => root.render(<EmployeeDetail />));
    const banner = host.querySelector(
      '[aria-label="إجراء إنهاء خدمة قيد التنفيذ"]',
    );
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("2026-10-31");
    expect(
      banner?.querySelector("a")?.getAttribute("href"),
    ).toBe("/hr?tab=promotions&sub=terminations&employee=37");

    // Official-path contract assertions preserved
    const employeeDetailSrc = readUiSource("pages/EmployeeDetail.tsx");
    const employeeRouterSrc = readRouterSource("employeeRouter.ts");
    expect(employeeRouterSrc).toContain('input.status === "terminated"');
    expect(employeeRouterSrc).toContain("استخدم مسار إنهاء الخدمة الرسمي");
    expect(employeeDetailSrc).not.toContain('status: "terminated"');
    expect(employeeDetailSrc).not.toContain("<Dialog");
    expect(employeeDetailSrc).not.toContain("<Input");
    expect(employeeDetailSrc).not.toContain("<Label");
    expect(employeeDetailSrc).not.toContain("<Textarea");
  });

  it("T1-F8-04: HrRemediation renders DRY-RUN audit panels, ar-IQ-u-nu-latn amounts, and triggers confirm() on remedial submission", async () => {
    uiState.auditData = {
      period: "2026-11",
      currentBaghdadPeriod: "2026-12",
      generatedAt: "2026-12-01T09:34:25.000Z",
      summary: {
        undisbursedLoanCount: 2,
        undisbursedLoanAmount: "124000.00",
        pendingAdvanceReceiptCount: 0,
        pendingAdvanceReceiptAmount: "0.00",
        pendingTerminationCount: 1,
        zeroAttendanceExemptCount: 1,
        zeroAttendanceExemptPayrollAmount: "540000.00",
        postTerminationPayrollCount: 1,
        postTerminationPayrollAmount: "540000.00",
        totalIssues: 5,
      },
      undisbursedAdvances: [
        {
          requestId: 5,
          employeeId: 5,
          employeeName: "علي حامد مدحت الطائي",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          amount: "114000.00",
          payrollPeriod: "2026-11",
          status: "PENDING",
          isExpired: true,
          receiptId: null,
          reason: "سلف شهر 11",
          createdAt: "2026-11-15T10:00:00Z",
          recommendedActions: ["CANCEL", "RECOVER_HANDED_CASH"],
        },
      ],
      pendingAdvanceReceipts: [],
      pendingTerminations: [
        {
          terminationId: 901,
          employeeId: 37,
          employeeName: "علي الباكستاني",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          terminationType: "استقالة",
          lastDay: "2026-10-31",
          settlement: "0.00",
          conflictingRuns: [
            {
              runId: 301,
              itemId: 401,
              period: "2026-11",
              status: "paid",
              net: "540000.00",
            },
          ],
        },
      ],
      zeroAttendanceExemptItems: [
        {
          employeeId: 37,
          employeeName: "علي الباكستاني",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          runId: 301,
          runStatus: "paid",
          itemId: 401,
          gross: "540000.00",
          overtime: "0.00",
          net: "540000.00",
          scheduledHours: "208",
          absentDays: 26,
          alreadyReversed: false,
          activePaymentEventId: 701,
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
        },
      ],
      postTerminationPayrollItems: [
        {
          runId: 301,
          runStatus: "paid",
          period: "2026-11",
          itemId: 401,
          employeeId: 37,
          employeeName: "علي الباكستاني",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          employmentStatus: "active",
          effectiveTerminationDay: "2026-10-31",
          terminationId: 901,
          terminationStatus: "pending",
          gross: "540000.00",
          overtime: "0.00",
          commission: "0.00",
          deductions: "0.00",
          net: "540000.00",
          alreadyReversed: false,
          activePaymentEventId: 701,
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
        },
      ],
      glImpactPreview: {
        undisbursedAdvancesDisburseNote: "معاينة صرف السلف المنتهية",
        undisbursedAdvancesRecoveryNote: "معاينة استرداد السلف",
        postTerminationCashReturnPreview: {
          totalCashIn: "540000.00",
          totalSalariesCredit: "540000.00",
        },
        postTerminationReceivablePreview: {
          totalAdvancesDebit: "540000.00",
          totalSalariesCredit: "540000.00",
        },
      },
    };

    await act(async () => root.render(<HrRemediation />));
    const text = host.textContent ?? "";
    expect(text).toContain("معاينة تجريبية بلا حفظ");
    expect(text).toContain("1. السلف غير المصروفة والمنتهية");
    expect(text).toContain("2. بنود رواتب بعد الإنهاء");
    expect(text).not.toMatch(/معفى حضور دون دوام/);
    expect(text).toContain("3. طلبات إنهاء الخدمة المعلقة / بأثر رجعي");
    expect(text).toContain("114,000");
    expect(text).toContain("540,000");
    expect(host.querySelectorAll('[data-testid="ui-datatable"]')).toHaveLength(3);

    // Open PayrollItemRemediationDialog and submit -> confirm() called
    const reverseBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("عكس البند"),
    )!;
    await act(async () => reverseBtn.click());
    const reasonEl = host.querySelector("#item-rem-reason") as HTMLTextAreaElement;
    await act(async () =>
      setControlValue(reasonEl, "إرجاع راتب شهر 11 بعد إنهاء الخدمة"),
    );
    const execBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنفيذ المعالجة"),
    )!;
    await act(async () => execBtn.click());
    expect(uiState.confirmMock).toHaveBeenCalledTimes(1);
    expect(uiState.reverseItemMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 301,
        itemId: 401,
        mode: "CASH_RETURNED",
        cashBucket: "TREASURY",
      }),
    );
  });

  it("T2-F8-05: HrRemediation renders clean empty-state for 0 anomalies and restricts non-Owner users", async () => {
    uiState.auditData = {
      period: "2026-11",
      currentBaghdadPeriod: "2026-12",
      generatedAt: "2026-12-01T10:00:00.000Z",
      summary: {
        undisbursedLoanCount: 0,
        undisbursedLoanAmount: "0.00",
        pendingAdvanceReceiptCount: 0,
        pendingAdvanceReceiptAmount: "0.00",
        pendingTerminationCount: 0,
        zeroAttendanceExemptCount: 0,
        zeroAttendanceExemptPayrollAmount: "0.00",
        postTerminationPayrollCount: 0,
        postTerminationPayrollAmount: "0.00",
        totalIssues: 0,
      },
      undisbursedAdvances: [],
      pendingAdvanceReceipts: [],
      pendingTerminations: [],
      zeroAttendanceExemptItems: [],
      postTerminationPayrollItems: [],
      glImpactPreview: {
        undisbursedAdvancesDisburseNote: "لا توجد سلف غير مصروفة.",
        undisbursedAdvancesRecoveryNote: "لا توجد سلف متأخرة.",
        postTerminationCashReturnPreview: {
          totalCashIn: "0.00",
          totalSalariesCredit: "0.00",
        },
        postTerminationReceivablePreview: {
          totalAdvancesDebit: "0.00",
          totalSalariesCredit: "0.00",
        },
      },
    };

    await act(async () => root.render(<HrRemediation />));
    expect(host.textContent).toContain("لا توجد حالات عالقة في الفترة 2026-11.");
    expect(
      Array.from(host.querySelectorAll("button")).some((b) =>
        b.textContent?.includes("عكس البند"),
      ),
    ).toBe(false);

    // Non-owner view hides audit tables and remedial actions
    uiState.me = {
      id: 22,
      role: "manager",
      isOwner: false,
      branchId: 1,
      name: "غير مالك",
    };
    await act(async () => root.render(<HrRemediation />));
    expect(host.textContent).toContain("محصور بحساب مالك النظام النشط");
    expect(host.querySelectorAll('[data-testid="ui-datatable"]')).toHaveLength(0);
  });

  it("T3-10: preserves cross-screen UI contracts across EmployeeDetail, EmployeeAdvances, Payroll, Promotions, HrHub, and HrRemediation", () => {
    const employeeDetail = readUiSource("pages/EmployeeDetail.tsx");
    const employeeAdvances =
      readUiSource("pages/EmployeeAdvances.tsx") +
      "\n" +
      readUiSource("components/hr/AdvanceGrantDialog.tsx");
    const payroll = readUiSource("pages/Payroll.tsx");
    const promotions =
      readUiSource("pages/Promotions.tsx") +
      "\n" +
      readUiSource("components/hr/TerminationBreakdownFields.tsx");
    const hrHub = readUiSource("pages/HrHub.tsx");
    const hrRemediation = readUiSource("pages/HrRemediation.tsx");

    // EmployeeDetail
    expect(employeeDetail).toContain(
      "/hr?tab=promotions&sub=terminations&employee=${id}",
    );
    expect(employeeDetail).toContain("pendingTermination");

    // EmployeeAdvances
    expect(employeeAdvances).toContain("summarizeEmployeeAdvances");
    expect(employeeAdvances).toContain('id="adv-emp"');
    expect(employeeAdvances).toContain('id="adv-amount"');
    expect(employeeAdvances).toContain("حد السلفة الشهرية المتاح");
    expect(employeeAdvances).toContain("تسجيل الطلب");

    // Payroll
    expect(payroll).toContain("trpc.payroll.commissionReadiness.useQuery");
    expect(payroll).toContain("PayrollPreflightBanner");
    expect(payroll).toContain("disabled={busy || !isOwner || commissionBlocking");

    // Promotions
    expect(promotions).toContain('data-testid="termination-preflight"');
    expect(promotions).toContain('idPrefix="t"');
    expect(promotions).toContain("`${idPrefix}-earned-gross`");
    expect(promotions).toContain('id="t-evidence"');
    expect(promotions).toContain("RetroactiveTerminationBanner");

    // HrHub & HrRemediation
    expect(hrHub).toContain('value: "promotions"');
    expect(hrHub).toContain('value: "remediation"');
    expect(hrRemediation).toContain("trpc.hrRemediation.dryRunAudit.useQuery");
    expect(hrRemediation).toContain("<PageHeader");
  });
});
