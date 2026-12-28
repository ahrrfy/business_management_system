import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const printMocks = vi.hoisted(() => ({
  openPrintWindow: vi.fn((_html?: string, _title?: string) => true),
  printDoc: vi.fn(async () => ({ via: "browser" as const, ok: true })),
}));

vi.mock("./brand", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./brand")>();
  return { ...actual, openPrintWindow: printMocks.openPrintWindow };
});

vi.mock("./print", () => ({
  printDoc: printMocks.printDoc,
}));

import {
  buildCommissionStatementThermalDoc,
  printCommissionStatementThermal,
  printCommissionStatementV2,
  type CommissionStatementV2Data,
} from "./printCommissionV2";

const SAMPLE_STATEMENT: CommissionStatementV2Data = {
  runId: 55,
  period: "2026-09",
  statusLabel: "معتمدة",
  employeeName: "أحمد علي الكريم",
  position: "بائع صالة",
  branchName: "فرع المنصور",
  planName: "خطة المبيعات الشاملة",
  planBasis: "COLLECTED",
  tierMode: "TARGET_PCT",
  baseSales: "12000000.00",
  baseReturns: "500000.00",
  consignDeduction: "300000.00",
  badDebtWriteOffs: "100000.00",
  carryIn: "0.00",
  effectiveBase: "11100000.00",
  targetAmount: "10000000.00",
  achievementPct: "111.00",
  tierApplied: true,
  tierThreshold: "100.00",
  ratePct: "2.0000",
  fixedBonus: "50000.00",
  perInvoiceCommission: "35000.00",
  eligibleInvoiceShareCount: "7.00",
  activityBounties: {
    workOrderBounty: "20000.00",
    fulfillerBounty: "10000.00",
    totalBounties: "30000.00",
  },
  cashierBonus: {
    eligible: true,
    bonusAmount: "25000.00",
    reason: null,
  },
  historicalClawback: "15000.00",
  commissionAmount: "347000.00",
  carryOut: "0.00",
  payoutStatus: "standalone_paid",
  standaloneVoucherNumber: "PV-2026-0912",
  standalonePaidAt: "2026-09-30",
  computedAt: "2026-09-30",
};

describe("printCommissionV2 — A4 + 80mm Thermal Statement & Wave 2.1 UI Contracts", () => {
  it("builds a complete 80mm thermal commission statement with brand header, breakdown, standalone voucher, and signature line", async () => {
    const doc = buildCommissionStatementThermalDoc(SAMPLE_STATEMENT);
    expect(doc.kind).toBe("receipt");
    expect(doc.includeBrandHeader).toBe(true);
    expect(doc.title).toBe("كشف عمولة مبيعات");
    expect(doc.meta.join("\n")).toContain("فرع المنصور");
    expect(doc.meta.join("\n")).toContain("المحصّل فعلياً");
    expect(doc.meta.join("\n")).toContain("PV-2026-0912");

    const labels = (doc.totals ?? []).map((t) => t.label);
    expect(labels).toContain("عمولة الفواتير المقطوعة");
    expect(labels).toContain("حوافز الأنشطة");
    expect(labels).toContain("حافز مطابقة الدرج");
    expect(labels).toContain("استرداد عكسي (أشهر سابقة)");
    expect(labels).toContain("ديون معدومة مشطوبة");
    expect(labels).toContain("العمولة المستحقّة");

    expect(doc.footer).toContain("PV-2026-0912");
    expect(doc.footer).toContain("توقيع الموظف");
    expect(doc.footer).not.toContain("الصرف عبر مسيّر الرواتب الشهري — هذا الكشف بيان احتساب لا سند صرف.");

    const res = await printCommissionStatementThermal(SAMPLE_STATEMENT);
    expect(res).toEqual({ via: "browser", ok: true });
    expect(printMocks.printDoc).toHaveBeenCalledTimes(1);
  });

  it("renders A4 statement HTML with full breakdown, branchName, planBasis, and accurate standalone payout footer", () => {
    printMocks.openPrintWindow.mockClear();
    const ok = printCommissionStatementV2(SAMPLE_STATEMENT);
    expect(ok).toBe(true);
    expect(printMocks.openPrintWindow).toHaveBeenCalledTimes(1);
    const html = String(printMocks.openPrintWindow.mock.calls[0]?.[0] ?? "");
    expect(html).toContain("فرع المنصور");
    expect(html).toContain("المحصّل فعلياً");
    expect(html).toContain("عمولة الفاتورة الواحدة المقطوعة");
    expect(html).toContain("حوافز أوامر الشغل");
    expect(html).toContain("حوافز طلبات المتجر");
    expect(html).toContain("حافز مطابقة درج الكاشير");
    expect(html).toContain("استرداد عكسي من أشهر سابقة");
    expect(html).toContain("خصم الديون المعدومة المشطوبة");
    expect(html).toContain("PV-2026-0912");
    expect(html).not.toContain("الصرف عبر مسيّر الرواتب الشهري — هذا الكشف بيان احتساب لا سند صرف.");
  });

  it("wires Wave 2.1 UI controls across CommissionRuns, CommissionPlans, CommissionTargets, DisburseDialog, AttributionPolicy, UnifiedHub, MyPerformanceCard, and EmployeeCommissionsCard", () => {
    const read = (rel: string) => readFileSync(path.resolve(process.cwd(), rel), "utf8");

    const runsPage = read("client/src/pages/CommissionRuns.tsx");
    expect(runsPage).toContain("printCommissionStatementThermal");
    expect(runsPage).toContain("printCommissionStatementV2");
    expect(runsPage).toContain("runs.reopen.useMutation");
    expect(runsPage).toContain("runs.cancelPendingRequest.useMutation");
    expect(runsPage).toContain("runs.resolveDigitalPayoutHold.useMutation");
    expect(runsPage).toContain("runs.reviewDigitalDifferences.useQuery");
    expect(runsPage).toContain("runs.reverseDisbursement.useMutation");
    expect(runsPage).toContain("تقدّم اعتماد الفروع:");
    expect(runsPage).toContain("useSafeHrVoucherPrinter");

    const plansPage = read("client/src/pages/CommissionPlans.tsx");
    expect(plansPage).toContain("replaceAssignment.useMutation");
    expect(plansPage).toContain("cancelAssignment.useMutation");
    expect(plansPage).toContain("معطّلة");

    const targetsPage = read("client/src/pages/CommissionTargets.tsx");
    expect(targetsPage).toContain("targets.branchGrid.useQuery");
    expect(targetsPage).toContain("targets.saveBranchAll.useMutation");
    expect(targetsPage).toContain("أهداف الفروع (اختياري)");

    const disburseDlg = read("client/src/components/commissions/CommissionDisburseDialog.tsx");
    expect(disburseDlg).toContain("حسب فرع كل موظف (تلقائي)");
    expect(disburseDlg).toContain("lineIds: lineIdsPayload");

    const policyPanel = read("client/src/components/commissions/AttributionPolicyPanel.tsx");
    expect(policyPanel).toContain("الكل (عام)");
    expect(policyPanel).toContain("branches.list.useQuery");

    const hubPage = read("client/src/pages/UnifiedCommissionsHub.tsx");
    expect(hubPage).toContain("useCommissionOperationAccess");
    expect(hubPage).toContain("صُرفت مستقلة");

    const myPerf = read("client/src/components/account/MyPerformanceCard.tsx");
    expect(myPerf).toContain("printCommissionStatementThermal");
    expect(myPerf).toContain("printCommissionStatementV2");
    expect(myPerf).toContain("حراري 80مم");

    const empCard = read("client/src/components/commissions/EmployeeCommissionsCard.tsx");
    expect(empCard).toContain("export function EmployeeCommissionsCard");
    expect(empCard).toContain("employeeId: number");
    expect(empCard).toContain("commissions.employeeSummary.useQuery");
    expect(empCard).toContain("printCommissionStatementThermal");
    expect(empCard).toContain("printCommissionStatementV2");
  });
});
