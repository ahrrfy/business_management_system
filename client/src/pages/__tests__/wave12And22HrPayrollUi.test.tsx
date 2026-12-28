// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PayrollAccrualOperations } from "@/components/hr/PayrollAccrualOperations";
import { EmployeeTransfersPanel } from "@/components/hr/EmployeeTransfersPanel";
import HrRemediation from "@/pages/HrRemediation";

const uiMocks = vi.hoisted(() => ({
  isOwner: true,
  search: "?period=2026-11",
  auditData: null as Record<string, unknown> | null,
  transfersData: [] as Array<Record<string, unknown>>,
  executePendingMutate: vi.fn(),
  cancelOrphanMutate: vi.fn(),
  cancelTermMutate: vi.fn(),
  reverseItemMutate: vi.fn(),
  remediateRetroMutate: vi.fn(),
  printVoucher: vi.fn(),
  confirm: vi.fn(async () => true),
  notifyOk: vi.fn(),
  notifyErr: vi.fn(),
}));

vi.mock("wouter", () => ({
  useSearch: () => uiMocks.search,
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

vi.mock("@/lib/confirm", () => ({ confirm: uiMocks.confirm }));
vi.mock("@/lib/notify", () => ({
  notify: { ok: uiMocks.notifyOk, err: uiMocks.notifyErr },
}));
vi.mock("@/lib/countQueue", () => ({
  newClientRequestId: () => "wave12-ui-req-123456",
}));
vi.mock("@/lib/catalogPeopleOperationAccess", () => ({
  useCatalogPeopleOperationAccess: () => ({ can: () => true }),
}));
vi.mock("@/components/hr/PayrollAccrualActionDialog", () => ({
  CreateRemittanceDialog: () => null,
  PayrollFinancialActionDialog: () => null,
}));
vi.mock("@/components/hr/EmployeeTransferDialogs", () => ({
  EmployeeTransferDialogs: () => null,
}));
vi.mock("@/lib/printing/triggerHrVoucherPrint", () => ({
  useSafeHrVoucherPrinter: () => uiMocks.printVoucher,
}));
vi.mock("@/components/PageHeader", () => ({
  PageHeader: ({
    title,
    actions,
  }: {
    title: React.ReactNode;
    actions?: React.ReactNode;
  }) => (
    <header>
      <h1>{title}</h1>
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
      cell?: (ctx: { row: { original: Record<string, unknown> } }) => React.ReactNode;
    }>;
  }) => (
    <div data-testid="wave-datatable">
      {data.map((row, idx) => (
        <div key={idx} data-testid="wave-datatable-row">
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
  }: {
    children?: React.ReactNode;
    value?: string;
    onValueChange: (v: string) => void;
    id?: string;
  }) => (
    <select id={id} value={value} onChange={(e) => onValueChange(e.target.value)}>
      {children}
    </select>
  ),
}));
vi.mock("@/components/ui/dialog", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Dialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
      open ? <div role="dialog">{children}</div> : null,
    DialogContent: Pass,
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
  };
});
vi.mock("@/components/form/ScopedBranchSelect", () => ({
  canUserCrossBranches: (u?: { isOwner?: boolean }) => Boolean(u?.isOwner),
  resolveScopedBranchFilter: () => undefined,
  ScopedBranchSelect: ({ value }: { value: string }) => (
    <div data-testid="scoped-branch-value" data-value={value} />
  ),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      hrEnterprise: {
        loans: { listExpired: { invalidate: vi.fn() } },
        transfers: { list: { invalidate: vi.fn() } },
      },
      payroll: { preflightReadiness: { invalidate: vi.fn() } },
      employees: {
        get: { invalidate: vi.fn() },
        list: { invalidate: vi.fn() },
      },
    }),
    auth: {
      me: {
        useQuery: () => ({
          data: { id: 1, isOwner: uiMocks.isOwner, branchId: 1, role: "admin" },
          isLoading: false,
        }),
      },
    },
    branches: {
      list: { useQuery: () => ({ data: [{ id: 1, name: "الفرع الرئيسي" }, { id: 2, name: "فرع الكرادة" }] }) },
    },
    treasury: {
      getOpenShifts: { useQuery: () => ({ data: [] }) },
    },
    payroll: {
      obligations: { useQuery: () => ({ data: [], isLoading: false }) },
      statutoryObligationSummary: { useQuery: () => ({ data: [], isLoading: false }) },
      remittances: { useQuery: () => ({ data: [], isLoading: false }) },
      approveRemittance: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      reopenAccrual: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      returnSalaryPayment: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      carryoverUncoveredAdvance: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      deferInstallment: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      remitObligation: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
    hrEnterprise: {
      loans: {
        listExpired: { useQuery: () => ({ data: [], isLoading: false }) },
        resolveExpired: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        review: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        cancel: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        disburseReadiness: { useQuery: () => ({ data: undefined, isLoading: false }) },
        disburse: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      },
      transfers: {
        list: { useQuery: () => ({ data: uiMocks.transfersData, isLoading: false }) },
        request: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        approve: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        cancel: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
        executePending: {
          useMutation: () => ({
            mutate: uiMocks.executePendingMutate,
            isPending: false,
          }),
        },
      },
    },
    hrRemediation: {
      dryRunAudit: {
        useQuery: (_input: unknown, opts?: { enabled?: boolean }) => ({
          data: opts?.enabled ? uiMocks.auditData : undefined,
          isError: false,
          isFetching: false,
          refetch: vi.fn(),
        }),
      },
      resolveExpiredAdvance: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      reversePaidPayrollItem: { useMutation: () => ({ mutate: uiMocks.reverseItemMutate, isPending: false }) },
      remediateRetroactiveTermination: { useMutation: () => ({ mutate: uiMocks.remediateRetroMutate, isPending: false }) },
      cancelOrphanPendingTerminations: { useMutation: () => ({ mutate: uiMocks.cancelOrphanMutate, isPending: false }) },
    },
    promotions: {
      cancelTermination: { useMutation: () => ({ mutate: uiMocks.cancelTermMutate, isPending: false }) },
    },
  },
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

function readClientFile(relPath: string): string {
  return readFileSync(
    path.resolve(import.meta.dirname, "..", "..", relPath),
    "utf8",
  );
}

describe("Wave 1.2 & Wave 2.2 — HR & Payroll UI Regression Suite", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    uiMocks.isOwner = true;
    uiMocks.search = "?period=2026-11";
    uiMocks.transfersData = [];
    uiMocks.auditData = null;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("HrRemediation fixes branchFilter='', adds /treasury?tab=vouchers link, handles orphan vs non-orphan pending terminations, and triggers bulk orphan cleanup", async () => {
    uiMocks.auditData = {
      period: "2026-11",
      currentBaghdadPeriod: "2026-12",
      generatedAt: "2026-12-01T10:00:00.000Z",
      summary: {
        undisbursedLoanCount: 0,
        undisbursedLoanAmount: "0.00",
        pendingAdvanceReceiptCount: 1,
        pendingAdvanceReceiptAmount: "75000.00",
        pendingTerminationCount: 2,
        zeroAttendanceExemptCount: 0,
        zeroAttendanceExemptPayrollAmount: "0.00",
        postTerminationPayrollCount: 0,
        postTerminationPayrollAmount: "0.00",
        totalIssues: 3,
      },
      undisbursedAdvances: [],
      pendingAdvanceReceipts: [
        {
          receiptId: 501,
          voucherNumber: "PAY-2026-0001",
          employeeId: 12,
          employeeName: "سالم كريم",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          amount: "75000.00",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          transactionDate: "2026-11-12",
          status: "COMPLETED",
          approvalStatus: "PENDING_APPROVAL",
        },
      ],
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
          employmentStatus: "terminated",
          employeeTerminationDate: "2026-10-31",
          hasCompletedTermination: true,
          conflictingRuns: [
            {
              runId: 301,
              itemId: 401,
              period: "2026-11",
              status: "paid",
              gross: "540000.00",
              net: "540000.00",
              activePaymentEventId: 701,
              paymentMethod: "CASH",
              cashBucket: "TREASURY",
            },
          ],
        },
        {
          terminationId: 902,
          employeeId: 38,
          employeeName: "حسن نوري",
          branchId: 1,
          branchName: "الفرع الرئيسي",
          terminationType: "استقالة",
          lastDay: "2026-11-15",
          settlement: "0.00",
          employmentStatus: "active",
          employeeTerminationDate: null,
          hasCompletedTermination: false,
          conflictingRuns: [],
        },
      ],
      zeroAttendanceExemptItems: [],
      postTerminationPayrollItems: [],
      glImpactPreview: {
        undisbursedAdvancesDisburseNote: "",
        undisbursedAdvancesRecoveryNote: "",
        postTerminationCashReturnPreview: { totalCashIn: "0.00", totalSalariesCredit: "0.00" },
        postTerminationReceivablePreview: { totalAdvancesDebit: "0.00", totalSalariesCredit: "0.00" },
      },
    };

    await act(async () => root.render(<HrRemediation />));

    // branchFilter starts as "" (never "all")
    const branchProbe = host.querySelector('[data-testid="scoped-branch-value"]');
    expect(branchProbe?.getAttribute("data-value")).toBe("");

    // pendingAdvanceReceipts banner includes direct link to /treasury?tab=vouchers
    const vouchersLink = Array.from(host.querySelectorAll("a")).find(
      (a) => a.getAttribute("href") === "/treasury?tab=vouchers",
    );
    expect(vouchersLink).toBeTruthy();

    // Orphan pending termination shows badge + cancel orphan + direct reverse, and hides broken complete button
    const text = host.textContent ?? "";
    expect(text).toContain("طلب معلّق يتيم / مكرر");
    expect(text).toContain("إلغاء الطلب اليتيم");
    expect(text).toContain("عكس البند المتداخل");
    expect(text).toContain("تنظيف كل الطلبات المعلّقة اليتيمة");
    // Non-orphan pending row shows BOTH complete AND cancel buttons
    expect(text).toContain("إكمال وعكس المتداخل");
    expect(text).toContain("إلغاء الطلب المعلّق");

    // Click bulk orphan cleanup button
    const bulkBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنظيف كل الطلبات المعلّقة اليتيمة"),
    )!;
    await act(async () => bulkBtn.click());
    expect(uiMocks.confirm).toHaveBeenCalledTimes(1);
    expect(uiMocks.cancelOrphanMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "تنظيف جماعي لطلبات إنهاء الخدمة المعلّقة اليتيمة",
      }),
    );

    // Click single cancel orphan button
    const cancelOrphanBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("إلغاء الطلب اليتيم"),
    )!;
    await act(async () => cancelOrphanBtn.click());
    expect(uiMocks.cancelOrphanMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        terminationIds: [901],
      }),
    );

    // Click non-orphan cancel button -> calls promotions.cancelTermination
    const cancelPendingBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("إلغاء الطلب المعلّق"),
    )!;
    await act(async () => cancelPendingBtn.click());
    expect(uiMocks.cancelTermMutate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 902 }),
    );
  });

  it("PayrollAccrualOperations formats paymentDate via fmtDate (not raw Date string), localizes paymentMethod, displays human actor name, and wires 80mm + A4 voucher print buttons", async () => {
    await act(async () =>
      root.render(
        <PayrollAccrualOperations
          run={{
            id: 10,
            period: "2026-11",
            status: "paid",
            revisionNo: 0,
            accrualDate: "2026-11-30",
            legalPolicyHash: "a".repeat(64),
            approvalSnapshotHash: "b".repeat(64),
            items: [
              {
                id: 50,
                employeeId: 37,
                employeeName: "علي الباكستاني",
                branchIdSnapshot: 1,
                net: "540000.00",
                gross: "540000.00",
                deductions: "0.00",
              },
            ],
            obligations: [],
            accountingEvents: [
              {
                id: 77,
                eventKind: "SALARY_PAYMENT",
                createdBy: 1,
                occurredAt: "2026-12-01T09:30:00Z",
                amount: "540000.00",
                branchIdSnapshot: 1,
                receiptId: 909,
              },
            ],
            employeePaymentSnapshots: [
              {
                eventId: 77,
                obligationId: 12,
                itemId: 50,
                employeeId: 37,
                branchId: 1,
                amount: "540000.00",
                paymentMethod: "TRANSFER",
                referenceNumber: "TRF-9988",
                paymentDate: "Tue Dec 01 2026 09:30:00 GMT+0000",
                receiptId: 909,
                createdBy: 1,
                createdByName: "أحمد المالك",
                active: true,
              },
            ],
          } as never}
          onChanged={vi.fn()}
        />,
      ),
    );

    const text = host.textContent ?? "";
    expect(text).not.toContain("Tue Dec 01");
    expect(text).toContain("01/12/2026");
    expect(text).toContain("تحويلٌ مصرفيّ");
    expect(text).not.toContain("TRANSFER");
    expect(text).not.toContain("USER-1");
    expect(text).toContain("أحمد المالك");

    const thermalBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("طباعة حرارية 80مم"),
    );
    const a4Btn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("A4"),
    );
    expect(thermalBtn).toBeTruthy();
    expect(a4Btn).toBeTruthy();

    await act(async () => thermalBtn!.click());
    expect(uiMocks.printVoucher).toHaveBeenCalledWith(909, null, "thermal");

    await act(async () => a4Btn!.click());
    expect(uiMocks.printVoucher).toHaveBeenCalledWith(909, null, "a4");
  });

  it("EmployeeTransfersPanel renders and triggers executePending for due APPROVED transfers", async () => {
    uiMocks.transfersData = [
      {
        id: 12,
        employeeId: 5,
        decisionNumber: "TR-2026-12",
        transferDate: "2026-11-01",
        effectiveDate: "2026-11-01",
        fromBranchId: 1,
        toBranchId: 2,
        fromDepartment: "مبيعات",
        toDepartment: "إدارة",
        fromPosition: "بائع",
        toPosition: "مشرف",
        status: "APPROVED",
        createdById: 2,
      },
    ];

    await act(async () =>
      root.render(
        <EmployeeTransfersPanel
          employeeId={5}
          branchId={1}
          effectiveUserId={1}
          isOwner
          can={() => true}
        />,
      ),
    );

    const execBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنفيذ الآن"),
    );
    expect(execBtn).toBeTruthy();
    await act(async () => execBtn!.click());
    expect(uiMocks.executePendingMutate).toHaveBeenCalledTimes(1);
  });

  it("verifies Payroll advances column/KPI/wide modal, PayrollReport balanced print columns, and Promotions deep-link/single-owner contracts", () => {
    const payroll = readClientFile("pages/Payroll.tsx");
    const payrollReport = readClientFile("pages/PayrollReport.tsx");
    const promotions = readClientFile("pages/Promotions.tsx");

    // Payroll.tsx: dedicated advance deduction KPI, column, footer total, wide generate modal
    expect(payroll).toContain("استقطاع السلف");
    expect(payroll).toContain("advanceDeduction");
    expect(payroll).toContain("sm:max-w-2xl");

    // PayrollReport.tsx: onPrint includes overtime, commission, deductions & landscape
    expect(payrollReport).toContain("الإضافي");
    expect(payrollReport).toContain("العمولة");
    expect(payrollReport).toContain("الاستقطاعات");
    expect(payrollReport).toContain('orientation: "landscape"');

    // Promotions.tsx: pending focus on ?employee=, retroConflict on createTerm.onError, inline cancel, no single-owner self-disable, includes leave employees
    expect(promotions).toContain("existingPending");
    expect(promotions).toContain("setQuery(existingPending.employeeName)");
    expect(promotions).toContain("setRetroConflict(");
    expect(promotions).toContain("cancelTerm.mutate({ id: Number(t.id),");
    expect(promotions).toContain('e.employmentStatus !== "terminated"');
    expect(promotions).not.toContain("t.recognizedBy === me.data?.id");
  });
});
