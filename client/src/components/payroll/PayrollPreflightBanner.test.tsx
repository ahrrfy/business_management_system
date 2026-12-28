// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PayrollPreflightReadiness } from "@shared/hr";
import { PayrollPreflightBanner } from "./PayrollPreflightBanner";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  refetch: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    payroll: {
      preflightReadiness: { useQuery: mocks.query },
    },
  },
}));

vi.mock("wouter", () => ({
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

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe("PayrollPreflightBanner", () => {
  let container: HTMLDivElement;
  let root: Root;
  let readinessData: PayrollPreflightReadiness;

  beforeEach(() => {
    vi.clearAllMocks();
    readinessData = {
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
          reason: "سلفة طارئة",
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
          createdAt: "2026-11-20T10:00:00Z",
        },
      ],
      pendingAdvanceReceipts: [
        {
          receiptId: 901,
          referenceNumber: "EMP-ADV-7-abc123",
          voucherNumber: "PV-1-99",
          employeeId: 7,
          employeeName: "محمد جاسم",
          branchId: 1,
          amount: "50000.00",
          createdAt: "2026-11-22T10:00:00Z",
        },
      ],
      pendingTerminations: [],
      zeroAttendanceExemptEmployees: [],
      hasBlockers: true,
    };

    mocks.query.mockImplementation(() => ({
      data: readinessData,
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

  it("renders loading and error retry states without falsely claiming readiness", () => {
    mocks.query.mockImplementationOnce(() => ({
      data: undefined,
      isLoading: true,
      isError: false,
      refetch: mocks.refetch,
    }));
    act(() => root.render(<PayrollPreflightBanner period="2026-11" mode="generate" />));
    expect(container.querySelector('[role="status"]')?.textContent).toContain("2026-11");

    mocks.query.mockImplementationOnce(() => ({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: mocks.refetch,
    }));
    act(() => root.render(<PayrollPreflightBanner period="2026-11" mode="draft" />));
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("تعذّر فحص جاهزية السلف");
    const retryBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("إعادة"),
    );
    expect(retryBtn).toBeDefined();
    act(() => retryBtn!.click());
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
  });

  it("surfaces unmaterialized loan requests and pending advance vouchers with navigation links", () => {
    act(() => root.render(<PayrollPreflightBanner period="2026-11" mode="draft" />));
    const text = container.textContent ?? "";
    expect(text).toContain("علي حامد مدحت الطائي");
    expect(text).toContain("114,000");
    expect(text).toContain("سيف علي هندي الخالدي");
    expect(text).toContain("10,000");
    expect(text).toContain("PV-1-99");
    expect(text).toContain("محمد جاسم");

    const links = Array.from(container.querySelectorAll("a")).map((a) =>
      a.getAttribute("href"),
    );
    expect(links).toContain("/hr/employees/5");
    expect(links).toContain("/hr/employees/32");
    expect(links).toContain("/hr?tab=advances");
    expect(links).toContain("/vouchers");
  });

  it("renders clean state in generate mode and hides in draft mode when no blockers exist", () => {
    readinessData = {
      period: "2026-11",
      pendingLoanRequests: [],
      pendingAdvanceReceipts: [],
      pendingTerminations: [],
      zeroAttendanceExemptEmployees: [],
      hasBlockers: false,
    };
    act(() => root.render(<PayrollPreflightBanner period="2026-11" mode="generate" />));
    expect(container.textContent).toContain("لا توجد طلبات أو سندات سلف معلّقة");

    act(() => root.render(<PayrollPreflightBanner period="2026-11" mode="draft" />));
    expect(container.textContent).toBe("");
  });

  it("renders grouped pending terminations with collapse toggle and hides zero-attendance exempt employees (Decision A2)", () => {
    readinessData = {
      period: "2026-11",
      pendingLoanRequests: [],
      pendingAdvanceReceipts: [],
      pendingTerminations: [
        {
          terminationId: 88,
          employeeId: 40,
          employeeName: "أحمد كريم",
          lastDay: "2026-11-25",
        },
        {
          terminationId: 89,
          employeeId: 40,
          employeeName: "أحمد كريم",
          lastDay: "2026-11-20",
        },
      ],
      zeroAttendanceExemptEmployees: [
        {
          employeeId: 37,
          employeeName: "علي الباكستاني",
          scheduledHours: "208.00",
          absentDays: 26,
        },
      ],
      hasBlockers: true,
    };
    act(() =>
      root.render(
        <PayrollPreflightBanner period="2026-11" mode="draft" />,
      ),
    );
    const text = container.textContent ?? "";
    expect(text).toContain("أحمد كريم");
    expect(text).toContain("2026-11-25");
    expect(text).toContain("2 طلبات");
    // Decision A2: zero-attendance exempt employees are never surfaced or gated
    expect(text).not.toContain("علي الباكستاني");
    expect(text).not.toContain("26 يوم");
    expect(container.querySelector('[role="checkbox"]')).toBeNull();

    const links = Array.from(container.querySelectorAll("a")).map((a) =>
      a.getAttribute("href"),
    );
    expect(links).toContain("/hr?tab=promotions&sub=terminations&employee=40");
    expect(links).toContain("/hr/employees/40");

    // Collapsible toggle hides then shows the grouped list
    const collapseBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("إخفاء القائمة"),
    );
    expect(collapseBtn).toBeTruthy();
    act(() => collapseBtn!.click());
    expect(container.textContent).not.toContain("2026-11-25");
    expect(container.textContent).toContain("عرض القائمة");
  });

  it("renders terminatedInDraftEmployees blocker section with delete/regenerate guidance and profile link", () => {
    readinessData = {
      period: "2026-11",
      pendingLoanRequests: [],
      pendingAdvanceReceipts: [],
      pendingTerminations: [],
      zeroAttendanceExemptEmployees: [],
      terminatedInDraftEmployees: [
        {
          employeeId: 37,
          employeeName: "علي الباكستاني",
          terminationDate: "2026-10-31",
        },
      ],
      hasBlockers: true,
    };
    act(() => root.render(<PayrollPreflightBanner period="2026-11" mode="draft" />));
    const text = container.textContent ?? "";
    expect(text).toContain("موظفون منتهية خدمتهم داخل مسوّدة المسير");
    expect(text).toContain("علي الباكستاني");
    expect(text).toContain("2026-10-31");
    expect(text).toContain("احذف المسوّدة وأعد توليد المسيّر");

    const links = Array.from(container.querySelectorAll("a")).map((a) =>
      a.getAttribute("href"),
    );
    expect(links).toContain("/hr/employees/37");
  });
});
