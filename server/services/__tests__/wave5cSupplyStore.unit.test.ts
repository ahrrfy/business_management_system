import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dismissVariance,
  requestAdjustment,
  voidReconciliation,
} from "../digitalCards/walletOpsService";
import { reportMismatch } from "../digitalCards/pricingMismatch";
import { withdrawLossRefund } from "../digitalCards/reversalService";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const readRepoFile = (relPath: string) =>
  readFileSync(path.join(ROOT, relPath), "utf8");

/**
 * Helper to create a minimal chainable fake Drizzle transaction where
 * sequential `.select(...)` calls resolve from `selectQueue`, and `.update` /
 * `.insert` / `.delete` calls are recorded for exact assertions.
 */
function makeFakeTx(selectQueue: Array<unknown[]>) {
  const updates: Array<{ set: Record<string, unknown> }> = [];
  const inserts: Array<{ values: unknown }> = [];
  const deletes: Array<unknown> = [];
  let selectIdx = 0;

  const nextSelectResult = () => {
    const res = selectQueue[selectIdx] ?? [];
    selectIdx += 1;
    return res;
  };

  const makeSelectChain = () => {
    const chain: Record<string, unknown> = {};
    const ret = () => chain;
    for (const method of [
      "from",
      "innerJoin",
      "leftJoin",
      "where",
      "orderBy",
      "limit",
      "for",
      "groupBy",
    ]) {
      chain[method] = vi.fn(ret);
    }
    // Make the chain awaitable directly (Drizzle queries are thenables)
    chain.then = (
      onFulfilled: (v: unknown) => unknown,
      onRejected?: (e: unknown) => unknown,
    ) => Promise.resolve(nextSelectResult()).then(onFulfilled, onRejected);
    return chain;
  };

  const tx = {
    select: vi.fn(() => makeSelectChain()),
    update: vi.fn(() => ({
      set: vi.fn((vals: Record<string, unknown>) => {
        updates.push({ set: vals });
        return {
          where: vi.fn(() => Promise.resolve([{ affectedRows: 1 }])),
        };
      }),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((vals: unknown) => {
        inserts.push({ values: vals });
        return Promise.resolve([{ insertId: 999 }]);
      }),
    })),
    delete: vi.fn((tbl: unknown) => ({
      where: vi.fn(() => {
        deletes.push(tbl);
        return Promise.resolve([{ affectedRows: 1 }]);
      }),
    })),
  };

  return { tx: tx as unknown as Parameters<typeof dismissVariance>[0], updates, inserts, deletes };
}

describe("Wave 5C — Purchasing, Inventory, Storefront SRQ, Digital Cards & Migration 0452", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("1. Emergency PO Sole-Owner Support & PO Sibling Stale", () => {
    it("allows sole active Owner while preserving multi-owner SOD and blocking non-owners in controls.ts", () => {
      const src = readRepoFile("server/services/purchase/controls.ts");
      expect(src).toContain("if (resolvedActor.isOwner)");
      expect(src).toContain("eq(users.isOwner, true)");
      expect(src).toContain("eq(users.isActive, true)");
      expect(src).toContain("ne(users.id, actor.userId)");
      expect(src).toContain("if (otherActiveOwner)");
      expect(src).toContain("معتمد الاستثناء الطارئ لا يعتمد أمر الشراء نفسه");
    });

    it("marks sibling PENDING PO control requests STALE on terminal PO transitions (excluding EMERGENCY_ORDER)", () => {
      const src = readRepoFile("server/services/purchase/controls.ts");
      expect(src).toContain('if (request.kind !== "EMERGENCY_ORDER")');
      expect(src).toContain("ne(purchaseOrderControlRequests.id, input.requestId)");
      expect(src).toContain('status: "STALE"');
    });

    it("removes literal (SHORT_CLOSE) English enum suffix from PurchaseOrderShortCloseButton UI", () => {
      const ui = readRepoFile("client/src/components/purchases/PurchaseOrderShortCloseButton.tsx");
      expect(ui).not.toContain("(SHORT_CLOSE)");
    });
  });

  describe("2. Purchase Charges VOIDED Lifecycle & Migration 0452", () => {
    it("adds VOIDED to purchaseCharges.status enum and chk_purchase_charge_lifecycle in schema + migration 0452 + journal", () => {
      const schema = readRepoFile("drizzle/schema/purchasesAndAp.ts");
      expect(schema).toContain('status: mysqlEnum("status", ["DRAFT", "POSTED", "REVERSED", "VOIDED"])');
      expect(schema).toContain("${table.status} = 'VOIDED'");

      const migration = readRepoFile("drizzle/migrations/0452_purchase_charges_voided.sql");
      expect(migration).toContain("chk_purchase_charge_lifecycle");
      expect(migration).toContain("purchaseCharges");
      expect(migration).toContain("VOIDED");
      expect(migration).toContain("PREPARE stmt_0452_col");

      const journal = JSON.parse(
        readRepoFile("drizzle/migrations/meta/_journal.json"),
      ) as { entries: Array<{ idx: number; tag: string }> };
      const entry452 = journal.entries.find((e) => e.idx === 452);
      expect(entry452).toBeDefined();
      expect(entry452?.tag).toBe("0452_purchase_charges_voided");
    });

    it("implements voidPurchaseChargeDraft, sibling STALE sweep, router endpoints, and UI callers", () => {
      const svc = readRepoFile("server/services/purchase/purchaseCharges.ts");
      expect(svc).toContain("export async function voidPurchaseChargeDraft(");
      expect(svc).toContain("export async function withdrawPurchaseChargeControl(");
      expect(svc).toContain('status: "VOIDED"');
      expect(svc).toContain('action: "purchaseCharge.voidDraft"');
      expect(svc).toContain("archivedEvidenceHash");
      expect(svc).toContain("ne(purchaseChargeControlRequests.id, input.requestId)");

      const router = readRepoFile("server/routers/purchaseChargesRouter.ts");
      expect(router).toContain("voidDraft:");
      expect(router).toContain("withdrawControl:");
      expect(router).toContain('"VOIDED"');

      const page = readRepoFile("client/src/pages/PurchaseChargesGovernance.tsx");
      expect(page).toContain("trpc.purchaseCharges.voidDraft.useMutation");
      expect(page).toContain("trpc.purchaseCharges.withdrawControl.useMutation");

      const workspace = readRepoFile("client/src/components/purchases/PurchaseChargesGovernanceWorkspace.tsx");
      expect(workspace).toContain("إلغاء المسودة");
      expect(workspace).toContain("VOIDED");
      expect(workspace).toContain("onWithdraw={onWithdrawControl}");
    });
  });

  describe("3. Purchase Requisitions & Maker Withdraw Across All 5 Purchasing Governance Queues", () => {
    it("supports direct DRAFT requisition cancel, removes PARTIALLY_ORDERED from cancellable, and stales sibling pending requests", () => {
      const reqSvc = readRepoFile("server/services/purchase/requisitions.ts");
      expect(reqSvc).toContain("export async function cancelDraftPurchaseRequisition(");
      expect(reqSvc).toContain("ne(purchaseRequisitionControlRequests.id, input.requestId)");

      const purchaseRouter = readRepoFile("server/routers/purchaseRouter.ts");
      expect(purchaseRouter).toContain("cancelDraftRequisition:");

      const reqUi = readRepoFile("client/src/pages/PurchaseRequisitions.tsx");
      expect(reqUi).toContain("trpc.purchases.cancelDraftRequisition.useMutation");
      // PARTIALLY_ORDERED uses closeRemainingRequisition ("اغلاق المتبقي"), NOT requestRequisitionCancel
      const cancellableBlock = reqUi.slice(
        reqUi.indexOf("const cancellable ="),
        reqUi.indexOf("const isDraftCancel ="),
      );
      expect(cancellableBlock).not.toContain("PARTIALLY_ORDERED");
    });

    it("wires maker withdraw across all 5 purchasing governance queues (service -> router -> page -> workspace -> GovernanceApprovalQueue)", () => {
      // 1) Supplier Payments (+ Refunds)
      const spSvc = readRepoFile("server/services/purchase/supplierPayments.ts");
      expect(spSvc).toContain("export async function withdrawSupplierPaymentRequest(");
      expect(spSvc).toContain("export async function withdrawSupplierPaymentRefundRequest(");
      expect(spSvc).toContain("activeInvoiceGuard: null");
      expect(spSvc).toContain("lockLinkedSupplierVoucherTx");
      expect(readRepoFile("server/routers/supplierPaymentsRouter.ts")).toContain("withdrawPayment:");
      expect(readRepoFile("server/routers/supplierPaymentsRouter.ts")).toContain("withdrawRefund:");
      expect(readRepoFile("client/src/pages/SupplierPaymentsGovernance.tsx")).toContain(
        "trpc.supplierPayments.withdrawPayment.useMutation",
      );
      expect(readRepoFile("client/src/pages/SupplierPaymentsGovernance.tsx")).toContain(
        "trpc.supplierPayments.withdrawRefund.useMutation",
      );

      // 2) Purchase Returns (+ Reversals)
      const prSvc = readRepoFile("server/services/purchase/returnGovernance.ts");
      expect(prSvc).toContain("export async function withdrawPurchaseReturnRequest(");
      expect(prSvc).toContain("export async function withdrawPurchaseReturnReversalRequest(");
      expect(readRepoFile("server/routers/purchaseReturnGovernanceRouter.ts")).toContain("withdrawReturn:");
      expect(readRepoFile("server/routers/purchaseReturnGovernanceRouter.ts")).toContain("withdrawReversal:");
      expect(readRepoFile("client/src/pages/PurchaseReturnsGovernance.tsx")).toContain(
        "trpc.purchaseReturnGovernance.withdrawReturn.useMutation",
      );
      expect(readRepoFile("client/src/pages/PurchaseReturnsGovernance.tsx")).toContain(
        "trpc.purchaseReturnGovernance.withdrawReversal.useMutation",
      );

      // 3) Goods Receipt Reversals (+ sibling STALE sweep)
      const grnSvc = readRepoFile("server/services/purchase/goodsReceipts.ts");
      expect(grnSvc).toContain("export async function withdrawGoodsReceiptReversal(");
      expect(grnSvc).toContain("ne(goodsReceiptReversalRequests.id, input.requestId)");
      expect(readRepoFile("server/routers/goodsReceiptReversalRouter.ts")).toContain("withdrawReversal:");
      expect(readRepoFile("client/src/pages/GoodsReceiptReversalGovernance.tsx")).toContain(
        "trpc.goodsReceiptReversal.withdrawReversal.useMutation",
      );

      // 4) Supplier Invoice Approvals (+ sibling STALE sweep)
      const siaSvc = readRepoFile("server/services/purchase/supplierInvoices.ts");
      expect(siaSvc).toContain("export async function withdrawSupplierInvoiceApproval(");
      expect(siaSvc).toContain("ne(supplierInvoiceApprovalRequests.id, input.requestId)");
      expect(readRepoFile("server/routers/supplierInvoiceApprovalRouter.ts")).toContain("withdrawApproval:");
      expect(readRepoFile("client/src/pages/SupplierInvoiceApprovalGovernance.tsx")).toContain(
        "trpc.supplierInvoiceApproval.withdrawApproval.useMutation",
      );

      // 5) Shared GovernanceApprovalQueue supports onWithdraw
      const queue = readRepoFile("client/src/components/purchases/GovernanceApprovalQueue.tsx");
      expect(queue).toContain("onWithdraw?:");
      expect(queue).toContain("سحب طلبي");
    });
  });

  describe("4. Inventory (Cost Wave Withdraw, Duplicate Pending Adjustment Guard, Stocktake USER SOD)", () => {
    it("implements withdrawCostWave end-to-end (service + router + CostWaveDetailDialog UI)", () => {
      const svc = readRepoFile("server/services/inventory/costWaveService.ts");
      expect(svc).toContain("export async function withdrawCostWave(");
      expect(svc).toContain("withdrawnByMakerOrOwner: true");

      const router = readRepoFile("server/routers/inventoryRouter.ts");
      expect(router).toContain("withdrawCostWave:");

      const dialog = readRepoFile("client/src/components/costWave/CostWaveDetailDialog.tsx");
      expect(dialog).toContain("trpc.inventory.withdrawCostWave.useMutation");
      expect(dialog).toContain("سحب الموجة");
    });

    it("guards requestStockAdjustment against duplicate PENDING_APPROVAL requests per (branchId, variantId)", () => {
      const svc = readRepoFile("server/services/inventory/adjustmentApproval.ts");
      expect(svc).toContain("تعذّر فتح طلب تسوية مخزون مكرر");
      expect(svc).toContain("eq(stockAdjustmentRequests.branchId, input.branchId)");
      expect(svc).toContain("eq(stockAdjustmentRequests.variantId, input.variantId)");
      expect(svc).toContain('eq(stockAdjustmentRequests.status, "PENDING_APPROVAL")');
    });

    it("filters out stocktake sessions where non-elevated actor is assigned as a USER counter in MyWork", () => {
      const src = readRepoFile("server/services/decisions/sources/operationalExtended.ts");
      expect(src).toContain("stocktakeAssignments");
      expect(src).toContain('eq(stocktakeAssignments.method, "USER")');
      expect(src).toContain("!assignedSessionIds.has(Number(r.id))");
    });
  });

  describe("5. Storefront Quote Requests (SRQ) Re-Quoting", () => {
    it("allows re-quoting a QUOTED SRQ when linked quotation is non-CONVERTED and expires old quotation atomically", () => {
      const srqAdmin = readRepoFile("server/services/storeAdmin/storefrontQuoteRequestAdminService.ts");
      expect(srqAdmin).toContain('QUOTED: ["CONTACTED", "CLOSED", "CANCELLED"]');
      expect(srqAdmin).toContain('request.status !== "CONTACTED" && request.status !== "QUOTED"');
      expect(srqAdmin).toContain('request.officialQuotationStatus === "CONVERTED"');

      const quoteSvc = readRepoFile("server/services/quotationService.ts");
      expect(quoteSvc).toContain('sourceRequest.status !== "CONTACTED" && sourceRequest.status !== "QUOTED"');
      expect(quoteSvc).toContain('prevQuote?.status === "CONVERTED"');
      expect(quoteSvc).toContain("supersededQuotation");
      expect(quoteSvc).toContain('status: "EXPIRED"');

      const ui = readRepoFile("client/src/pages/store/StoreQuoteRequests.tsx");
      expect(ui).toContain('request.officialQuotationStatus !== "CONVERTED"');
      expect(ui).toContain("اعادة تسعير");
    });
  });

  describe("6. Digital Cards & Wallet Operations (Runtime + Wiring)", () => {
    it("dismissVariance closes VARIANCE_OPEN as RESOLVED without GL posting when called by an independent manager or Owner", async () => {
      const now = new Date("2026-12-28T08:00:00.000Z");
      const { tx, updates, inserts } = makeFakeTx([
        // 1. preview walletId from digitalWalletReconciliations (canonical parent-first lock order)
        [{ walletId: 7 }],
        // 2. lockWallet -> digitalWallets FOR UPDATE
        [{ id: 7, branchId: 1, isActive: true, currentBalance: "50000.00" }],
        // 3. select digitalWalletReconciliations FOR UPDATE
        [
          {
            id: 41,
            walletId: 7,
            branchId: 1,
            businessDate: "2026-12-28",
            expectedBalance: "50000.00",
            actualBalance: "500000.00",
            variance: "450000.00",
            status: "VARIANCE_OPEN",
            countedBy: 12,
            notes: "جرد مسائي",
            createdAt: now,
          },
        ],
        // 4. resolveApprovalActor -> users select
        [{ id: 99, role: "manager", isOwner: false, isActive: true }],
        // 5. pending adjustments check
        [],
      ]);

      const res = await dismissVariance(
        tx,
        { reconciliationId: 41, reason: "خطأ مطبعي في إدخال الصفر الإضافي" },
        { userId: 99, branchId: 1, role: "manager", isOwner: false },
      );

      expect(res).toEqual({ reconciliationId: 41, mode: "DISMISSED" });
      expect(updates).toHaveLength(1);
      expect(updates[0].set.status).toBe("RESOLVED");
      expect(updates[0].set.reviewedBy).toBe(99);
      expect(String(updates[0].set.notes)).toContain("[DISMISSED:خطأ مطبعي في إدخال الصفر الإضافي]");
      expect(inserts.length).toBeGreaterThanOrEqual(1); // audit log written
    });

    it("voidReconciliation deletes erroneous VARIANCE_OPEN row after writing audit snapshot so day can be recounted", async () => {
      const now = new Date("2026-12-28T08:00:00.000Z");
      const { tx, deletes, inserts } = makeFakeTx([
        // 1. preview walletId + 2. lockWallet (canonical parent-first lock order)
        [{ walletId: 7 }],
        [{ id: 7, branchId: 1, isActive: true, currentBalance: "50000.00" }],
        [
          {
            id: 42,
            walletId: 7,
            branchId: 1,
            businessDate: "2026-12-28",
            expectedBalance: "50000.00",
            actualBalance: "500000.00",
            variance: "450000.00",
            status: "VARIANCE_OPEN",
            countedBy: 12,
            notes: null,
            createdAt: now,
          },
        ],
        // Owner can void even if countedBy === actor.userId
        [{ id: 12, role: "admin", isOwner: true, isActive: true }],
        [],
      ]);

      const res = await voidReconciliation(
        tx,
        { reconciliationId: 42, reason: "خطأ مطبعي في الرقم الفعلي وسنعيد المطابقة" },
        { userId: 12, branchId: 1, role: "admin", isOwner: true },
      );

      expect(res).toEqual({ reconciliationId: 42, mode: "VOIDED" });
      expect(deletes).toHaveLength(1);
      expect(inserts.length).toBeGreaterThanOrEqual(1); // audit log written before delete
    });

    it("dismissVariance enforces SOD for non-owner counter and blocks when a pending adjustment exists", async () => {
      const now = new Date("2026-12-28T08:00:00.000Z");
      // Case A: non-owner counter tries to self-dismiss
      const fakeSelf = makeFakeTx([
        [{ walletId: 7 }],
        [{ id: 7, branchId: 1, isActive: true, currentBalance: "50000.00" }],
        [
          {
            id: 43,
            walletId: 7,
            branchId: 1,
            businessDate: "2026-12-28",
            expectedBalance: "50000.00",
            actualBalance: "55000.00",
            variance: "5000.00",
            status: "VARIANCE_OPEN",
            countedBy: 12,
            notes: null,
            createdAt: now,
          },
        ],
        [{ id: 12, role: "manager", isOwner: false, isActive: true }],
      ]);
      await expect(
        dismissVariance(
          fakeSelf.tx,
          { reconciliationId: 43, reason: "خطأ مطبعي في الإدخال اليومي" },
          { userId: 12, branchId: 1, role: "manager", isOwner: false },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Case B: pending adjustment exists on wallet
      const fakePending = makeFakeTx([
        [{ walletId: 7 }],
        [{ id: 7, branchId: 1, isActive: true, currentBalance: "50000.00" }],
        [
          {
            id: 44,
            walletId: 7,
            branchId: 1,
            businessDate: "2026-12-28",
            expectedBalance: "50000.00",
            actualBalance: "55000.00",
            variance: "5000.00",
            status: "VARIANCE_OPEN",
            countedBy: 12,
            notes: null,
            createdAt: now,
          },
        ],
        [{ id: 1, role: "admin", isOwner: true, isActive: true }],
        [{ id: 888 }],
      ]);
      await expect(
        dismissVariance(
          fakePending.tx,
          { reconciliationId: 44, reason: "خطأ مطبعي في الإدخال اليومي" },
          { userId: 1, branchId: 1, role: "admin", isOwner: true },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("requestAdjustment blocks duplicate PENDING_APPROVAL adjustment on the same wallet", async () => {
      const { tx } = makeFakeTx([
        // 1. lockWallet -> digitalWallets
        [{ id: 7, branchId: 1, isActive: true, currentBalance: "100000.00" }],
        // 2. clientRequestId replay check -> none
        [],
        // 3. existing PENDING_APPROVAL adjustment -> found #505
        [{ id: 505 }],
      ]);

      await expect(
        requestAdjustment(
          tx,
          {
            walletId: 7,
            amount: "1000.00",
            direction: "IN",
            reason: "تصحيح رصيد مكرر",
            clientRequestId: "req-dup-001",
          },
          { userId: 10, branchId: 1, role: "manager" },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("reportMismatch blocks duplicate OPEN mismatch report per (branchId, offeringId)", async () => {
      const { tx } = makeFakeTx([
        // 1. digitalOfferings + digitalCurrentPrices snapshot
        [{ providerId: 3, priceVersionId: 19 }],
        // 2. digitalOfferings parent row FOR UPDATE lock
        [{ id: 22 }],
        // 3. existing OPEN report -> found #77
        [{ id: 77 }],
      ]);

      await expect(
        reportMismatch(
          tx,
          {
            branchId: 1,
            offeringId: 22,
            reportedProviderShare: "9500.00",
            notes: "تغيير تكلفة المزود",
          },
          { userId: 10, branchId: 1, role: "manager" },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("withdrawLossRefund allows maker withdrawal when no digitalRefundItems exist and blocks non-maker or evidenced items", async () => {
      // Maker withdraws cleanly (owner/admin user without persisted policy)
      const makerUser = {
        id: 25,
        role: "manager",
        isActive: true,
        isOwner: false,
        customRoleId: null,
        permissionsOverride: null,
        atomicPermissions: null,
        operationPolicy: null,
        accessExpiresAt: null,
        branchId: 1,
      };
      const fakeOk = makeFakeTx([
        // assertServiceOperationTx -> loadOperationUserTx (probe + user)
        [{ customRoleId: null }],
        [makerUser],
        // withdrawLossRefund -> loadOperationUserTx (probe + user)
        [{ customRoleId: null }],
        [makerUser],
        // lockLossRefundInvoice -> invoices
        [{ id: 300, branchId: 1 }],
        // lockDetails -> digitalSaleDetails
        [
          {
            id: 901,
            invoiceId: 300,
            fulfillmentStatus: "LOSS_REFUND_PENDING",
            lossRefundRequestedBy: 25,
            sellPriceSnapshot: "15000.00",
            providerShareSnapshot: "14000.00",
          },
        ],
        // digitalRefundItems check -> none
        [],
      ]);

      const withdrawn = await withdrawLossRefund(
        fakeOk.tx,
        { invoiceId: 300, detailIds: [901], reason: "طلب بالخطأ" },
        { userId: 25, branchId: 1, role: "manager" },
      );
      expect(withdrawn).toEqual({ invoiceId: 300, withdrawn: 1 });
      expect(fakeOk.updates[0].set).toMatchObject({
        fulfillmentStatus: "ISSUED",
        lossRefundRequestedBy: null,
        lossRefundRequestedAt: null,
        lossRefundReason: null,
      });

      // Non-maker cannot withdraw another user's pending request
      const fakeOther = makeFakeTx([
        [{ customRoleId: null }],
        [{ ...makerUser, id: 26 }],
        [{ customRoleId: null }],
        [{ ...makerUser, id: 26 }],
        [{ id: 300, branchId: 1 }],
        [
          {
            id: 901,
            invoiceId: 300,
            fulfillmentStatus: "LOSS_REFUND_PENDING",
            lossRefundRequestedBy: 25,
            sellPriceSnapshot: "15000.00",
            providerShareSnapshot: "14000.00",
          },
        ],
        [],
      ]);
      await expect(
        withdrawLossRefund(
          fakeOther.tx,
          { invoiceId: 300, detailIds: [901] },
          { userId: 26, branchId: 1, role: "manager" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Blocked when digitalRefundItems reservation/evidence exists
      const fakeEvidenced = makeFakeTx([
        [{ customRoleId: null }],
        [makerUser],
        [{ customRoleId: null }],
        [makerUser],
        [{ id: 300, branchId: 1 }],
        [
          {
            id: 901,
            invoiceId: 300,
            fulfillmentStatus: "LOSS_REFUND_PENDING",
            lossRefundRequestedBy: 25,
            sellPriceSnapshot: "15000.00",
            providerShareSnapshot: "14000.00",
          },
        ],
        [{ id: 7001 }],
      ]);
      await expect(
        withdrawLossRefund(
          fakeEvidenced.tx,
          { invoiceId: 300, detailIds: [901] },
          { userId: 25, branchId: 1, role: "manager" },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("verifies all 4 InvoiceDigitalCards gates, accurate reject wording, and DismissWalletVarianceSection wiring", () => {
      const cardsUi = readRepoFile("client/src/components/digitalCards/InvoiceDigitalCards.tsx");
      const canReadAdminBlock = cardsUi.slice(
        cardsUi.indexOf("const canReadAdmin ="),
        cardsUi.indexOf("const canReadPos ="),
      );
      expect(canReadAdminBlock).not.toContain("costVisible");
      expect(cardsUi).toContain("const showCost = canReadAdmin && digitalAccess.costVisible();");
      expect(cardsUi).toContain("!me.data?.isOwner");
      expect(cardsUi).toContain("trpc.digitalCards.reversal.withdrawLossRefund.useMutation");
      expect(cardsUi).toContain("سحب طلبي");

      const registry = readRepoFile("shared/decisionRegistry.ts");
      expect(registry).toContain("الرفض يلغي طلب ردّ الخسارة ويعيد البطاقات إلى حالتها الصادرة");

      const walletsRouter = readRepoFile("server/routers/digitalCards/walletsRouter.ts");
      expect(walletsRouter).toContain("dismissVariance:");

      const reviewPage =
        readRepoFile("client/src/pages/digitalCards/DigitalReview.tsx") +
        "\n" +
        readRepoFile("client/src/components/digitalCards/WalletReviewPanels.tsx");
      expect(reviewPage).toContain("DismissWalletVarianceSection");

      const dismissComp = readRepoFile("client/src/components/digitalCards/DismissWalletVarianceSection.tsx");
      expect(dismissComp).toContain("trpc.digitalCards.wallets.dismissVariance.useMutation");
    });
  });
});
