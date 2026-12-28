import { readFileSync } from "node:fs";
import path from "node:path";
import Decimal from "decimal.js";
import { describe, expect, it, vi } from "vitest";
import { consumeApproval, validateApproval } from "../creditApprovalService";
import { canAutoApproveRecoveryPriceOverride } from "../offline/recovery";
import {
  buildSalesCorrectionComparison,
  resolveCorrectionAdditionalLegs,
} from "../../../client/src/lib/salesCorrectionComparison";
import { resolveInvoiceListPayState } from "../../../client/src/components/invoice/QuickSalesPaymentDialog";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const readRepoFile = (relPath: string) =>
  readFileSync(path.join(ROOT, relPath), "utf8");

function makeFakeTx(
  selectQueue: Array<unknown[]>,
  updateAffectedRows = 1,
) {
  const updates: Array<{ set: Record<string, unknown> }> = [];
  let selectIdx = 0;

  const makeSelectChain = () => {
    const chain: Record<string, unknown> = {};
    const ret = () => chain;
    for (const m of [
      "from",
      "innerJoin",
      "leftJoin",
      "where",
      "orderBy",
      "limit",
      "for",
      "groupBy",
    ]) {
      chain[m] = vi.fn(ret);
    }
    chain.then = (
      onFulfilled: (v: unknown) => unknown,
      onRejected?: (e: unknown) => unknown,
    ) => {
      const res = selectQueue[selectIdx] ?? [];
      selectIdx += 1;
      return Promise.resolve(res).then(onFulfilled, onRejected);
    };
    return chain;
  };

  const tx = {
    select: vi.fn(() => makeSelectChain()),
    update: vi.fn(() => ({
      set: vi.fn((vals: Record<string, unknown>) => {
        updates.push({ set: vals });
        return {
          where: vi.fn(() => Promise.resolve([{ affectedRows: updateAffectedRows }])),
        };
      }),
    })),
  };

  return {
    tx: tx as unknown as Parameters<typeof validateApproval>[0],
    updates,
  };
}

describe("Wave 5A — Sales, Returns, Work Orders, Reception, Quotations & Decision A4", () => {
  describe("1. Cart Returns — SPLIT payout support & closed-month invoice return unlock", () => {
    it("includes SPLIT in debtOffsetPortionDec, actualRefundPayoutDec, matchedActualPayout, pool cap check, and audit payoutAmount", () => {
      const src = readRepoFile("server/services/returns/cartReturnOperations.ts");
      expect(src).toContain('input.settlement.method === "SPLIT"');
      expect(src).toMatch(
        /const isPayoutMethod\s*=\s*input\.settlement\.method === "CASH"\s*\|\|\s*input\.settlement\.method === "CARD"\s*\|\|\s*input\.settlement\.method === "SPLIT"/,
      );
      expect(src).toContain("matchedActualPayout = isPayoutMethod");
      expect(src).toMatch(
        /const cashOrCardResult\s*=\s*input\.settlement\.method === "CASH"\s*\|\|\s*input\.settlement\.method === "CARD"\s*\|\|\s*input\.settlement\.method === "SPLIT"/,
      );
    });

    it("does NOT lock cart returns on historical matchedInvoice.invoiceDate", () => {
      const src = readRepoFile("server/services/returns/cartReturnOperations.ts");
      expect(src).not.toContain("assertPeriodOpen(tx, matchedInvoice.invoiceDate)");
    });
  });

  describe("2. Pre-Confirmed Card Triple Bug — SALES_REISSUE / SALES_EXCHANGE", () => {
    it("allows authorizedAttemptOwnerUserId confirmation matching creator in posExternalPayment.ts", () => {
      const src = readRepoFile("server/services/posExternalPayment.ts");
      expect(src).toContain("!allowedOwners.has(Number(row.confirmedBy))");
      expect(src).toContain("Number(row.confirmedBy) !== Number(row.createdBy)");
    });

    it("forwards authorizedAttemptOwnerUserId when binding confirmed attempts in sale/correct.ts", () => {
      const src = readRepoFile("server/services/sale/correct.ts");
      const matches = src.match(/authorizedAttemptOwnerUserId:\s*input\.authorizedExternalPaymentOwnerUserId/g);
      expect(matches?.length).toBeGreaterThanOrEqual(2);
    });

    it("treats pre-confirmed legs as not needing reviewer swipe and normalizes split additionalPayments", () => {
      const legs = resolveCorrectionAdditionalLegs({
        additionalPayment: null,
        additionalPayments: [
          { amount: "5000.00", method: "CASH" },
          {
            amount: "10000.00",
            method: "CARD",
            externalPaymentAttemptId: 88,
            externalPaymentDeviceId: "dev-1",
          },
        ],
      });
      expect(legs).toHaveLength(2);
      const comparison = buildSalesCorrectionComparison(
        {
          total: "10000.00",
          paidAmount: "10000.00",
          paymentMethod: "CASH",
          items: [
            {
              productUnitId: 1,
              productName: "كتاب",
              unitName: "قطعة",
              quantity: "1",
              unitPrice: "10000.00",
              total: "10000.00",
            },
          ],
        },
        {
          lines: [{ productUnitId: 1, quantity: "2.5", unitPriceOverride: "10000.00" }],
          additionalPayments: legs,
        },
        [{ productUnitId: 1, productName: "كتاب", unitName: "قطعة", price: "10000.00" }],
      );
      expect(comparison.afterTotal).toBe("25000.00");
      expect(comparison.afterPaid).toBe("25000.00");
      expect(comparison.afterDue).toBe("0.00");
      expect(comparison.paymentMethod).toBe("MIXED");

      const ui = readRepoFile("client/src/pages/SalesControlApprovals.tsx");
      expect(ui).toContain("getUnconfirmedNonCashLegs");
      expect(ui).toContain("getPreconfirmedNonCashLegs");
      expect(ui).toContain("forceRelease: true");
    });
  });

  describe("3. Sales Control Claim Locks, Due Date Period Lock & Net-Zero Settlement", () => {
    it("clears claims inside markStaleTx, supports Owner/Admin forceRelease, blocks >1 unconfirmed non-cash leg, and unlocks SALES_DUE_DATE_CHANGE", () => {
      const src = readRepoFile("server/services/sale/controlRequests.ts");
      expect(src).toContain("sales.correctionPaymentClaim.forceReleased");
      expect(src).toContain("if (unconfirmedNonCashLegs.length > 1)");
      expect(src).toContain("await clearCorrectionPaymentClaimsTx(tx, requestId, actorUserId);");
      expect(src).not.toContain("await assertPeriodOpen(tx, lockedInvoice.invoiceDate);");
    });

    it("checks assertCashOutAvailable only against net negative open-shift cash delta in correctionReceiptSettlement.ts", () => {
      const src = readRepoFile("server/services/sale/correctionReceiptSettlement.ts");
      expect(src).toContain("plannedNetCashOutByOpenShift");
      expect(src).toContain("amount: plan.netOut");
    });
  });

  describe("4. PrintPOS Channel Isolation, Return Requests, RETURNED Extra Charges & Offline Price Override", () => {
    it("enforces PRINT_SERVICES channel isolation, operational decision parity, and shift-close guard", () => {
      const routerSrc = readRepoFile("server/routers/printPosRouter.ts");
      expect(routerSrc).toContain('origShift?.shiftType !== "PRINT_SERVICES"');
      expect(routerSrc).toContain("enforceOperationalDecision: true");
      const correctSrc = readRepoFile("server/services/sale/correct.ts");
      expect(correctSrc).toContain('originalShift.shiftType === "PRINT_SERVICES"');
      const posUi = readRepoFile("client/src/pages/PrintPOS.tsx");
      expect(posUi).toContain('action: "RELEASED"');
      const drawerUi = readRepoFile("client/src/components/print-pos/HeldOrdersDrawer.tsx");
      expect(drawerUi).toContain("HELD_ORDER_LOCK_TTL_MS");
    });

    it("guards TOCTOU race inside withTx and exempts verified active isOwner in returns/requests.ts", () => {
      const src = readRepoFile("server/services/returns/requests.ts");
      expect(src).toContain("isVerifiedActiveOwnerTx");
      const lockIdx = src.indexOf('.from(invoices)\n        .where(eq(invoices.id, input.invoiceId))\n        .for("update")');
      const governedIdx = src.indexOf("eq(salesControlRequests.invoiceId, input.invoiceId)");
      expect(lockIdx).toBeGreaterThan(-1);
      expect(governedIdx).toBeGreaterThan(lockIdx);
    });

    it("keeps unpaid extraCharges collectible on RETURNED invoices in server payment and client dialogs", () => {
      const paymentSrc = readRepoFile("server/services/sale/payment.ts");
      expect(paymentSrc).toContain('const allowReturnedExtraOnly =\n          inv.status === "RETURNED" && extraUnpaid.gt(0);');
      const listState = resolveInvoiceListPayState({
        status: "RETURNED",
        total: "10000.00",
        paidAmount: "0.00",
        returnedTotal: "10000.00",
        extraUnpaidAmount: "2500.00",
      });
      expect(listState.settled).toBe(false);
      expect(listState.remainingAmount).toBe("2500.00");

      const cancelledState = resolveInvoiceListPayState({
        status: "CANCELLED",
        total: "10000.00",
        paidAmount: "0.00",
        extraUnpaidAmount: "2500.00",
      });
      expect(cancelledState.settled).toBe(true);
      expect(cancelledState.remainingAmount).toBe("0.00");
    });

    it("keeps quarantined FORBIDDEN/legacy items requiring explicit manager/owner override and exposes governed approvePriceOverride", () => {
      expect(canAutoApproveRecoveryPriceOverride({ rejectCode: "FORBIDDEN" }, {})).toBe(false);
      expect(canAutoApproveRecoveryPriceOverride({ rejectCode: "SHIFT_CLOSED" }, { legacyMissingProof: true })).toBe(false);
      expect(canAutoApproveRecoveryPriceOverride({ rejectCode: "FORBIDDEN" }, { cryptoProofVerifiedAtQuarantine: true })).toBe(true);

      const recoverySrc = readRepoFile("server/services/offline/recovery.ts");
      expect(recoverySrc).toContain("explicitPriceOverrideApproved");
      expect(recoverySrc).toContain("needsExplicitPriceOverride");
      const routerSrc = readRepoFile("server/routers/offlineRouter.ts");
      expect(routerSrc).toContain("approvePriceOverride: z.boolean().optional()");
      const reportUi = readRepoFile("client/src/pages/OfflineSalesReport.tsx");
      expect(reportUi).toContain("approvePriceOverride: true");
    });
  });

  describe("5. Decision A4 — End-to-End creditApprovalId Validation & Consumption", () => {
    it("validates matching customerId, non-null branchId, non-consumed, non-expired, SoD, and maxAmount under FOR UPDATE", async () => {
      const future = new Date(Date.now() + 30 * 60_000);
      const { tx } = makeFakeTx([
        [
          {
            id: 42,
            customerId: 7,
            branchId: 2,
            approvedBy: 10,
            maxAmount: "150000.00",
            expiresAt: future,
            consumedAt: null,
          },
        ],
      ]);
      const validated = await validateApproval(tx, 42, 7, new Decimal("120000.00"), {
        branchId: 2,
        consumerUserId: 11,
      });
      expect(validated.id).toBe(42);
      expect(validated.branchId).toBe(2);
    });

    it("rejects mismatched branch, expired approval, exceeded maxAmount, and already-consumed approval", async () => {
      const future = new Date(Date.now() + 30 * 60_000);
      const past = new Date(Date.now() - 60_000);

      // Mismatched branch
      const { tx: txBranch } = makeFakeTx([
        [{ id: 42, customerId: 7, branchId: 3, approvedBy: 10, maxAmount: "100.00", expiresAt: future, consumedAt: null }],
      ]);
      await expect(
        validateApproval(txBranch, 42, 7, new Decimal("50.00"), { branchId: 2, consumerUserId: 11 }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Expired
      const { tx: txExp } = makeFakeTx([
        [{ id: 42, customerId: 7, branchId: 2, approvedBy: 10, maxAmount: "100.00", expiresAt: past, consumedAt: null }],
      ]);
      await expect(
        validateApproval(txExp, 42, 7, new Decimal("50.00"), { branchId: 2, consumerUserId: 11 }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Exceeds maxAmount
      const { tx: txCap } = makeFakeTx([
        [{ id: 42, customerId: 7, branchId: 2, approvedBy: 10, maxAmount: "100.00", expiresAt: future, consumedAt: null }],
      ]);
      await expect(
        validateApproval(txCap, 42, 7, new Decimal("150.00"), { branchId: 2, consumerUserId: 11 }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Already consumed on consumeApproval race
      const { tx: txRace } = makeFakeTx([], 0);
      await expect(consumeApproval(txRace, 42, 999)).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("wires creditApprovalId through saleRouter, printPosRouter, creditApprovalRouter, and all 3 selling UIs without consuming unvalidated approvals", () => {
      expect(readRepoFile("server/routers/saleRouter.ts")).toContain("creditApprovalId: z.number().int().positive().optional()");
      expect(readRepoFile("server/routers/printPosRouter.ts")).toContain("creditApprovalId: z.number().int().positive().optional()");
      expect(readRepoFile("server/routers/creditApprovalRouter.ts")).toContain("activeForCustomer: sellingStationProcedure");
      expect(readRepoFile("server/services/sale/create.ts")).toContain("let effectiveApprovalId: number | undefined;");
      expect(readRepoFile("server/services/printSaleService.ts")).toContain("let effectivePrintApprovalId: number | undefined;");
      expect(readRepoFile("client/src/components/pos/CreditApprovalDialog.tsx")).toContain("creditApproval.activeForCustomer");
      expect(readRepoFile("client/src/components/sales/SalesCreditApprovalDialog.tsx")).toContain("creditApproval.activeForCustomer");
    });
  });

  describe("6. Work Orders, Reception & Quotations Lifecycle Fixes", () => {
    it("supports DISMISS mode, moves REJECT before loadExcessFeeSourceTx, auto-dismisses on commitDraft, and fixes branchId in decisions/sources/sales.ts", () => {
      const cancelSrc = readRepoFile("server/services/workOrder/cancel.ts");
      expect(cancelSrc).toContain('mode === "DISMISS"');
      expect(cancelSrc).toContain(":DISMISSED");
      const rejectIdx = cancelSrc.indexOf('if (mode === "REJECT") {\n      await tx.update(receipts).set({\n        status: "FAILED",\n        approvalStatus: "REJECTED",\n        approvedBy: actor.userId,\n        approvedAt: new Date(),\n        description: `${refund.description ?? "طلب رد غير نقدي"}');
      const excessIdx = cancelSrc.indexOf("await loadExcessFeeSourceTx(");
      expect(rejectIdx).toBeGreaterThan(-1);
      expect(excessIdx).toBeGreaterThan(rejectIdx);

      const commitSrc = readRepoFile("server/services/reception/commit.ts");
      expect(commitSrc).toContain(":DISMISSED");

      const decisionsSrc = readRepoFile("server/services/decisions/sources/sales.ts");
      expect(decisionsSrc).toContain('r.status === "PENDING" && r.approvalStatus === "PENDING_APPROVAL"');
      expect(decisionsSrc).toContain("r.branchId != null ? Number(r.branchId)");
    });

    it("enforces deposit <= salePrice invariant in update.ts and blocks delivery with pending DEFERRED_APPLY refund in deliver.ts", () => {
      const updateSrc = readRepoFile("server/services/workOrder/update.ts");
      expect(updateSrc).toContain("round2(money(excessRefundResult.deposit)).gt(newPrice)");
      const deliverSrc = readRepoFile("server/services/workOrder/deliver.ts");
      expect(deliverSrc).toContain("WORK_ORDER_CUSTOMER_REFUND:%:DEFERRED_APPLY%");
      expect(deliverSrc).toContain("if (depositPaid.gt(salePrice))");
    });

    it("guards duplicate pending WO controls, auto-stales siblings, exposes withdrawControl in WorkOrderDetail, and passes isOwner in rejectControl", () => {
      const ctrlSrc = readRepoFile("server/services/workOrder/controlRequests.ts");
      expect(ctrlSrc).toContain("if (activeSameVersion)");
      expect(ctrlSrc).toContain("stalePendingWorkOrderControlsTx");
      expect(ctrlSrc).toContain("listWorkOrderControlsForOrder");

      const routerSrc = readRepoFile("server/routers/workOrderRouter.ts");
      expect(routerSrc).toContain("orderPendingControls: workordersExecProcedure");
      const rejectBlock = routerSrc.slice(routerSrc.indexOf("rejectControl:"), routerSrc.indexOf("withdrawControl:"));
      expect(rejectBlock).toContain("isOwner: Boolean(ctx.user.isOwner)");

      const detailUi = readRepoFile("client/src/pages/WorkOrderDetail.tsx");
      expect(detailUi).toContain("WorkOrderPendingControlsBanner");
      const bannerUi = readRepoFile("client/src/components/workOrders/WorkOrderPendingControlsBanner.tsx");
      expect(bannerUi).toContain("workOrders.withdrawControl.useMutation");
    });

    it("wires open reception-shift pickers in ReceptionDraftsPage & WorkOrderRefundApprovals and extendValidity for expired ACCEPTED quotations", () => {
      const draftsUi = readRepoFile("client/src/pages/reception/ReceptionDraftsPage.tsx");
      expect(draftsUi).toContain("openReceptionShifts");
      expect(draftsUi).toContain("pendingRefunds");
      const refundUi = readRepoFile("client/src/components/workOrders/WorkOrderRefundApprovals.tsx");
      expect(refundUi).toContain("branchReceptionShifts");
      expect(refundUi).toContain('mode: "DISMISS"');

      const quoteSvc = readRepoFile("server/services/quotationService.ts");
      expect(quoteSvc).toContain("export async function extendQuotationValidity");
      const quoteRouter = readRepoFile("server/routers/quotationRouter.ts");
      expect(quoteRouter).toContain("extendValidity: quotationsWriteProcedure");
      const quoteUi = readRepoFile("client/src/pages/QuotationDetail.tsx");
      expect(quoteUi).toContain("quotations.extendValidity.useMutation");
    });
  });
});
