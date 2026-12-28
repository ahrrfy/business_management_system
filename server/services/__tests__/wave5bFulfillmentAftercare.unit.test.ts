import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type Table } from "drizzle-orm";
import type { Tx } from "../../db";
import type { StoredOperationSnapshot } from "../authorization/operationAuthority";
import {
  getOperationPermission,
  type OperationPolicy,
} from "@shared/operationPermissions";

const hoisted = vi.hoisted(() => ({
  tx: null as Tx | null,
  currentUser: null as StoredOperationSnapshot | null,
  assertPeriodOpen: vi.fn(async () => undefined),
  findIdempotentRefId: vi.fn(async () => null as number | null),
  checkIdempotency: vi.fn(async () => null as number | null),
  recordIdempotencyKey: vi.fn(async () => undefined),
  postEntry: vi.fn(async () => 1),
  adjustCustomerBalance: vi.fn(async () => undefined),
  adjustSupplierBalance: vi.fn(async () => undefined),
  logAuditTx: vi.fn(async () => undefined),
  syncInvoiceSadaqahInTx: vi.fn(async () => undefined),
  activeAssignedChargeIds: new Set<number>(),
  fulfillmentCostVisible: true,
  lockedCaseState: null as Record<string, unknown> | null,
  chargeRow: null as Record<string, unknown> | null,
  requestRow: null as Record<string, unknown> | null,
  selectQueue: [] as Array<unknown[]>,
  updates: [] as Array<{ table: string; values: Record<string, unknown> }>,
  inserts: [] as Array<{ table: string; values: unknown }>,
  lockCashOk: true,
}));

vi.mock("../tx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tx")>()),
  withTx: async (fn: (tx: Tx) => Promise<unknown>) => fn(hoisted.tx!),
  enqueuePostCommit: vi.fn(),
}));

vi.mock("../periodLockService", () => ({
  assertPeriodOpen: hoisted.assertPeriodOpen,
}));

vi.mock("../idempotency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../idempotency")>()),
  findIdempotentRefId: hoisted.findIdempotentRefId,
  checkIdempotency: hoisted.checkIdempotency,
  recordIdempotencyKey: hoisted.recordIdempotencyKey,
}));

vi.mock("../ledgerService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ledgerService")>()),
  postEntry: hoisted.postEntry,
  adjustCustomerBalance: hoisted.adjustCustomerBalance,
  adjustSupplierBalance: hoisted.adjustSupplierBalance,
  adjustDeliveryBalance: vi.fn(async () => undefined),
}));

vi.mock("../auditService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auditService")>()),
  logAuditTx: hoisted.logAuditTx,
}));

vi.mock("../zakatSadaqah/invoiceHook", () => ({
  syncInvoiceSadaqahInTx: hoisted.syncInvoiceSadaqahInTx,
}));

vi.mock("../cash/cashAvailability", () => ({
  assertCashOutAvailable: vi.fn(async () => undefined),
  assertTreasuryOutException: vi.fn(),
  computeDrawerCashBalance: vi.fn(async () => undefined),
  lockMaterializedCashReceiptSourceForWrite: vi.fn(async () => null),
  authorizeExternalTreasuryDisbursement: vi.fn(async () => ({})),
  assertApprovedTreasuryOutAvailable: vi.fn(async () => undefined),
  lockCashSourceForUpdate: vi.fn(async () => undefined),
}));

vi.mock("../fulfillment/visibility", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fulfillment/visibility")>()),
  fulfillmentCostVisibleTx: vi.fn(async () => hoisted.fulfillmentCostVisible),
}));

vi.mock("../fulfillment/chargeDelivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fulfillment/chargeDelivery")>()),
  activeConsignmentAssignedChargeIdsTx: vi.fn(
    async () => new Set(hoisted.activeAssignedChargeIds),
  ),
  settleAssignedChargeAtCounterTx: vi.fn(async () => undefined),
}));

vi.mock("../authorization/operationAuthority", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../authorization/operationAuthority")>();
  return {
    ...original,
    loadOperationUserTx: vi.fn(async () => hoisted.currentUser!),
    assertOperationAuthorityTx: vi.fn(
      async (
        _tx: Tx,
        _actor: unknown,
        pathKey: string,
        legacy: boolean | ((current: StoredOperationSnapshot) => boolean),
      ) => {
        const current = hoisted.currentUser!;
        const hasCatalogEntry = getOperationPermission(pathKey) != null;
        const allowed =
          (hasCatalogEntry
            ? original.storedCanonicalOperationAllowed(current, pathKey)
            : undefined) ??
          (typeof legacy === "function" ? legacy(current) : legacy);
        if (!allowed) {
          throw Object.assign(new Error(`operation forbidden: ${pathKey}`), {
            code: "FORBIDDEN",
          });
        }
        return true;
      },
    ),
  };
});

vi.mock("../fulfillment/aftercare", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../fulfillment/aftercare")>();
  return {
    ...original,
    lockedCase: vi.fn(async () => hoisted.lockedCaseState!),
  };
});

import { storedOperationUser } from "../authorization/operationAuthority";
import { validateAftercareSourceRightsTx } from "../fulfillment/componentRightsValuation";
import {
  assertAftercareCapsTx,
  isMissingHeldProductEligible,
  type SourceSnapshot,
} from "../fulfillment/aftercareSources";
import { withdrawAftercareSettlement } from "../fulfillment/aftercareSettlement";
import {
  cancelFulfillmentCharge,
  collectFulfillmentCharges,
  settleFulfillmentChargePayee,
} from "../fulfillment/charges";
import { computeCourierExcessRemainingAmount } from "../fulfillment/chargeQueries";
import { fulfillmentMutationContext } from "../fulfillment/core";
import { cancelFulfillmentRequest } from "../fulfillment/requests";
import {
  chargeCancelAvailable,
  chargeCompletionAvailable,
  chargeStatusDisplayLabel,
} from "../../../client/src/components/fulfillment/ChargesWorkspace";

function makeFakeTx(): Tx {
  const nextResult = () => hoisted.selectQueue.shift() ?? [];
  const makeQuery = () => {
    const query = {
      from: () => query,
      innerJoin: () => query,
      leftJoin: () => query,
      where: () => query,
      orderBy: () => query,
      groupBy: () => query,
      limit: () => query,
      offset: () => query,
      for: () => query,
      then: (
        onFulfilled?: (rows: unknown[]) => unknown,
        onRejected?: (err: unknown) => unknown,
      ) => Promise.resolve(nextResult()).then(onFulfilled, onRejected),
    };
    return query;
  };
  return {
    select: () => makeQuery(),
    update: (table: Table) => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          hoisted.updates.push({ table: getTableName(table), values });
          return [{ affectedRows: 1 }];
        },
      }),
    }),
    insert: (table: Table) => ({
      values: async (values: unknown) => {
        hoisted.inserts.push({ table: getTableName(table), values });
        return [{ insertId: 777 }];
      },
    }),
  } as unknown as Tx;
}

function setCurrentUser(
  role: string,
  options: {
    id?: number;
    owner?: boolean;
    branchId?: number;
    policy?: OperationPolicy;
  } = {},
) {
  hoisted.currentUser = storedOperationUser({
    id: options.id ?? 10,
    role,
    isActive: true,
    isOwner: options.owner ?? false,
    customRoleId: null,
    branchId: options.branchId ?? 1,
    permissionsOverride: null,
    operationPolicy: options.policy ?? null,
  });
  return {
    userId: options.id ?? 10,
    branchId: options.branchId ?? 1,
    role: options.owner ? "admin" : role,
    isOwner: options.owner ?? false,
  };
}

function makeSourceSnapshot(
  overrides: {
    sourceType?: string;
    invoiceDate?: Date;
    isGift?: boolean;
  } = {},
): SourceSnapshot {
  return {
    invoice: {
      id: 101,
      branchId: 1,
      customerId: 50,
      invoiceNumber: "INV-101",
      sourceType: overrides.sourceType ?? "POS",
      status: "PAID",
      invoiceDate: overrides.invoiceDate ?? new Date("2025-01-10T00:00:00Z"),
      subtotal: "1000.00",
      discountAmount: "0.00",
      taxAmount: "0.00",
      total: "1000.00",
      paidAmount: "1000.00",
      returnedTotal: "0.00",
    },
    items: [
      {
        id: 201,
        invoiceId: 101,
        variantId: 301,
        workOrderId: overrides.sourceType === "WORKORDER" ? 401 : null,
        baseQuantity: 2,
        returnedBaseQuantity: 0,
        returnedRestockedBaseQuantity: 0,
        isGift: overrides.isGift ?? false,
        total: "1000.00",
        lineCost: "600.00",
      },
    ],
    components: [],
    orderSource: undefined,
    pureWorkOrder: null,
  } as unknown as SourceSnapshot;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.tx = makeFakeTx();
  hoisted.selectQueue = [];
  hoisted.updates = [];
  hoisted.inserts = [];
  hoisted.activeAssignedChargeIds = new Set();
  hoisted.fulfillmentCostVisible = true;
  hoisted.findIdempotentRefId.mockResolvedValue(null);
  hoisted.checkIdempotency.mockResolvedValue(null);
  hoisted.assertPeriodOpen.mockResolvedValue(undefined);
  hoisted.lockedCaseState = null;
  hoisted.chargeRow = null;
  hoisted.requestRow = null;
});

describe("Wave 5B Group 5 — Aftercare & Component Rights (A1-A4)", () => {
  it("A1: validateAftercareSourceRightsTx checks current date instead of historical invoiceDate", async () => {
    const historicalInvoiceDate = new Date("2024-02-01T00:00:00Z");
    const source = makeSourceSnapshot({ invoiceDate: historicalInvoiceDate });
    const beforeCall = Date.now();

    // Stop cleanly after period check by queuing empty posted/reservations + ineligible product
    hoisted.selectQueue.push(
      [], // componentRightsAdjustments
      [], // aftercareSettlements reservations
      [{ isConsignment: false, isService: false, productType: "STANDARD" }], // productVariants+products
      [
        {
          id: 901,
          movementType: "OUT",
          variantId: 301,
          branchId: 1,
          quantity: 2,
          referenceType: "INVOICE",
          referenceId: 101,
        },
      ],
    );

    await validateAftercareSourceRightsTx(
      hoisted.tx!,
      {
        source,
        rights: [
          {
            invoiceItemId: 201,
            originalBundleComponentId: null,
            componentVariantId: 301,
            baseQuantity: 1,
            originalMovementId: 901,
            usableBaseQuantity: 1,
            damagedBaseQuantity: 0,
            commercialAmount: "500.00",
            originalIssueValue: "300.00",
            costEvidence: "صرف أصلي موثق",
            costEvidenceReference: "MOV-901",
          },
        ],
      },
      { userId: 1, branchId: 1, role: "manager" },
    );

    const afterCall = Date.now();
    expect(hoisted.assertPeriodOpen).toHaveBeenCalledTimes(1);
    const checkedDate = (
      hoisted.assertPeriodOpen.mock.calls[0] as unknown[]
    )[1] as Date;
    expect(checkedDate).toBeInstanceOf(Date);
    expect(checkedDate.getTime()).toBeGreaterThanOrEqual(beforeCall - 1000);
    expect(checkedDate.getTime()).toBeLessThanOrEqual(afterCall + 1000);
    expect(checkedDate.getTime()).not.toBe(historicalInvoiceDate.getTime());
  });

  it("A2: assertAftercareCapsTx rejects MISSING_HELD on WORKORDER, isGift, isConsignment, isService, and DIGITAL_CARD up front", async () => {
    const baseLine = {
      originalInvoiceItemId: 201,
      componentVariantId: 301,
      baseQuantity: 1,
      disposition: "MISSING_HELD" as const,
      originalMovementId: 901,
    };

    // 1. WORKORDER source invoice
    hoisted.selectQueue.push([{ quantity: 0 }]);
    await expect(
      assertAftercareCapsTx(
        hoisted.tx!,
        makeSourceSnapshot({ sourceType: "WORKORDER" }),
        [baseLine],
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 2. Gift invoice item
    hoisted.selectQueue.push([{ quantity: 0 }]);
    await expect(
      assertAftercareCapsTx(
        hoisted.tx!,
        makeSourceSnapshot({ isGift: true }),
        [baseLine],
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 3. Consignment, Service, and DIGITAL_CARD products
    for (const product of [
      { isConsignment: true, isService: false, productType: "STANDARD" },
      { isConsignment: false, isService: true, productType: "STANDARD" },
      { isConsignment: false, isService: false, productType: "DIGITAL_CARD" },
    ]) {
      expect(isMissingHeldProductEligible(product)).toBe(false);
      hoisted.selectQueue.push([{ quantity: 0 }], [product]);
      await expect(
        assertAftercareCapsTx(hoisted.tx!, makeSourceSnapshot(), [baseLine]),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    }

    expect(
      isMissingHeldProductEligible({
        isConsignment: false,
        isService: false,
        productType: "STANDARD",
      }),
    ).toBe(true);
  });

  it("A3: active Owner and authorized manager (approveSettlement) can withdraw REQUESTED settlements; unauthorized third-party cashier cannot", async () => {
    const settlementRow = {
      id: 44,
      caseId: 12,
      branchId: 1,
      status: "REQUESTED",
      version: 1,
      createdBy: 99,
      approvedBy: null,
      previewHash: "h".repeat(64),
    };
    hoisted.lockedCaseState = {
      row: { id: 12, branchId: 1, version: 2, status: "IN_PROGRESS" },
      source: makeSourceSnapshot(),
      lines: [],
    };

    // 1. Active Owner (userId 5 != createdBy 99) can withdraw REQUESTED settlement
    const ownerActor = setCurrentUser("admin", { id: 5, owner: true });
    hoisted.selectQueue.push([settlementRow], [settlementRow]);
    const ownerRes = await withdrawAftercareSettlement(
      {
        id: 44,
        expectedVersion: 1,
        clientRequestId: "withdraw-owner-0001",
        reason: "تغيرت معطيات التسوية بعد مغادرة طالبها",
      },
      ownerActor,
    );
    expect(ownerRes).toEqual({ id: 44, replay: false });
    expect(hoisted.updates).toContainEqual({
      table: "aftercareSettlements",
      values: { status: "WITHDRAWN", version: 2 },
    });
    expect(hoisted.logAuditTx).toHaveBeenCalledWith(
      hoisted.tx,
      ownerActor,
      expect.objectContaining({
        action: "delivery.fulfillment.aftercare.settlementWithdraw",
        newValue: expect.objectContaining({
          withdrawnByOverride: true,
          overrideKind: "OWNER",
        }),
      }),
    );

    // 2. Authorized manager with approveSettlement can withdraw REQUESTED settlement
    hoisted.updates = [];
    hoisted.logAuditTx.mockClear();
    const managerActor = setCurrentUser("manager", { id: 6, owner: false });
    hoisted.selectQueue.push([settlementRow], [settlementRow]);
    const managerRes = await withdrawAftercareSettlement(
      {
        id: 44,
        expectedVersion: 1,
        clientRequestId: "withdraw-manager-0002",
        reason: "سحب إداري لطلب تسوية متوقف",
      },
      managerActor,
    );
    expect(managerRes).toEqual({ id: 44, replay: false });
    expect(hoisted.logAuditTx).toHaveBeenCalledWith(
      hoisted.tx,
      managerActor,
      expect.objectContaining({
        newValue: expect.objectContaining({
          withdrawnByOverride: true,
          overrideKind: "APPROVER_MANAGER",
        }),
      }),
    );

    // 3. Unauthorized third-party cashier (id 7 != createdBy 99, no approveSettlement) is rejected
    const thirdPartyCashier = setCurrentUser("cashier", {
      id: 7,
      owner: false,
    });
    hoisted.selectQueue.push([settlementRow], [settlementRow]);
    await expect(
      withdrawAftercareSettlement(
        {
          id: 44,
          expectedVersion: 1,
          clientRequestId: "withdraw-cashier-0003",
          reason: "محاولة سحب غير مخولة",
        },
        thirdPartyCashier,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("A3 & A4: AftercareSettlementPanel exposes Owner/manager withdraw, preserves CHECK rail, and gates pendingExternal to CARD only", () => {
    const panelSrc = readFileSync(
      path.join(
        REPO_ROOT,
        "client/src/components/fulfillment/AftercareSettlementPanel.tsx",
      ),
      "utf8",
    );
    expect(panelSrc).toContain("Boolean(me.data?.isOwner)");
    expect(panelSrc).toContain("canApprove");
    expect(panelSrc).not.toContain('rail.method !== "CHECK"');
    expect(panelSrc).toContain('{rail.method === "CARD" && (');
  });
});

describe("Wave 5B Group 5 — Fulfillment Charges & Requests (B1-B3)", () => {
  it("B1: cancelFulfillmentCharge cancels DRAFT with zero GL entries", async () => {
    const cashier = setCurrentUser("cashier", { id: 11 });
    const draftCharge = {
      id: 55,
      branchId: 1,
      requestId: null,
      invoiceId: null,
      customerId: 7,
      category: "SERVICE",
      status: "DRAFT",
      description: "أجر مكرر بالخطأ",
      amount: "2500.00",
      externalCost: "0.00",
      paidAmount: "0.00",
      refundedAmount: "0.00",
      payeePaidAmount: "0.00",
      payeeSupplierId: null,
      payeePartyId: null,
      payeeUserId: null,
      payeeName: null,
      payeePhone: null,
      createdBy: 11,
      approvedBy: null,
      approvedAt: null,
      completedBy: null,
      completedAt: null,
      completionEvidence: null,
      legacyPostedAt: null,
      cancelledBy: null,
      cancelledAt: null,
      reason: null,
      version: 1,
      clientRequestId: "create-55",
      sourceHash: "s".repeat(64),
    };
    const cancelledCharge = {
      ...draftCharge,
      status: "CANCELLED",
      cancelledBy: 11,
      version: 2,
      reason: "إدخال مكرر قبل الاعتماد",
    };
    hoisted.selectQueue.push([draftCharge], [draftCharge], [cancelledCharge]);

    const out = await cancelFulfillmentCharge(
      {
        id: 55,
        expectedVersion: 1,
        clientRequestId: "cancel-draft-55",
        reason: "إدخال مكرر قبل الاعتماد",
      },
      cashier,
    );

    expect(out.status).toBe("CANCELLED");
    expect(hoisted.postEntry).not.toHaveBeenCalled();
    expect(hoisted.adjustCustomerBalance).not.toHaveBeenCalled();
    expect(hoisted.adjustSupplierBalance).not.toHaveBeenCalled();
    expect(hoisted.logAuditTx).toHaveBeenCalledWith(
      hoisted.tx,
      { userId: 11, branchId: 1 },
      expect.objectContaining({
        action: "delivery.fulfillment.charges.cancel",
        entityId: 55,
      }),
    );
  });

  it("B1: cancelFulfillmentCharge reverses accrual/cost GL on unpaid APPROVED charge and rejects paid charges", async () => {
    const manager = setCurrentUser("manager", { id: 12 });
    const approvedShopExpense = {
      id: 56,
      branchId: 1,
      requestId: null,
      invoiceId: null,
      customerId: null,
      category: "SHOP_EXPENSE",
      status: "APPROVED",
      description: "مصروف متعهد غير منفذ",
      amount: "0.00",
      externalCost: "4000.00",
      paidAmount: "0.00",
      refundedAmount: "0.00",
      payeePaidAmount: "0.00",
      payeeSupplierId: 3,
      payeePartyId: null,
      payeeUserId: null,
      payeeName: null,
      payeePhone: null,
      createdBy: 11,
      approvedBy: 12,
      approvedAt: new Date(),
      completedBy: null,
      completedAt: null,
      completionEvidence: null,
      legacyPostedAt: null,
      cancelledBy: null,
      cancelledAt: null,
      reason: null,
      version: 2,
      clientRequestId: "create-56",
      sourceHash: "s".repeat(64),
    };
    const cancelledExpense = {
      ...approvedShopExpense,
      status: "CANCELLED",
      version: 3,
    };

    hoisted.selectQueue.push(
      [approvedShopExpense], // preview load
      [approvedShopExpense], // locked load
      [], // existing fulfillmentChargePayments
      [{ id: 801 }], // accrued FULFILLMENT_CHARGE_COST:56
      [], // no prior FULFILLMENT_CHARGE_COST_REV:56
      [cancelledExpense], // final load
    );

    const out = await cancelFulfillmentCharge(
      {
        id: 56,
        expectedVersion: 2,
        clientRequestId: "cancel-approved-56",
        reason: "إلغاء مصروف معتمد قبل أي سداد",
      },
      manager,
    );

    expect(out.status).toBe("CANCELLED");
    expect(hoisted.postEntry).toHaveBeenCalledWith(
      hoisted.tx,
      expect.objectContaining({
        dedupeKey: "FULFILLMENT_CHARGE_COST_REV:56",
        supplierId: 3,
      }),
    );
    expect(hoisted.adjustSupplierBalance).toHaveBeenCalledTimes(1);

    // Paid APPROVED charge must be rejected
    const paidService = {
      ...approvedShopExpense,
      id: 57,
      category: "SERVICE",
      customerId: 7,
      amount: "2000.00",
      externalCost: "0.00",
      paidAmount: "500.00",
      payeeSupplierId: null,
    };
    hoisted.selectQueue.push([paidService], [paidService], []);
    await expect(
      cancelFulfillmentCharge(
        {
          id: 57,
          expectedVersion: 2,
          clientRequestId: "cancel-paid-57",
          reason: "محاولة إلغاء أجر مقبوض",
        },
        manager,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // Active consignment assignment must block cancelling APPROVED charge
    const assignedCharge = {
      ...approvedShopExpense,
      id: 58,
      category: "SERVICE",
      customerId: 7,
      amount: "2000.00",
      externalCost: "0.00",
      paidAmount: "0.00",
      payeeSupplierId: null,
    };
    hoisted.activeAssignedChargeIds.add(58);
    hoisted.selectQueue.push([assignedCharge], [assignedCharge], []);
    await expect(
      cancelFulfillmentCharge(
        {
          id: 58,
          expectedVersion: 2,
          clientRequestId: "cancel-assigned-58",
          reason: "محاولة إلغاء أجر مسند لشحنة",
        },
        manager,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    hoisted.activeAssignedChargeIds.clear();

    // COMPLETED charge must be rejected
    const completedCharge = {
      ...assignedCharge,
      id: 59,
      status: "COMPLETED",
    };
    hoisted.selectQueue.push([completedCharge], [completedCharge]);
    await expect(
      cancelFulfillmentCharge(
        {
          id: 59,
          expectedVersion: 2,
          clientRequestId: "cancel-completed-59",
          reason: "محاولة إلغاء أجر مكتمل",
        },
        manager,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("B1: settleFulfillmentChargePayee auto-completes SHOP_EXPENSE & PASS_THROUGH upon full settlement", async () => {
    const manager = setCurrentUser("manager", { id: 12 });
    const shopExpense = {
      id: 60,
      branchId: 1,
      requestId: null,
      invoiceId: null,
      customerId: null,
      category: "SHOP_EXPENSE",
      status: "APPROVED",
      description: "مصروف تغليف خاص",
      amount: "0.00",
      externalCost: "3000.00",
      paidAmount: "0.00",
      refundedAmount: "0.00",
      payeePaidAmount: "0.00",
      payeeSupplierId: 3,
      payeePartyId: null,
      payeeUserId: null,
      payeeName: null,
      payeePhone: null,
      createdBy: 11,
      approvedBy: 12,
      approvedAt: new Date(),
      completedBy: null,
      completedAt: null,
      completionEvidence: null,
      legacyPostedAt: null,
      version: 2,
    };
    hoisted.selectQueue.push(
      [shopExpense], // previewRow
      [
        {
          id: 5,
          status: "OPEN",
          branchId: 1,
          userId: 12,
        },
      ], // shift lock in lockTenderTx
      [shopExpense], // locked row
    );

    const res = await settleFulfillmentChargePayee(
      {
        id: 60,
        expectedVersion: 2,
        clientRequestId: "settle-shop-60",
        amount: "3000.00",
        tender: { method: "CASH", cashBucket: "DRAWER", shiftId: 5 },
      },
      manager,
    );
    expect(res.receiptId).toBe(777);
    const chargeUpdate = hoisted.updates.find(
      (u) => u.table === "fulfillmentCharges",
    );
    expect(chargeUpdate?.values).toMatchObject({
      payeePaidAmount: "3000.00",
      status: "COMPLETED",
      completedBy: 12,
    });
    expect(chargeUpdate?.values.completionEvidence).toBeTruthy();

    // Also verify PASS_THROUGH auto-completes when collected == amount and payeePaid == externalCost
    hoisted.updates = [];
    const passThrough = {
      ...shopExpense,
      id: 61,
      category: "PASS_THROUGH",
      customerId: 7,
      amount: "3000.00",
      externalCost: "3000.00",
      paidAmount: "3000.00",
      refundedAmount: "0.00",
      payeePaidAmount: "0.00",
    };
    hoisted.selectQueue.push(
      [passThrough],
      [{ id: 5, status: "OPEN", branchId: 1, userId: 12 }],
      [passThrough],
    );
    await settleFulfillmentChargePayee(
      {
        id: 61,
        expectedVersion: 2,
        clientRequestId: "settle-pass-through-61",
        amount: "3000.00",
        tender: { method: "CASH", cashBucket: "DRAWER", shiftId: 5 },
      },
      manager,
    );
    const ptUpdate = hoisted.updates.find(
      (u) => u.table === "fulfillmentCharges",
    );
    expect(ptUpdate?.values).toMatchObject({
      payeePaidAmount: "3000.00",
      status: "COMPLETED",
      completedBy: 12,
    });

    // Workspace helpers preserve existing completion contract and improve display labels
    expect(
      chargeCompletionAvailable({ status: "APPROVED", category: "PASS_THROUGH" }),
    ).toBe(false);
    expect(
      chargeCompletionAvailable({ status: "APPROVED", category: "SHOP_EXPENSE" }),
    ).toBe(false);
    expect(
      chargeStatusDisplayLabel({ status: "APPROVED", category: "PASS_THROUGH" }),
    ).not.toBe("معتمد — بانتظار الإكمال");
    expect(
      chargeStatusDisplayLabel({ status: "APPROVED", category: "SHOP_EXPENSE" }),
    ).not.toBe("معتمد — بانتظار الإكمال");
    expect(
      chargeCancelAvailable({
        status: "DRAFT",
        paidAmount: "0.00",
        payeePaidAmount: "0.00",
      }),
    ).toBe(true);
    expect(
      chargeCancelAvailable({
        status: "APPROVED",
        paidAmount: "0.00",
        payeePaidAmount: "0.00",
      }),
    ).toBe(true);
    expect(
      chargeCancelAvailable({
        status: "APPROVED",
        paidAmount: "100.00",
        payeePaidAmount: "0.00",
      }),
    ).toBe(false);
    expect(
      chargeCancelAvailable({
        status: "CANCELLED",
        paidAmount: "0.00",
        payeePaidAmount: "0.00",
      }),
    ).toBe(false);
  });

  it("B1: router exposes cancel without requireDb and ChargesWorkspace wires cancel + hides actions on CANCELLED rows", () => {
    const routerSrc = readFileSync(
      path.join(REPO_ROOT, "server/routers/fulfillmentChargesRouter.ts"),
      "utf8",
    );
    const uiSrc = readFileSync(
      path.join(
        REPO_ROOT,
        "client/src/components/fulfillment/ChargesWorkspace.tsx",
      ),
      "utf8",
    );
    expect(routerSrc).toContain("cancel: deliveryCashierProcedure");
    expect(routerSrc).not.toContain("requireDb(");
    expect(uiSrc).toContain(
      "trpc.delivery.fulfillment.charges.cancel.useMutation()",
    );
    expect(uiSrc).toContain('row.status === "CANCELLED" ? (');
  });

  it("B2: cxRefund key fits <= 40 chars for branchId >= 10, collectFulfillmentCharges uses fulfillment. prefix, and courier excess subtracts UNDO reversals", async () => {
    // 1. Shortened operation key stays <= 40 chars even for multi-digit branchId
    const actor = { userId: 1, branchId: 9999, role: "manager" };
    const ctx = fulfillmentMutationContext(
      "charge.cxRefund.9999",
      { clientRequestId: "cx-refund-branch-9999" },
      { amount: "500.00" },
      actor,
      9999,
    );
    expect(ctx.operation).toBe("fulfillment.charge.cxRefund.9999");
    expect(ctx.operation.length).toBeLessThanOrEqual(40);

    // 2. collectFulfillmentCharges prepends "fulfillment." on cross-mode replay guard
    const cashier = setCurrentUser("cashier", { id: 15, branchId: 12 });
    hoisted.findIdempotentRefId.mockResolvedValueOnce(999);
    await expect(
      collectFulfillmentCharges(
        {
          branchId: 12,
          clientRequestId: "collect-cross-mode-key",
          allocations: [{ chargeId: 1, expectedVersion: 1, amount: "100.00" }],
          amount: "100.00",
          tender: { method: "CASH", cashBucket: "DRAWER", shiftId: 1 },
        },
        cashier,
      ),
    ).rejects.toThrow(/مقسّم/);
    expect(hoisted.findIdempotentRefId).toHaveBeenCalledWith(
      hoisted.tx,
      "fulfillment.charge.collect.split.12",
      "collect-cross-mode-key",
    );

    hoisted.findIdempotentRefId.mockReset();
    hoisted.findIdempotentRefId.mockResolvedValueOnce(888);
    await expect(
      collectFulfillmentCharges(
        {
          branchId: 12,
          clientRequestId: "collect-cross-mode-split",
          allocations: [{ chargeId: 1, expectedVersion: 1, amount: "200.00" }],
          amount: "200.00",
          tender: { method: "CASH", cashBucket: "DRAWER", shiftId: 1 },
          tenders: [
            {
              amount: "100.00",
              tender: { method: "CASH", cashBucket: "DRAWER", shiftId: 1 },
            },
            {
              amount: "100.00",
              tender: { method: "CASH", cashBucket: "DRAWER", shiftId: 1 },
            },
          ],
        },
        cashier,
      ),
    ).rejects.toThrow(/فردي/);
    expect(hoisted.findIdempotentRefId).toHaveBeenCalledWith(
      hoisted.tx,
      "fulfillment.charge.collect.12",
      "collect-cross-mode-split",
    );

    // 3. Courier excess remaining subtracts subsequent UNDO entries and keeps post-undo entries intact
    expect(
      computeCourierExcessRemainingAmount({
        entryId: 10,
        consignmentId: 5,
        originalAmount: "500.00",
        refundedAmount: "0.00",
        undoEntries: [{ id: 15, consignmentId: 5, amount: "-500.00" }],
      }),
    ).toBe("0.00");
    expect(
      computeCourierExcessRemainingAmount({
        entryId: 20,
        consignmentId: 5,
        originalAmount: "300.00",
        refundedAmount: "0.00",
        undoEntries: [{ id: 15, consignmentId: 5, amount: "-500.00" }],
      }),
    ).toBe("300.00");

    const queriesSrc = readFileSync(
      path.join(REPO_ROOT, "server/services/fulfillment/chargeQueries.ts"),
      "utf8",
    );
    expect(queriesSrc).toContain("FULFILLMENT_COURIER_EXCESS_UNDO:");
  });

  it("B3: cancelFulfillmentRequest transitions PARTIALLY_RELEASED to RELEASED when 0 pending items remain, and RequestDetails accepts COMPLETED charges", async () => {
    const cashier = setCurrentUser("cashier", { id: 20, branchId: 1 });
    const partialRequest = {
      id: 88,
      branchId: 1,
      status: "PARTIALLY_RELEASED",
      version: 3,
      createdBy: 20,
    };
    const releasedRequest = {
      ...partialRequest,
      status: "RELEASED",
      version: 4,
    };

    hoisted.selectQueue.push(
      [partialRequest], // loadFulfillmentRequestTx (locked)
      [
        { status: "RELEASED", isActive: true },
        { status: "CANCELLED", isActive: false },
      ], // remaining items after WAITING/READY cancellation
      [releasedRequest], // final loadFulfillmentRequestTx
    );

    const out = await cancelFulfillmentRequest(
      {
        id: 88,
        expectedVersion: 3,
        clientRequestId: "cancel-partial-req-88",
        reason: "إلغاء البنود المتبقية بعد إرسال الدفعة الأولى",
      },
      cashier,
    );

    expect(out.status).toBe("RELEASED");
    const reqUpdate = hoisted.updates.find(
      (u) => u.table === "fulfillmentRequests",
    );
    expect(reqUpdate?.values).toMatchObject({
      status: "RELEASED",
      version: 4,
    });

    const detailsSrc = readFileSync(
      path.join(
        REPO_ROOT,
        "client/src/components/fulfillment/RequestDetails.tsx",
      ),
      "utf8",
    );
    expect(detailsSrc).toContain(
      '["APPROVED", "COMPLETED"].includes(charge.status)',
    );
  });
});
