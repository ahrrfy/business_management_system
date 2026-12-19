/**
 * @vitest-environment jsdom
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, beforeEach } from "vitest";
import {
  NON_BLOCKING_SUPPLIER_INVOICE_STATUSES,
  findConflictingSupplierExternalInvoice,
  isBlockingSupplierInvoiceRecord,
  normalizeSupplierExternalInvoiceNumber,
} from "../../../shared/supplierExternalInvoiceNumber";
import { resolveShortfallTargetBranchId } from "../../../shared/shortfallBranchRouting";
import { extractSupplierInvoiceDocumentHeaderAmounts } from "../purchase/supplierInvoiceDraftPolicy";
import { archiveInactiveExternalNumberNorm } from "../purchase/supplierInvoices";
import { computeRequisitionCloseRemainingPlan } from "../purchase/requisitions";
import { formatPurchasePerPieceCostBadge } from "../../../client/src/components/invoice/purchasePrice";
import { computeSupplierInvoiceDraftEditPreview } from "../../../client/src/components/purchases/SupplierInvoiceApprovalGovernanceWorkspace";
import {
  seedReceivedPurchaseLabels,
  takeLabelQueueSeed,
} from "../../../client/src/lib/labelQueueSeed";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const readRepoFile = (relPath: string) =>
  readFileSync(path.join(ROOT, relPath), "utf8");

describe("PR #7: Purchases, Duplicate Paper Invoice Guard, Requisitions, Shortfalls, Returns & Stocktakes", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  describe("1. Normalized Supplier Paper Invoice Duplicate Guard & USD/IQD Draft Header Facts", () => {
    it("normalizes Arabic-Indic/Persian digits, collapses separators, and strips leading zeros on pure numeric strings", () => {
      expect(normalizeSupplierExternalInvoiceNumber("  ٠٠١٢٥  ")).toBe("125");
      expect(normalizeSupplierExternalInvoiceNumber("۰۰۱۲۵")).toBe("125");
      expect(normalizeSupplierExternalInvoiceNumber("0000125")).toBe("125");
      expect(normalizeSupplierExternalInvoiceNumber("000")).toBe("0");
      expect(normalizeSupplierExternalInvoiceNumber(" INV / 2026 - ٠٠٤٥ ")).toBe(
        "inv-2026-0045",
      );
      expect(normalizeSupplierExternalInvoiceNumber("inv\\2026   0045")).toBe(
        "inv-2026-0045",
      );
    });

    it("excludes VOIDED, CANCELLED, and REVERSED invoices from blocking reuse while catching active collisions per supplier", () => {
      expect(NON_BLOCKING_SUPPLIER_INVOICE_STATUSES).toEqual([
        "VOIDED",
        "CANCELLED",
        "REVERSED",
      ]);
      expect(
        isBlockingSupplierInvoiceRecord({ status: "DRAFT", draftState: "VOIDED" }),
      ).toBe(false);
      expect(
        isBlockingSupplierInvoiceRecord({ status: "REVERSED", draftState: "ACTIVE" }),
      ).toBe(false);
      expect(
        isBlockingSupplierInvoiceRecord({ status: "CANCELLED", draftState: null }),
      ).toBe(false);
      expect(
        isBlockingSupplierInvoiceRecord({ status: "POSTED", draftState: "ACTIVE" }),
      ).toBe(true);

      const rows = [
        {
          id: 10,
          supplierId: 5,
          externalInvoiceNumber: "00125",
          status: "DRAFT",
          draftState: "VOIDED",
        },
        {
          id: 11,
          supplierId: 5,
          externalInvoiceNumber: "00125",
          status: "REVERSED",
          draftState: "ACTIVE",
        },
        {
          id: 12,
          supplierId: 9,
          externalInvoiceNumber: "125",
          status: "POSTED",
          draftState: "ACTIVE",
        },
      ];

      // Voided/reversed rows for supplier 5 and active row for different supplier 9 do not block
      expect(
        findConflictingSupplierExternalInvoice(rows, {
          supplierId: 5,
          externalInvoiceNumber: "٠٠١٢٥",
        }),
      ).toBeNull();

      // Adding an active row for supplier 5 blocks normalized match unless excluded as self during edit
      const withActive = [
        ...rows,
        {
          id: 13,
          supplierId: 5,
          externalInvoiceNumber: "0125",
          status: "PENDING_APPROVAL",
          draftState: "ACTIVE",
        },
      ];
      expect(
        findConflictingSupplierExternalInvoice(withActive, {
          supplierId: 5,
          externalInvoiceNumber: "  ١٢٥ ",
        })?.id,
      ).toBe(13);
      expect(
        findConflictingSupplierExternalInvoice(withActive, {
          supplierId: 5,
          externalInvoiceNumber: "  ١٢٥ ",
          excludeSupplierInvoiceId: 13,
        }),
      ).toBeNull();
    });

    it("archives externalNumberNorm deterministically on voided/reversed rows to free the DB unique key", () => {
      const archivedVoid = archiveInactiveExternalNumberNorm("inv-2026-45", 88, "voided");
      const archivedRev = archiveInactiveExternalNumberNorm("inv-2026-45", 88, "reversed");
      expect(archivedVoid).toBe("inv-2026-45#voided:88");
      expect(archivedRev).toBe("inv-2026-45#reversed:88");
      expect(archivedVoid.length).toBeLessThanOrEqual(160);
    });

    it("preserves USD document tax/discount facts on supplier invoice draft edits instead of feeding IQD book columns back as USD", () => {
      const fromCanonical = extractSupplierInvoiceDocumentHeaderAmounts({
        currency: "USD",
        agreedRate: "1500",
        taxAmount: "15000.00",
        discountAmount: "7500.00",
        payloadCanonical: JSON.stringify({
          currency: "USD",
          taxAmount: "10.0000",
          discountAmount: "5.0000",
        }),
      });
      expect(fromCanonical).toEqual({
        documentTaxAmount: "10.00",
        documentDiscountAmount: "5.00",
      });

      const fromRateFallback = extractSupplierInvoiceDocumentHeaderAmounts({
        currency: "USD",
        agreedRate: "1500",
        taxAmount: "15000.00",
        discountAmount: "7500.00",
        payloadCanonical: null,
      });
      expect(fromRateFallback).toEqual({
        documentTaxAmount: "10.00",
        documentDiscountAmount: "5.00",
      });

      const iqdDoc = extractSupplierInvoiceDocumentHeaderAmounts({
        currency: "IQD",
        agreedRate: null,
        taxAmount: "2500.00",
        discountAmount: "500.00",
        payloadCanonical: null,
      });
      expect(iqdDoc).toEqual({
        documentTaxAmount: "2500.00",
        documentDiscountAmount: "500.00",
      });
    });

    it("tolerates intermediate MoneyInput values like '.' while typing '.5' in supplier invoice draft preview", () => {
      expect(() =>
        computeSupplierInvoiceDraftEditPreview({
          currency: "USD",
          lines: [{ invoicedBaseQuantity: 4, unitPrice: "." }],
          taxAmount: ".",
          discountAmount: ".",
          agreedRate: ".",
        }),
      ).not.toThrow();

      expect(
        computeSupplierInvoiceDraftEditPreview({
          currency: "USD",
          lines: [{ invoicedBaseQuantity: 4, unitPrice: "." }],
          taxAmount: ".",
          discountAmount: ".",
          agreedRate: ".",
        }),
      ).toEqual({
        totalDoc: "0.00",
        totalIqd: null,
      });

      expect(
        computeSupplierInvoiceDraftEditPreview({
          currency: "USD",
          lines: [{ invoicedBaseQuantity: 4, unitPrice: ".5" }],
          taxAmount: ".25",
          discountAmount: ".",
          agreedRate: "1500",
        }),
      ).toEqual({
        totalDoc: "2.25",
        totalIqd: "3375.00",
      });
    });
  });

  describe("2. Purchase Per-Piece Unit-Cost Badge, Sticky Bar Clearance & Post-GRN Barcode Labels", () => {
    it("displays live per-piece unit cost badge only when conversionFactor > 1 for IQD and USD lines", () => {
      expect(
        formatPurchasePerPieceCostBadge({
          unitPrice: "1500",
          conversionFactor: 1,
          currency: "IQD",
        }),
      ).toBeNull();

      expect(
        formatPurchasePerPieceCostBadge({
          unitPrice: "18000",
          conversionFactor: 12,
          currency: "IQD",
        }),
      ).toBe("= 1,500 د.ع للقطعة الواحدة");

      expect(
        formatPurchasePerPieceCostBadge({
          unitPrice: "12",
          conversionFactor: 12,
          currency: "USD",
          agreedRate: "1500",
        }),
      ).toBe("= 1,500 د.ع للقطعة الواحدة");
    });

    it("seeds /barcode-labels queue with received unit IDs, copy counts, and product fallback", () => {
      const count = seedReceivedPurchaseLabels(
        [
          {
            productUnitId: 101,
            productId: 501,
            receivedBaseQuantity: 24,
            conversionFactor: 12, // 2 packs received => 2 pack labels
          },
          {
            productUnitId: 102,
            productId: 502,
            receivedBaseQuantity: 7,
            conversionFactor: 1, // 7 pieces received => 7 piece labels
          },
          {
            productUnitId: null,
            productId: 503,
            receivedBaseQuantity: 5,
          },
        ],
        "PO-2026-0042",
      );
      expect(count).toBe(3);

      const seed = takeLabelQueueSeed();
      expect(seed).not.toBeNull();
      expect(seed?.productUnitIds).toEqual([101, 102]);
      expect(seed?.productIds).toEqual([503]);
      expect(seed?.countsByUnitId).toEqual({ 101: 2, 102: 7 });
      expect(seed?.note).toContain("PO-2026-0042");
    });

    it("excludes explicitly unreceived lines (receivedBaseQuantity: 0) on SHORT_CLOSED or partially received POs", () => {
      const count = seedReceivedPurchaseLabels(
        [
          {
            productUnitId: 201,
            productId: 601,
            quantity: 5,
            baseQuantity: 60,
            receivedBaseQuantity: 36,
            conversionFactor: 12, // 3 cartons actually received
          },
          {
            productUnitId: 202,
            productId: 602,
            quantity: 8,
            baseQuantity: 8,
            receivedBaseQuantity: 0, // unreceived line on SHORT_CLOSED PO => must produce 0 labels!
            conversionFactor: 1,
          },
          {
            productUnitId: null,
            productId: 603,
            quantity: "4",
            baseQuantity: 4,
            receivedBaseQuantity: "0.0000", // string zero received => must also be excluded!
          },
        ],
        "PO-2026-0099",
      );
      expect(count).toBe(1);

      const seed = takeLabelQueueSeed();
      expect(seed).not.toBeNull();
      expect(seed?.productUnitIds).toEqual([201]);
      expect(seed?.productIds).toBeUndefined();
      expect(seed?.countsByUnitId).toEqual({ 201: 3 });

      // When every line on a PO has receivedBaseQuantity: 0, zero labels are seeded
      expect(
        seedReceivedPurchaseLabels(
          [
            {
              productUnitId: 202,
              quantity: 10,
              baseQuantity: 10,
              receivedBaseQuantity: 0,
            },
          ],
          "PO-2026-0100",
        ),
      ).toBe(0);
      expect(takeLabelQueueSeed()).toBeNull();
    });

    it("keeps PurchaseNew sticky bar clear of table rows (pb-24) and exposes post-GRN barcode label action", () => {
      const purchaseNewSrc = readRepoFile("client/src/pages/PurchaseNew.tsx");
      expect(purchaseNewSrc).toContain("pb-24");
      const termsIdx = purchaseNewSrc.indexOf("<TermsAndNotes");
      const stickyIdx = purchaseNewSrc.indexOf("sticky bottom-0");
      expect(termsIdx).toBeGreaterThan(-1);
      expect(stickyIdx).toBeGreaterThan(termsIdx);

      const grnLabelBtnSrc = readRepoFile(
        "client/src/components/purchases/PrintReceivedBarcodeLabelsButton.tsx",
      );
      expect(grnLabelBtnSrc).toContain("طباعة ملصقات باركود البضاعة المستلمة");
      expect(grnLabelBtnSrc).toContain("/barcode-labels");
    });
  });

  describe("3. PO Maker Withdraw, Base-Unit-Safe Requisition closeRemaining & Shortfall Branch Routing", () => {
    it("computes base-unit-safe closeRemaining plan across pack units while preserving DB check-constraint ordering", () => {
      // Unfulfilled requisition cannot use closeRemaining (must cancel instead)
      const unfulfilled = computeRequisitionCloseRemainingPlan([
        {
          id: 1,
          requestedBaseQuantity: 120,
          approvedBaseQuantity: 120,
          orderedBaseQuantity: 0,
          receivedBaseQuantity: 0,
        },
      ]);
      expect(unfulfilled.canClose).toBe(false);
      expect(unfulfilled.blockReason).toBe("NO_FULFILLMENT_YET");

      // Partially ordered & received in pack units (e.g., 10 cartons = 120 base approved, 6 cartons = 72 ordered & received)
      const partialReceived = computeRequisitionCloseRemainingPlan([
        {
          id: 1,
          requestedBaseQuantity: 120,
          approvedBaseQuantity: 120,
          orderedBaseQuantity: 72,
          receivedBaseQuantity: 72,
        },
        {
          id: 2,
          requestedBaseQuantity: 24,
          approvedBaseQuantity: 24,
          orderedBaseQuantity: 0,
          receivedBaseQuantity: 0,
        },
      ]);
      expect(partialReceived.canClose).toBe(true);
      expect(partialReceived.totalClosedBase).toBe(48 + 24);
      expect(partialReceived.nextStatus).toBe("FULFILLED");
      expect(partialReceived.lines).toEqual([
        { id: 1, nextApprovedBaseQuantity: 72, closedBaseQuantity: 48 },
        { id: 2, nextApprovedBaseQuantity: 0, closedBaseQuantity: 24 },
      ]);

      // Partially ordered but PO not yet received => closes remaining unordered base qty and transitions to FULLY_ORDERED
      const partialOrderedNotReceived = computeRequisitionCloseRemainingPlan([
        {
          id: 1,
          requestedBaseQuantity: 100,
          approvedBaseQuantity: 100,
          orderedBaseQuantity: 40,
          receivedBaseQuantity: 10,
        },
      ]);
      expect(partialOrderedNotReceived.canClose).toBe(true);
      expect(partialOrderedNotReceived.totalClosedBase).toBe(60);
      expect(partialOrderedNotReceived.nextStatus).toBe("FULLY_ORDERED");
    });

    it("routes BackorderShortfall PO/requisition creation to the active branch with zero silent ?? 1 fallback (G3)", () => {
      // Branch-bound manager/warehouse resolves to their assigned branch
      expect(
        resolveShortfallTargetBranchId({
          canCrossBranches: false,
          userBranchId: 3,
          pickedBranchId: null,
          selectedRowBranchIds: [3],
        }),
      ).toEqual({ ok: true, branchId: 3 });

      // Cross-branch attempt by branch-bound user is rejected
      expect(
        resolveShortfallTargetBranchId({
          canCrossBranches: false,
          userBranchId: 3,
          pickedBranchId: 2,
          selectedRowBranchIds: [2],
        }),
      ).toMatchObject({ ok: false, reason: "CROSS_BRANCH_FORBIDDEN" });

      // Owner/Admin viewing all branches must select rows from a single branch (or pick a branch explicitly)
      expect(
        resolveShortfallTargetBranchId({
          canCrossBranches: true,
          userBranchId: null,
          pickedBranchId: null,
          selectedRowBranchIds: [2, 4],
        }),
      ).toMatchObject({ ok: false, reason: "MULTI_BRANCH_SELECTION" });

      expect(
        resolveShortfallTargetBranchId({
          canCrossBranches: true,
          userBranchId: null,
          pickedBranchId: null,
          selectedRowBranchIds: [],
        }),
      ).toMatchObject({ ok: false, reason: "NO_BRANCH_SELECTED" });

      expect(
        resolveShortfallTargetBranchId({
          canCrossBranches: true,
          userBranchId: null,
          pickedBranchId: 4,
          selectedRowBranchIds: [4],
        }),
      ).toEqual({ ok: true, branchId: 4 });

      const shortfallPageSrc = readRepoFile(
        "client/src/pages/BackorderShortfall.tsx",
      );
      expect(shortfallPageSrc).toContain("resolveShortfallTargetBranchId");
      expect(shortfallPageSrc).not.toMatch(/branchId\s*(?:\?\?|\|\|)\s*1\b/);
    });
  });

  describe("4. PurchaseReturnPortal Escape Hatch & Stocktake/Adjustment Lifecycle", () => {
    it("provides unfreeze/new-return and clear-selection escape hatches in PurchaseReturnPortal without breaking retry button order", () => {
      const portalSrc = readRepoFile(
        "client/src/components/returns/PurchaseReturnPortal.tsx",
      );
      const retryIdx = portalSrc.indexOf("تحديث نتيجة الطلب");
      const resetIdx = portalSrc.indexOf("بدء مرتجع جديد / تغيير المورد");
      expect(retryIdx).toBeGreaterThan(-1);
      expect(resetIdx).toBeGreaterThan(retryIdx);
      expect(portalSrc).toContain("purchase-return-clear-selection");
    });

    it("supports REVIEW-phase stocktake scope additions, branch-manager stocktake cancel, and maker self-withdrawal of pending adjustments/revaluations", () => {
      const unknownScansSrc = readRepoFile(
        "server/services/stocktake/unknownScans.ts",
      );
      expect(unknownScansSrc).toContain("addItemToStocktakeScope");
      expect(unknownScansSrc).toContain('session.status === "REVIEW"');

      const stocktakeRouterSrc = readRepoFile(
        "server/routers/stocktakeRouter.ts",
      );
      expect(stocktakeRouterSrc).toContain(
        "addItemToScope: inventoryManagerProcedure",
      );
      expect(stocktakeRouterSrc).toContain("cancel: inventoryManagerProcedure");
      expect(stocktakeRouterSrc).not.toMatch(/cancel:\s*adminProcedure/);

      const adjSrc = readRepoFile(
        "server/services/inventory/adjustmentApproval.ts",
      );
      const revalSrc = readRepoFile(
        "server/services/inventory/costRevaluationRequest.ts",
      );
      expect(adjSrc).toContain("export async function withdrawStockAdjustment");
      expect(revalSrc).toContain(
        "export async function withdrawCostRevaluation",
      );
    });
  });
});
