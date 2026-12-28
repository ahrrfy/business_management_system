// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EmployeeDetail from "@/pages/EmployeeDetail";

const mocks = vi.hoisted(() => ({
  employeeData: null as Record<string, unknown> | null,
}));

vi.mock("@/lib/catalogPeopleOperationAccess", () => ({
  useCatalogPeopleOperationAccess: () => ({
    can: () => true,
  }),
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      employees: {
        get: { invalidate: vi.fn() },
        list: { invalidate: vi.fn() },
      },
    }),
    auth: {
      me: { useQuery: () => ({ data: { id: 1, role: "admin", isOwner: true } }) },
    },
    employees: {
      get: {
        useQuery: () => ({
          data: mocks.employeeData,
          isLoading: false,
          error: null,
        }),
      },
      usage: { useQuery: () => ({ data: null }) },
      setStatus: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      delete: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
  },
}));

vi.mock("@/components/PageHeader", () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("@/components/BarcodeDisplay", () => ({ BarcodeDisplay: () => null }));
vi.mock("@/components/hr/DeviceLinkCard", () => ({ DeviceLinkCard: () => null }));
vi.mock("@/components/hr/EmployeeStatementCard", () => ({ EmployeeStatementCard: () => null }));
vi.mock("@/components/hr/EmployeeDocumentsTab", () => ({ EmployeeDocumentsTab: () => null }));
vi.mock("@/components/hr/EmployeeContractsTab", () => ({ EmployeeContractsTab: () => null }));
vi.mock("@/components/hr/EmployeeCustodyTab", () => ({ EmployeeCustodyTab: () => null }));
vi.mock("@/components/hr/EmployeePenaltiesTab", () => ({ EmployeePenaltiesTab: () => null }));
vi.mock("@/components/hr/EmployeeCompensationHubTab", () => ({
  EmployeeCompensationHubTab: () => null,
}));
vi.mock("@/components/hr/EmployeeTransfersPanel", () => ({
  EmployeeTransfersPanel: () => null,
}));
vi.mock("@/components/hr/EmployeeEnterpriseOperationsTab", () => ({
  EmployeeEnterpriseOperationsTab: () => null,
}));
vi.mock("@/components/UsagePanel", () => ({ UsagePanel: () => null }));
vi.mock("@/components/data-table/DataTable", () => ({ DataTable: () => null }));
vi.mock("wouter", () => ({
  Link: ({ children, href, className }: { children?: React.ReactNode; href: string; className?: string }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
  useLocation: () => ["/hr/employees/37", vi.fn()],
  useSearch: () => "",
  useParams: () => ({ id: "37" }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

function baseEmployee(pendingTermination: { id: number; lastDay: string; terminationType: string } | null) {
  return {
    id: 37,
    userId: null,
    fullName: "علي الباكستاني",
    position: "فني",
    department: "الصيانة",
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
    pendingTermination,
  };
}

describe("EmployeeDetail pending termination banner (F6.1)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("renders pending termination warning banner and official completion link when pendingTermination exists", async () => {
    mocks.employeeData = baseEmployee({
      id: 42,
      lastDay: "2026-10-31",
      terminationType: "استقالة",
    });
    await act(async () => root.render(<EmployeeDetail />));
    const region = host.querySelector('[aria-label="إجراء إنهاء خدمة قيد التنفيذ"]');
    expect(region).not.toBeNull();
    expect(region?.textContent).toContain("يوجد إجراء إنهاء خدمة قيد التنفيذ — آخر يوم عمل:");
    expect(region?.textContent).toContain("2026-10-31");
    const link = region?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("/hr?tab=promotions&sub=terminations&employee=37");
  });

  it("does not render pending termination banner when pendingTermination is null", async () => {
    mocks.employeeData = baseEmployee(null);
    await act(async () => root.render(<EmployeeDetail />));
    expect(host.querySelector('[aria-label="إجراء إنهاء خدمة قيد التنفيذ"]')).toBeNull();
  });
});
