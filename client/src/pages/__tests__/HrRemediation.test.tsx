// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import HrRemediation from "@/pages/HrRemediation";
import { PayrollItemRemediationDialog } from "@/components/hr/PayrollItemRemediationDialog";
import { RetroactiveTerminationDialog } from "@/components/hr/RetroactiveTerminationDialog";
import { RetroactiveTerminationBanner } from "@/components/hr/RetroactiveTerminationBanner";

const mocks = vi.hoisted(() => ({
  isOwner: true,
  search: "?period=2026-11",
  auditData: null as Record<string, unknown> | null,
  auditRefetch: vi.fn(async () => ({})),
  resolveExpiredMutateAsync: vi.fn(async () => ({ action: "CANCEL" })),
  loanReviewMutate: vi.fn(),
  loanCancelMutate: vi.fn(),
  loanDisburseMutate: vi.fn(),
  reverseItemMutate: vi.fn(),
  remediateRetroMutate: vi.fn(),
  cancelOrphanMutate: vi.fn(),
  cancelTermMutate: vi.fn(),
  openShifts: [
    { shiftId: 44, userName: "أمين الصندوق", branchId: 1, status: "OPEN" },
  ],
  confirm: vi.fn(async () => true),
  notifyOk: vi.fn(),
  notifyErr: vi.fn(),
}));

vi.mock("wouter", () => ({
  useSearch: () => mocks.search,
  Link: ({
    href,
    children,
    className,
  }: {
    href: string;
    children?: React.ReactNode;
    className?: string;
  }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/confirm", () => ({ confirm: mocks.confirm }));
vi.mock("@/lib/notify", () => ({
  notify: { ok: mocks.notifyOk, err: mocks.notifyErr },
}));
vi.mock("@/lib/countQueue", () => ({
  newClientRequestId: () => "m3-test-req-12345678",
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
      <p>{description}</p>
      <div>{actions}</div>
    </header>
  ),
}));

vi.mock("@/components/data-table/DataTable", () => ({
  DataTable: ({
    data,
    columns,
  }: {
    data: Array<Record<string, unknown>>;
    columns: Array<{
      id?: string;
      accessorKey?: string;
      header?: string;
      cell?: (ctx: { row: { original: Record<string, unknown> } }) => React.ReactNode;
    }>;
  }) => (
    <div data-testid="mock-datatable">
      {data.map((row, rIdx) => (
        <div key={rIdx} data-testid="datatable-row">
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
    "aria-label": ariaLabel,
  }: {
    children?: React.ReactNode;
    value?: string;
    onValueChange: (v: string) => void;
    id?: string;
    "aria-label"?: string;
  }) => (
    <select
      id={id}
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
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
    useDialogComposition: () => undefined,
  };
});

vi.mock("@/components/form/ScopedBranchSelect", () => ({
  canUserCrossBranches: (u?: { isOwner?: boolean }) => Boolean(u?.isOwner),
  resolveScopedBranchFilter: () => undefined,
  ScopedBranchSelect: () => <div data-testid="branch-select" />,
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      hrEnterprise: { loans: { listExpired: { invalidate: vi.fn() } } },
      payroll: { preflightReadiness: { invalidate: vi.fn() } },
    }),
    auth: {
      me: {
        useQuery: () => ({
          data: { id: 1, isOwner: mocks.isOwner, branchId: 1, role: "admin" },
          isLoading: false,
        }),
      },
    },
    branches: {
      list: {
        useQuery: () => ({ data: [{ id: 1, name: "الفرع الرئيسي" }] }),
      },
    },
    treasury: {
      getOpenShifts: {
        useQuery: (_input: unknown, opts?: { enabled?: boolean }) => ({
          data: opts?.enabled ? mocks.openShifts : [],
        }),
      },
    },
    hrEnterprise: {
      loans: {
        listExpired: { useQuery: () => ({ data: [], isLoading: false }) },
        resolveExpired: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        review: { useMutation: () => ({ mutate: mocks.loanReviewMutate, isPending: false }) },
        cancel: { useMutation: () => ({ mutate: mocks.loanCancelMutate, isPending: false }) },
        disburseReadiness: {
          useQuery: (_input: unknown, opts?: { enabled?: boolean }) => ({
            data: opts?.enabled
              ? {
                  ready: true,
                  shiftId: 44,
                  availableBefore: "500000.00",
                  availableAfter: "386000.00",
                  blockers: [],
                }
              : undefined,
            isLoading: false,
            isError: false,
            refetch: vi.fn(),
          }),
        },
        disburse: { useMutation: () => ({ mutate: mocks.loanDisburseMutate, isPending: false }) },
      },
    },
    hrRemediation: {
      dryRunAudit: {
        useQuery: (_input: unknown, opts?: { enabled?: boolean }) => ({
          data: opts?.enabled ? mocks.auditData : undefined,
          isError: false,
          isFetching: false,
          refetch: mocks.auditRefetch,
        }),
      },
      resolveExpiredAdvance: {
        useMutation: () => ({
          mutateAsync: mocks.resolveExpiredMutateAsync,
          isPending: false,
        }),
      },
      reversePaidPayrollItem: {
        useMutation: () => ({
          mutate: mocks.reverseItemMutate,
          isPending: false,
        }),
      },
      remediateRetroactiveTermination: {
        useMutation: () => ({
          mutate: mocks.remediateRetroMutate,
          isPending: false,
        }),
      },
      cancelOrphanPendingTerminations: {
        useMutation: () => ({
          mutate: mocks.cancelOrphanMutate,
          isPending: false,
        }),
      },
    },
    promotions: {
      cancelTermination: {
        useMutation: () => ({
          mutate: mocks.cancelTermMutate,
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

function setReactInputValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("M3 HR Remediation UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isOwner = true;
    mocks.search = "?period=2026-11";
    mocks.auditData = {
      period: "2026-11",
      currentBaghdadPeriod: "2026-12",
      generatedAt: "2026-12-01T10:00:00.000Z",
      summary: {
        undisbursedLoanCount: 1,
        undisbursedLoanAmount: "114000.00",
        pendingAdvanceReceiptCount: 0,
        pendingAdvanceReceiptAmount: "0.00",
        pendingTerminationCount: 1,
        zeroAttendanceExemptCount: 1,
        zeroAttendanceExemptPayrollAmount: "540000.00",
        postTerminationPayrollCount: 1,
        postTerminationPayrollAmount: "540000.00",
        totalIssues: 4,
      },
      undisbursedAdvances: [
        {
          requestId: 801,
          employeeId: 105,
          employeeName: "موظف اختبار 1",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          amount: "114000.00",
          payrollPeriod: "2026-11",
          status: "PENDING",
          isExpired: true,
          receiptId: null,
          reason: "سلفة شهرية",
          createdAt: "2026-11-10T10:00:00.000Z",
          recommendedActions: ["CANCEL", "REISSUE_CURRENT_PERIOD"],
        },
      ],
      pendingAdvanceReceipts: [],
      pendingTerminations: [
        {
          terminationId: 901,
          employeeId: 137,
          employeeName: "موظف اختبار 2",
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
          employeeId: 137,
          employeeName: "موظف اختبار 2",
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
          employeeId: 137,
          employeeName: "موظف اختبار 2",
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
        undisbursedAdvancesDisburseNote: "معاينة قيد صرف السلف",
        undisbursedAdvancesRecoveryNote: "معاينة قيد استرداد السلف",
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
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("blocks non-owners and renders DRY-RUN audit tables + triggers dialogs for owners", () => {
    mocks.isOwner = false;
    act(() => root.render(<HrRemediation />));
    expect(container.textContent).toContain("محصور بحساب مالك النظام النشط");
    expect(container.querySelectorAll('[data-testid="mock-datatable"]')).toHaveLength(0);

    mocks.isOwner = true;
    act(() => root.render(<HrRemediation />));
    expect(container.textContent).toContain("معاينة تجريبية بلا حفظ");
    expect(container.textContent).toContain("موظف اختبار 1");
    expect(container.textContent).toContain("موظف اختبار 2");
    // Decision A2: Section 3 (zero-attendance exempt) is hidden; 3 remediation tables render
    expect(container.querySelectorAll('[data-testid="mock-datatable"]')).toHaveLength(3);
  });

  it("submits PayrollItemRemediationDialog with DRAWER open shift selection and CONVERT_TO_RECEIVABLE", async () => {
    const onSuccess = vi.fn();
    act(() =>
      root.render(
        <PayrollItemRemediationDialog
          open
          target={{
            runId: 301,
            itemId: 401,
            employeeId: 137,
            employeeName: "موظف اختبار 2",
            period: "2026-11",
            branchId: 1,
            gross: "540000.00",
            net: "540000.00",
            activePaymentEventId: 701,
            paymentMethod: "CASH",
            cashBucket: "TREASURY",
          }}
          onClose={vi.fn()}
          onSuccess={onSuccess}
        />,
      ),
    );

    const bucketSelect = container.querySelector("#item-rem-bucket") as HTMLSelectElement;
    act(() => setReactInputValue(bucketSelect, "DRAWER"));
    const shiftSelect = container.querySelector("#item-rem-shift") as HTMLSelectElement;
    expect(shiftSelect.textContent).toContain("وردية #44");
    act(() => setReactInputValue(shiftSelect, "44"));

    const reasonInput = container.querySelector("#item-rem-reason") as HTMLTextAreaElement;
    act(() => setReactInputValue(reasonInput, "إرجاع الراتب إلى الدرج بعد المراجعة"));

    const submitBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنفيذ المعالجة"),
    )!;
    await act(async () => {
      submitBtn.click();
    });

    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.reverseItemMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 301,
        itemId: 401,
        mode: "CASH_RETURNED",
        cashBucket: "DRAWER",
        shiftId: 44,
        clientRequestId: "m3-test-req-12345678",
      }),
    );
  });

  it("submits RetroactiveTerminationDialog with danger confirmation and renders RetroactiveTerminationBanner link", async () => {
    act(() =>
      root.render(
        <RetroactiveTerminationDialog
          open
          target={{
            employeeId: 137,
            employeeName: "موظف اختبار 2",
            branchId: 1,
            existingTerminationId: 901,
            existingLastDay: "2026-10-31",
            existingType: "استقالة",
            existingSettlement: "0.00",
            conflictingRuns: [
              { runId: 301, itemId: 401, period: "2026-11", status: "paid", net: "540000.00" },
            ],
          }}
          onClose={vi.fn()}
          onSuccess={vi.fn()}
        />,
      ),
    );

    const reasonInput = container.querySelector("#rt-reason") as HTMLTextAreaElement;
    act(() => setReactInputValue(reasonInput, "إكمال إنهاء خدمة الشهر السابق بأثر رجعي"));

    const submitBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنفيذ الإنهاء بأثر رجعي"),
    )!;
    await act(async () => {
      submitBtn.click();
    });

    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "danger", requireText: "إنهاء الخدمة" }),
    );
    expect(mocks.remediateRetroMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        employeeId: 137,
        existingTerminationId: 901,
        payrollReversalMode: "CONVERT_TO_RECEIVABLE",
        clientRequestId: "m3-test-req-12345678",
      }),
    );

    const onDismiss = vi.fn();
    act(() =>
      root.render(
        <RetroactiveTerminationBanner
          employeeId={137}
          lastPeriod="2026-10"
          message="توجد رواتب معتمدة أو مدفوعة بعد شهر إنهاء الخدمة"
          onDismiss={onDismiss}
        />,
      ),
    );
    const link = container.querySelector("a") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(
      "/hr?tab=remediation&employee=137&period=2026-10",
    );
    const dismissBtn = container.querySelector('button[aria-label="إغلاق التنبيه"]') as HTMLButtonElement;
    act(() => dismissBtn.click());
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("Bug 4 regression: HrRemediation forwards paymentMethod=TRANSFER and cashBucket=DRAWER from postTerminationPayrollItems to PayrollItemRemediationDialog", () => {
    mocks.auditData = {
      ...(mocks.auditData ?? {}),
      pendingTerminations: [],
      zeroAttendanceExemptItems: [],
      postTerminationPayrollItems: [
        {
          employeeId: 137,
          employeeName: "موظف تحويل بنكي",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          runId: 301,
          runStatus: "paid",
          period: "2026-11",
          itemId: 401,
          employmentStatus: "terminated",
          effectiveTerminationDay: "2026-10-31",
          terminationId: 901,
          terminationStatus: "completed",
          gross: "540000.00",
          overtime: "0.00",
          commission: "0.00",
          deductions: "0.00",
          net: "540000.00",
          alreadyReversed: false,
          activePaymentEventId: 701,
          paymentMethod: "TRANSFER",
          cashBucket: null,
        },
      ],
    };

    act(() => root.render(<HrRemediation />));
    const reverseBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("عكس البند"),
    )!;
    act(() => reverseBtn.click());

    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain("مدفوع (TRANSFER)");
    expect(dialog.querySelector("#item-rem-ref")).toBeTruthy();
    expect(dialog.querySelector("#item-rem-bucket")).toBeNull();

    // Also verify DRAWER cashBucket defaults the bucket selector to DRAWER
    mocks.auditData = {
      ...(mocks.auditData ?? {}),
      postTerminationPayrollItems: [
        {
          employeeId: 138,
          employeeName: "موظف درج نقطة بيع",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          runId: 302,
          runStatus: "paid",
          period: "2026-11",
          itemId: 402,
          employmentStatus: "terminated",
          effectiveTerminationDay: "2026-10-31",
          terminationId: 902,
          terminationStatus: "completed",
          gross: "300000.00",
          overtime: "0.00",
          commission: "0.00",
          deductions: "0.00",
          net: "300000.00",
          alreadyReversed: false,
          activePaymentEventId: 702,
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
        },
      ],
    };
    act(() => root.render(<HrRemediation />));
    const reverseBtn2 = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("عكس البند"),
    )!;
    act(() => reverseBtn2.click());
    const bucketSelect = container.querySelector("#item-rem-bucket") as HTMLSelectElement;
    expect(bucketSelect.value).toBe("DRAWER");
  });

  it("P2-2 regression: routes non-expired current-month loans to review/disburse/cancel instead of ExpiredAdvanceRemediationDialog", async () => {
    mocks.auditData = {
      ...(mocks.auditData ?? {}),
      postTerminationPayrollItems: [],
      zeroAttendanceExemptItems: [],
      pendingTerminations: [],
      undisbursedAdvances: [
        {
          requestId: 810,
          employeeId: 105,
          employeeName: "موظف الشهر الحالي معلق",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          amount: "50000.00",
          payrollPeriod: "2026-12",
          status: "PENDING",
          isExpired: false,
          receiptId: null,
          reason: "سلفة حالية",
          createdAt: "2026-12-01T08:00:00.000Z",
          recommendedActions: ["CANCEL"],
        },
        {
          requestId: 811,
          employeeId: 106,
          employeeName: "موظف الشهر الحالي معتمد",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          amount: "114000.00",
          payrollPeriod: "2026-12",
          status: "APPROVED",
          isExpired: false,
          receiptId: null,
          reason: "سلفة معتمدة",
          createdAt: "2026-12-01T09:00:00.000Z",
          recommendedActions: ["CANCEL"],
        },
      ],
    };

    act(() => root.render(<HrRemediation />));
    expect(
      Array.from(container.querySelectorAll("button")).some((b) =>
        b.textContent?.includes("معالجة السلفة"),
      ),
    ).toBe(false);

    const approveBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("موافقة"),
    )!;
    await act(async () => {
      approveBtn.click();
    });
    expect(mocks.loanReviewMutate).toHaveBeenCalledWith({
      id: 810,
      action: "APPROVE",
    });

    const cancelBtns = Array.from(container.querySelectorAll("button")).filter((b) =>
      b.textContent?.includes("إلغاء الطلب"),
    );
    expect(cancelBtns).toHaveLength(2);
    await act(async () => {
      cancelBtns[0].click();
    });
    expect(mocks.loanCancelMutate).toHaveBeenCalledWith({
      id: 810,
      reason: "أُلغي من شاشة المعالجة التصحيحية قبل الصرف",
    });

    const disburseBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("صرف السلفة"),
    )!;
    act(() => disburseBtn.click());
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain("صرف سلفة معتمدة");
    expect(dialog.textContent).not.toContain("معالجة السلفة المنتهية");
    expect(mocks.resolveExpiredMutateAsync).not.toHaveBeenCalled();

    const execDisburseBtn = Array.from(dialog.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنفيذ الصرف"),
    )!;
    act(() => execDisburseBtn.click());
    expect(mocks.loanDisburseMutate).toHaveBeenCalledWith({
      id: 811,
      cashBucket: "DRAWER",
    });
  });
});
