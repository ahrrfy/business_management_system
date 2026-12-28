import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  canShowVoucherApprovalAction,
  canShowVoucherRejectAction,
  voucherApprovalLabel,
} from "../../../client/src/components/vouchers/voucherUiPolicy";
import { TREASURY_OUT_EXCEPTION_POLICY } from "../cash/cashAvailability";
import { applyStoredThemeClass } from "../../../client/src/lib/theme/applyStoredTheme";

const ROOT = path.resolve(import.meta.dirname, "../../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

describe("Wave 4 — Finance, Treasury, Shifts, Vouchers, Month-Close & Live Prod Discrepancies", () => {
  describe("1. Vouchers cancel & UI policy", () => {
    it("hides approve/reject controls and displays cancelled-before-approval label for reversed pending vouchers", () => {
      expect(
        voucherApprovalLabel({
          direction: "OUT",
          status: "REVERSED",
          approvalStatus: "PENDING_APPROVAL",
        }),
      ).toBe("ملغى قبل الاعتماد");

      expect(
        voucherApprovalLabel({
          direction: "OUT",
          status: "REVERSED",
          approvalStatus: "REJECTED",
        }),
      ).toBe("ملغى قبل الاعتماد");

      for (const status of ["REVERSED", "FAILED", "CANCELLED"] as const) {
        expect(
          canShowVoucherApprovalAction({
            direction: "OUT",
            approvalStatus: "PENDING_APPROVAL",
            status,
            isOwner: true,
            canManageLegacyReceipt: true,
          }),
        ).toBe(false);
        expect(
          canShowVoucherRejectAction({
            direction: "OUT",
            approvalStatus: "PENDING_APPROVAL",
            status,
            isOwner: true,
            canManageLegacyReceipt: true,
          }),
        ).toBe(false);
      }

      expect(
        canShowVoucherApprovalAction({
          direction: "OUT",
          approvalStatus: "PENDING_APPROVAL",
          status: "PENDING",
          isOwner: true,
          canManageLegacyReceipt: true,
        }),
      ).toBe(true);
    });

    it("guards CT-* cash transfers, skips period-lock on unposted vouchers, and sets approvalStatus=REJECTED on cancel", () => {
      const cancelSrc = readRepoFile("server/services/voucher/cancel.ts");
      expect(cancelSrc).toContain('preview.referenceNumber?.startsWith("CT-")');
      expect(cancelSrc).toContain("cashTransfers.cancel");

      const unpostedIdx = cancelSrc.indexOf(
        'r.approvalStatus === "PENDING_APPROVAL"',
      );
      const lockIdx = cancelSrc.indexOf("getActiveLock(tx)");
      expect(unpostedIdx).toBeGreaterThan(-1);
      expect(lockIdx).toBeGreaterThan(unpostedIdx);
      expect(cancelSrc).toContain('approvalStatus: "REJECTED"');

      const vouchersPage = readRepoFile("client/src/pages/Vouchers.tsx");
      expect(vouchersPage).toContain("status: r.status");
      expect(vouchersPage).toContain("VoucherClosedDrawerFallbackDialog");

      const drawer = readRepoFile(
        "client/src/components/vouchers/VoucherDetailDrawer.tsx",
      );
      expect(drawer).toContain("status: v.status");
      expect(drawer).toContain("VoucherClosedDrawerFallbackDialog");
    });
  });

  describe("2. Month-close readiness", () => {
    it("filters PENDING status on vouchers, maps MEDIUM purchase blockers to WARN, surfaces pending expenses, and respects approved historical missed-day exceptions", () => {
      const src = readRepoFile("server/services/reports/monthCloseReadiness.ts");
      expect(src).toContain('inArray(receipts.status, ["PENDING", "COMPLETED"])');
      expect(src).toContain('blocker.severity === "MEDIUM"');
      expect(src).toContain('? ("WARN" as const)');
      expect(src).toContain("pendingExpenses");
      expect(src).toContain("NOT EXISTS");
      expect(src).toContain("cashMissedDailyCountExceptions");
    });
  });

  describe("3. Cash drop cancellation & daily reconciliation pairing", () => {
    it("marks cancelled pending drop receipt as FAILED and excludes CD-CANCEL-* pairs from unpaired custody count", () => {
      const dropSrc = readRepoFile("server/services/cashDropService.ts");
      expect(dropSrc).toContain('status: "FAILED"');

      const reconSrc = readRepoFile(
        "server/services/cashDailyReconciliationService.ts",
      );
      expect(reconSrc).toContain("CD-CANCEL-");
      expect(reconSrc).toContain("CASH_DROP_CANCEL:");
    });
  });

  describe("4. Missed daily count exception lifecycle", () => {
    it("supports unclosed historical days, validates carry-forward by ID, allows maker withdraw, owner decision, and superseding invalidated exemptions", () => {
      const svc = readRepoFile("server/services/cash/missedDailyCountException.ts");
      expect(svc).toContain("assertNoClosedHistoricalReconciliationTx");
      expect(svc).toContain("loadCarryForwardByIdTx");
      expect(svc).toContain("withdrawMissedDailyCountException");
      expect(svc).toContain("actor.isOwner === true");
      expect(svc).toContain("treasury.missedDailyCount.supersedeInvalidated");
      expect(svc).toContain("treasury.missedDailyCount.withdraw");

      const router = readRepoFile(
        "server/routers/missedDailyCountExceptionRouter.ts",
      );
      expect(router).toContain("withdraw:");
      expect(router).not.toContain("requireDb(");

      const panel = readRepoFile(
        "client/src/components/cash/MissedDailyCountExceptionPanel.tsx",
      );
      expect(panel).toContain("missedDailyCount.withdraw.useMutation");
    });
  });

  describe("5. Shortage advance Owner waiver & closed-drawer explicit fallback", () => {
    it("registers ADJUST_SHORTAGE_ADVANCE_WAIVER policy (ADJUST, Dr LOSSES / Cr EMPLOYEE_ADVANCES)", () => {
      const postingSrc = readRepoFile("server/services/accounting/postingEngine.ts");
      const policyStart = postingSrc.indexOf("ADJUST_SHORTAGE_ADVANCE_WAIVER: profilePolicy(");
      expect(policyStart).toBeGreaterThan(-1);
      const policyBlock = postingSrc.slice(policyStart, policyStart + 420);
      expect(policyBlock).toContain('"ADJUST"');
      expect(policyBlock).toContain('["LOSSES"]');
      expect(policyBlock).toContain('["EMPLOYEE_ADVANCES"]');
    });

    it("wires governed Owner shortage waiver backend, router, and UI callers", () => {
      const advSvc = readRepoFile("server/services/advances/advancesService.ts");
      expect(advSvc).toContain("waiveSystemShortageAdvance");
      expect(advSvc).toContain("ADJUST_SHORTAGE_ADVANCE_WAIVER");
      expect(advSvc).toContain("SHORTAGE_ADVANCE_WAIVER:");
      expect(advSvc).toContain("assertOwnerOnly");

      const payrollRouter = readRepoFile("server/routers/payrollRouter.ts");
      const waiverRouteIdx = payrollRouter.indexOf("advanceWaiveShortage:");
      expect(waiverRouteIdx).toBeGreaterThan(-1);
      expect(payrollRouter.slice(waiverRouteIdx, waiverRouteIdx + 500)).not.toContain("requireDb(");
      expect(payrollRouter).toContain("isOwner: Boolean(ctx.user.isOwner)");

      const waiverDialog = readRepoFile(
        "client/src/components/hr/ShortageAdvanceWaiverDialog.tsx",
      );
      expect(waiverDialog).toContain("payroll.advanceWaiveShortage.useMutation");

      const advancesPage = readRepoFile("client/src/pages/EmployeeAdvances.tsx");
      const advancesPanel = readRepoFile(
        "client/src/components/hr/EmployeeAdvancesPanel.tsx",
      );
      expect(advancesPage).toContain("ShortageAdvanceWaiverDialog");
      expect(advancesPanel).toContain("ShortageAdvanceWaiverDialog");
    });

    it("requires explicit governed cashSourceOverride for closed-drawer voucher approvals and payout override for termination reissue", () => {
      const approvalSrc = readRepoFile("server/services/voucher/approval.ts");
      expect(approvalSrc).toContain("cashSourceOverride");
      expect(approvalSrc).toContain("voucher.approve.closedDrawerFallback");
      expect(approvalSrc).toContain("الوردية المثبتة أُغلقت");

      const voucherRouter = readRepoFile("server/routers/voucherRouter.ts");
      expect(voucherRouter).toContain("cashSourceOverride");
      expect(voucherRouter).not.toContain("requireDb(");

      const termSvc = readRepoFile(
        "server/services/terminationSettlementService.ts",
      );
      expect(termSvc).toContain("ReissueTerminationPaymentOverride");
      expect(termSvc).toContain("payoutOverride");

      const promoRouter = readRepoFile("server/routers/promotionRouter.ts");
      expect(promoRouter).toContain("reissueTerminationPayment");
      expect(promoRouter).not.toContain("requireDb(");

      const termDialog = readRepoFile(
        "client/src/components/hr/TerminationReversalDialog.tsx",
      );
      expect(termDialog).toContain('idPrefix="termination-reissue"');
    });
  });

  describe("6. Card account batch settlement reversal & all-branches running balance", () => {
    it("registers CARD_BATCH_SETTLEMENT_REVERSAL treasury exception policy and wires service/router/UI", () => {
      expect(
        TREASURY_OUT_EXCEPTION_POLICY.CARD_BATCH_SETTLEMENT_REVERSAL,
      ).toBe("REVERSAL_COMPENSATION");

      const cardSvc = readRepoFile("server/services/cardAccountService.ts");
      expect(cardSvc).toContain("reverseCardBatchSettlement");
      expect(cardSvc).toContain("CARD_BATCH_SETTLEMENT_REVERSAL");
      expect(cardSvc).toContain("CBS-REV-");
      // Company-wide running balance is computed without gating out branchId == null
      expect(cardSvc).not.toContain("if (branchId != null && rows.length > 0)");

      const cardRouter = readRepoFile("server/routers/cardAccountRouter.ts");
      expect(cardRouter).toContain("reverseBatchSettlement:");
      expect(cardRouter).not.toContain("requireDb(");

      const reverseDialog = readRepoFile(
        "client/src/components/treasury/ReverseCardBatchDialog.tsx",
      );
      expect(reverseDialog).toContain(
        "cardAccount.reverseBatchSettlement.useMutation",
      );

      const cardPage = readRepoFile("client/src/pages/CardAccount.tsx");
      expect(cardPage).toContain("ReverseCardBatchDialog");
      expect(cardPage).toContain("عكس التصفية");
    });
  });

  describe("7. Treasury/YearEnd isOwner propagation & AnomalyWatch D5/D6 + horizontal KPI bar", () => {
    it("passes isOwner on all 4 treasury handover routes, checks active owner on rejectYearEndReopen, and fixes AnomalyWatch", () => {
      const treasuryRouter = readRepoFile("server/routers/treasuryRouter.ts");
      expect(treasuryRouter).not.toContain("requireDb(");
      const isOwnerCount = (
        treasuryRouter.match(/isOwner:\s*Boolean\(ctx\.user\.isOwner\)/g) ?? []
      ).length;
      expect(isOwnerCount).toBeGreaterThanOrEqual(4);

      const yearEndSvc = readRepoFile("server/services/yearEndService.ts");
      const rejectBlockStart = yearEndSvc.indexOf(
        "export async function rejectYearEndReopen",
      );
      const rejectSlice = yearEndSvc.slice(
        rejectBlockStart,
        rejectBlockStart + 1600,
      );
      expect(rejectSlice).toContain("isActiveOwnerTx(tx, input.decidedBy)");

      const anomalySvc = readRepoFile("server/services/reports/anomalyWatch.ts");
      expect(anomalySvc).toContain("c.receiptStatus = 'COMPLETED'");
      expect(anomalySvc).not.toContain("100000 + oo.id");

      const anomalyPage = readRepoFile("client/src/pages/AnomalyWatch.tsx");
      expect(anomalyPage).toContain("[&_.workspace-status-bar]:grid-cols-2 sm:[&_.workspace-status-bar]:grid-cols-5");
    });
  });

  describe("8. Live Prod Discrepancies", () => {
    it("reconciles cleared system purchase integrity cases cleanly with DB-compliant governed sync", () => {
      const casesSvc = readRepoFile("server/services/purchase/integrityCases.ts");
      expect(casesSvc).toContain("recordClearedSystemIntegrityEvidenceForBranch");
      expect(casesSvc).toContain("syncClearedSystemPurchaseIntegrityCases");
      expect(casesSvc).toContain("requestPurchaseIntegrityResolutionInTx");
      expect(casesSvc).toContain("decidePurchaseIntegrityResolutionInTx");

      const monitorSvc = readRepoFile(
        "server/services/purchase/purchaseIntegrityMonitor.ts",
      );
      expect(monitorSvc).toContain("MONITOR_CODE_LABELS");
      expect(monitorSvc).toContain("recordClearedSystemIntegrityEvidenceForBranch");

      const router = readRepoFile("server/routers/purchaseIntegrityRouter.ts");
      expect(router).toContain("syncClearedSystemCases:");
      expect(router).not.toContain("requireDb(");

      const page = readRepoFile("client/src/pages/PurchaseIntegrityCases.tsx");
      expect(page).toContain("purchaseIntegrity.syncClearedSystemCases.useMutation");

      const workspace = readRepoFile(
        "client/src/components/purchases/PurchaseIntegrityWorkspace.tsx",
      );
      expect(workspace).toContain("clearedSystemCaseIds");
      expect(workspace).toContain("زال في الفحص الحي");
    });

    it("eliminates CSP inline script violation from ThemeProvider and adds CORS/CORP headers for Cairo barcode fonts", () => {
      // Safe no-op in non-DOM environments
      expect(() => applyStoredThemeClass()).not.toThrow();

      const mainTsx = readRepoFile("client/src/main.tsx");
      const storefrontMain = readRepoFile("client/src/storefront-main.tsx");
      expect(mainTsx).toContain("applyStoredThemeClass()");
      expect(mainTsx).toContain('scriptProps={{ type: "application/json" }}');
      expect(storefrontMain).toContain("applyStoredThemeClass()");
      expect(storefrontMain).toContain(
        'scriptProps={{ type: "application/json" }}',
      );

      const staticAssets = readRepoFile(
        "server/middleware/runtimeStaticAssets.ts",
      );
      expect(staticAssets).toContain(
        'res.setHeader("Access-Control-Allow-Origin", "*")',
      );
      expect(staticAssets).toContain(
        'res.setHeader("Cross-Origin-Resource-Policy", "cross-origin")',
      );

      const viteSrc = readRepoFile("server/vite.ts");
      expect(viteSrc).toContain(
        'res.setHeader("Access-Control-Allow-Origin", "*")',
      );
      expect(viteSrc).toContain(
        'res.setHeader("Cross-Origin-Resource-Policy", "cross-origin")',
      );
    });

    it("fixes CustomerStatement duplicate phone, circular review link, and KPI reconciliation clarity", () => {
      const cmdBar = readRepoFile(
        "client/src/components/statements/PartyCommandBar.tsx",
      );
      expect(cmdBar).toContain("hidePhoneButton");

      const banner = readRepoFile(
        "client/src/components/statements/AccountHealthBanner.tsx",
      );
      expect(banner).toContain("isCurrentLocationTarget");
      expect(banner).toContain("useSearch");

      const customerStmt = readRepoFile("client/src/pages/CustomerStatement.tsx");
      expect(customerStmt).toContain("hidePhoneButton");
      expect(customerStmt).toContain("رصيد دائن غير مخصص للفواتير");
      expect(customerStmt).toContain("مطابقة الفواتير:");
    });

    it("aligns DeliveryPartyDetail header KPI with authoritative partyFinancials ledger custody", () => {
      const detail = readRepoFile("client/src/pages/DeliveryPartyDetail.tsx");
      expect(detail).toContain("trpc.delivery.partyFinancials.useQuery");
      expect(detail).toContain("liveCashInCustody");
      expect(detail).toContain("liveShortfall");
      expect(detail).not.toContain("fmt(party.cashInHandStored ?? party.currentBalance)");
    });

    it("keeps every modified page strictly under 1180 lines", () => {
      const pages = [
        "client/src/pages/Vouchers.tsx",
        "client/src/pages/EmployeeAdvances.tsx",
        "client/src/pages/CardAccount.tsx",
        "client/src/pages/AnomalyWatch.tsx",
        "client/src/pages/PurchaseIntegrityCases.tsx",
        "client/src/pages/CustomerStatement.tsx",
        "client/src/pages/DeliveryPartyDetail.tsx",
      ];
      for (const p of pages) {
        const lines = readRepoFile(p).split(/\r?\n/).length;
        expect(lines, `${p} exceeded 1180 lines (${lines})`).toBeLessThan(1180);
      }
    });
  });
});
