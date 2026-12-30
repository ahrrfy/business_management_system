import { readFileSync } from "node:fs";
import path from "node:path";
import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type Table } from "drizzle-orm";
import type { Tx } from "../../db";

const hoisted = vi.hoisted(() => ({
  tx: null as Tx | null,
  selectQueue: [] as Array<unknown[]>,
  updates: [] as Array<{ table: string; values: Record<string, unknown> }>,
  inserts: [] as Array<{ table: string; values: unknown }>,
  deletes: [] as Array<{ table: string }>,
  checkIdempotency: vi.fn(async () => null as number | null),
  recordIdempotencyKey: vi.fn(async () => undefined),
  logAuditTx: vi.fn(async () => undefined),
  assertPeriodOpen: vi.fn(async () => undefined),
  loadRefundCaps: vi.fn(),
  loadShipmentMembersTx: vi.fn(),
  computeDrawerCashBalance: vi.fn(async () => new Decimal(50000)),
  computeTreasuryCashBalance: vi.fn(async () => new Decimal(50000)),
  resolveApprovalActor: vi.fn(async () => ({
    userId: 1,
    role: "admin",
    isOwner: true,
    isActive: true,
  })),
  assertApprover: vi.fn(() => undefined),
}));

vi.mock("../tx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tx")>()),
  withTx: async (fn: (tx: Tx) => Promise<unknown>) => fn(hoisted.tx!),
}));

vi.mock("../idempotency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../idempotency")>()),
  checkIdempotency: hoisted.checkIdempotency,
  recordIdempotencyKey: hoisted.recordIdempotencyKey,
}));

vi.mock("../auditService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auditService")>()),
  logAuditTx: hoisted.logAuditTx,
}));

vi.mock("../periodLockService", () => ({
  assertPeriodOpen: hoisted.assertPeriodOpen,
}));

vi.mock("../returns/refundCaps", () => ({
  loadRefundCaps: hoisted.loadRefundCaps,
}));

vi.mock("../delivery/shipments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../delivery/shipments")>()),
  loadShipmentMembersTx: hoisted.loadShipmentMembersTx,
}));

vi.mock("../cash/cashAvailability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cash/cashAvailability")>()),
  computeDrawerCashBalance: hoisted.computeDrawerCashBalance,
  computeTreasuryCashBalance: hoisted.computeTreasuryCashBalance,
  lockCashSourceForUpdate: vi.fn(async () => undefined),
  assertCashOutAvailable: vi.fn(async () => undefined),
  assertTreasuryOutException: vi.fn(() => undefined),
}));

vi.mock("../approval/ownerGate", () => ({
  resolveApprovalActor: hoisted.resolveApprovalActor,
  assertApprover: hoisted.assertApprover,
}));

import { assertParcelTransition } from "../delivery/lifecycle";
import { deriveConsignmentView } from "@shared/consignmentView";
import { consignmentReturnPreflight } from "../workOrder/refundPreflight";
import { resolveDeliveryCustodyReview } from "../delivery/custody";
import { cancelDeliveryCodWriteOffRequest } from "../delivery/writeoffRequests";
import { rejectDeliveryPaymentRefund } from "../delivery/paymentRefunds";
import { reverseDeliveryRemittance } from "../delivery/remittance";
import { idempotencyHash } from "../idempotency";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const readRepo = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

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
        return [{ insertId: hoisted.inserts.length + 100 }];
      },
    }),
    delete: (table: Table) => ({
      where: async () => {
        hoisted.deletes.push({ table: getTableName(table) });
        return [{ affectedRows: 1 }];
      },
    }),
  } as unknown as Tx;
}

beforeEach(() => {
  hoisted.selectQueue.length = 0;
  hoisted.updates.length = 0;
  hoisted.inserts.length = 0;
  hoisted.deletes.length = 0;
  hoisted.tx = makeFakeTx();
  vi.clearAllMocks();
});

describe("Wave 5B — Group 1: Return Consignment, Preflight, Ready Queue & Online Re-dispatch", () => {
  it("consignmentReturnPreflight counts cash-paid extra charges even when invoice paidAmount = 0", async () => {
    hoisted.loadShipmentMembersTx.mockResolvedValue([
      {
        id: 77,
        branchId: 1,
        invoiceId: 501,
        workOrderId: null,
        sourceType: "INVOICE",
        consignmentNumber: "CN-1-077",
        feeSettledAt: new Date(),
      },
    ]);
    hoisted.loadRefundCaps.mockImplementation(
      async (_tx: unknown, _invId: number, opts?: { includeExtraCharges?: boolean }) => ({
        netByMethod: new Map([
          ["CASH", new Decimal(opts?.includeExtraCharges ? "5000.00" : "0.00")],
        ]),
      }),
    );
    // 1) invoices paidAmount = 0, 2) eligibleDrawers shifts query, 3) treasurySnapshot
    hoisted.selectQueue.push(
      [{ paidAmount: "0.00" }],
      [{ shiftId: 12, shiftType: "RECEPTION", userId: 2, userName: "كاشير" }],
    );

    const res = await consignmentReturnPreflight(hoisted.tx!, 77, {
      exposeCash: true,
    });
    expect(res).not.toBeNull();
    expect(res!.needsCashDrawer).toBe(true);
    expect(res!.estimatedCashOut).toBe("5000.00");
    expect(hoisted.loadRefundCaps).toHaveBeenCalledWith(
      hoisted.tx!,
      501,
      { includeExtraCharges: true },
    );
  });

  it("returns.ts falls back to cn.returnDeclaredReason and ReturnConsignmentDialog exposes returnReason + courierReturnTripFee", () => {
    const returnsSrc = readRepo("server/services/delivery/returns.ts");
    expect(returnsSrc).toContain("(actor.returnReason ?? cn.returnDeclaredReason ?? \"\").trim()");
    const dialogSrc = readRepo("client/src/components/delivery/ReturnConsignmentDialog.tsx");
    expect(dialogSrc).toContain("returnDeclaredReason");
    expect(dialogSrc).toContain("courierReturnTripFee");
    for (const caller of [
      "client/src/pages/DeliveryHub.tsx",
      "client/src/components/delivery/CompanyConsignments.tsx",
      "client/src/components/delivery/DeliverySettleTab.tsx",
    ]) {
      const src = readRepo(caller);
      expect(src).toContain("returnReason");
      expect(src).toContain("courierReturnTripFee");
    }
  });

  it("dispatchOnlineOrder includes RETURNED in cancellationVersion and queries exclude dead WO invoices", () => {
    const dispatchOnline = readRepo("server/services/storeAdmin/dispatchOnlineOrder.ts");
    expect(dispatchOnline).toContain("de.eventType IN ('ASSIGNMENT_CANCELLED', 'RETURNED')");

    const queries = readRepo("server/services/delivery/queries.ts");
    const countSlice = queries.slice(
      queries.indexOf("export async function countReadyForDispatch"),
      queries.indexOf("export async function listReadyForDispatch"),
    );
    const listSlice = queries.slice(
      queries.indexOf("export async function listReadyForDispatch"),
      queries.indexOf("export async function listOpenConsignments"),
    );
    expect(countSlice).toContain("isNull(workOrders.invoiceId)");
    expect(countSlice).toContain("DEAD_INVOICE_STATUSES");
    expect(listSlice).toContain("isNull(workOrders.invoiceId)");
    expect(listSlice).toContain("DEAD_INVOICE_STATUSES");
  });
});

describe("Wave 5B — Group 2: Undo Delivery Confirmation & Custody Sync", () => {
  it("undoDeliveryConfirmation restores COD_ASSIGNED, blocks active returnDeclaredAt, and allows 0-cash SETTLED undo", () => {
    const undoSrc = readRepo("server/services/delivery/undoDeliveryConfirmation.ts");
    expect(undoSrc).toContain("COD_ASSIGNED:UNDO_RESTORE:U${undoCycle}");
    expect(undoSrc).toContain("if (cn.returnDeclaredAt != null)");
    expect(undoSrc).toContain("cn.remittanceId != null");
    expect(undoSrc).not.toContain('cn.moneyStatus === "SETTLED"');

    const custodySrc = readRepo("server/services/delivery/custody.ts");
    expect(custodySrc).toContain('eventType === "DELIVERY_CONFIRMATION_UNDONE"');
    expect(custodySrc).toContain('"DELIVERY_CONFIRMATION_UNDONE"');
    expect(custodySrc).toContain('input.payload?.onlineOrderDisposition === "RETURN_TO_PROCESSING"');

    const drawerSrc = readRepo("client/src/components/delivery/ConsignmentTimelineDrawer.tsx");
    expect(drawerSrc).toContain("trpc.delivery.undoDeliveryConfirmation.useMutation");
  });
});

describe("Wave 5B — Group 3: State Machine, Direct Return View, Declared Return & Workflow Escape Hatches", () => {
  it("allows ASSIGNED -> PICKED_UP and FAILED -> OUT_FOR_DELIVERY parcel transitions", () => {
    expect(() => assertParcelTransition("ASSIGNED", "PICKED_UP")).not.toThrow();
    expect(() => assertParcelTransition("FAILED", "OUT_FOR_DELIVERY")).not.toThrow();
    expect(() => assertParcelTransition("DELIVERED", "OUT_FOR_DELIVERY")).toThrow();
  });

  it("deriveConsignmentView does not hide live DISPATCHED + parcelStatus=RETURNED rows as CLOSED", () => {
    expect(
      deriveConsignmentView({
        status: "DISPATCHED",
        parcelStatus: "RETURNED",
        moneyStatus: "UNSETTLED",
        returnDeclaredAt: null,
        partyHasPortal: true,
      }),
    ).toBe("RETURN_DECLARED");
  });

  it("blocks declareReturn on DELIVERED parcels and wires grouped retract + ManualProof shortfallReason + workflow escape hatches", () => {
    const declaredSrc = readRepo("server/services/delivery/declaredReturn.ts");
    expect(declaredSrc).toContain('cn.parcelStatus === "DELIVERED"');

    const shipmentOps = readRepo("server/services/delivery/shipmentOperations.ts");
    expect(shipmentOps).toContain("export async function retractShipmentDeclaredReturn");
    const shipmentUi = readRepo("client/src/components/delivery/ShipmentDetailsPanel.tsx");
    expect(shipmentUi).toContain("trpc.delivery.retractDeclaredReturn.useMutation");

    const transitDialogs = readRepo("client/src/components/delivery/TransitActionDialogs.tsx");
    expect(transitDialogs).toContain("SHORTFALL_REASONS.map");
    const workflowRouter = readRepo("server/routers/deliveryWorkflowRouter.ts");
    expect(workflowRouter).toContain("heldFeeDisposition");
    expect(workflowRouter).toContain("switchToWalkIn");
    expect(workflowRouter).toContain("paymentMethod: z.enum([\"CASH\", \"CARD\"])");
    expect(workflowRouter).toContain("resolveCustodyReview");
  });
});

describe("Wave 5B — Group 4: Custody Review, Write-Off Cancel, Payment Refund Reject, Remittance Reverse & Guards", () => {
  it("resolveDeliveryCustodyReview transitions REVIEW_REQUIRED -> VERIFIED with updated unit cost and custody event", async () => {
    hoisted.selectQueue.push(
      [], // existingEvent
      [
        {
          id: 44,
          consignmentId: 88,
          branchId: 1,
          sourceLineKey: "II:10",
          baseQuantity: 3,
          originalIssueUnitCost: null,
          originalIssueValue: null,
          preparedHeldBaseQuantity: 3,
          carrierCustodyBaseQuantity: 0,
          customerDeliveredBaseQuantity: 0,
          returnedPendingInspectionBaseQuantity: 0,
          customerOwnedHeldBaseQuantity: 0,
          reworkWipBaseQuantity: 0,
          restockedClosedBaseQuantity: 0,
          damagedClosedBaseQuantity: 0,
          reviewStatus: "REVIEW_REQUIRED",
          reviewReason: "لقطة تكلفة مفقودة",
          version: 2,
        },
      ],
    );

    const res = await resolveDeliveryCustodyReview(
      {
        custodyItemId: 44,
        expectedVersion: 2,
        reviewNote: "تم التحقق من تكلفة الشراء الأصلية",
        verifiedUnitCost: "1250.00",
        clientRequestId: "cust-rev-44-v2",
      },
      { userId: 5, branchId: 1, role: "manager" },
    );

    expect(res).toEqual({
      custodyItemId: 44,
      consignmentId: 88,
      reviewStatus: "VERIFIED",
      version: 3,
      idempotentReplay: false,
    });
    expect(hoisted.updates).toHaveLength(1);
    expect(hoisted.updates[0]!.values).toMatchObject({
      reviewStatus: "VERIFIED",
      reviewReason: null,
      originalIssueUnitCost: "1250.00",
      originalIssueValue: "3750.00",
      version: 3,
    });
    expect(hoisted.inserts).toHaveLength(1);
    expect(hoisted.inserts[0]!.table).toBe("deliveryCustodyEvents");
  });

  it("cancelDeliveryCodWriteOffRequest lets requester or Owner cancel PENDING request and blocks unrelated manager", async () => {
    const reqPayload = { partyId: 7, amount: "5000.00" };
    const reqRow = {
      id: 91,
      branchId: 1,
      partyId: 7,
      status: "PENDING",
      requestedBy: 10,
      basePartyVersion: 3,
      payload: reqPayload,
      payloadHash: idempotencyHash(reqPayload),
      pendingGuard: "PARTY:7:LOOSE",
    };

    // Unrelated non-owner manager -> FORBIDDEN
    hoisted.selectQueue.push([reqRow]);
    await expect(
      cancelDeliveryCodWriteOffRequest(
        {
          id: 91,
          expectedVersion: 3,
          decisionKey: "cancel-wo-91-other",
          reason: "طلب سحب غير مخول",
        },
        { userId: 22, branchId: 1, role: "manager", isOwner: false },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Original requester -> succeeds, clears pendingGuard
    hoisted.selectQueue.push([reqRow]);
    const res = await cancelDeliveryCodWriteOffRequest(
      {
        id: 91,
        expectedVersion: 3,
        decisionKey: "cancel-wo-91-maker",
        reason: "سحب الطلب لتصحيح المبلغ",
      },
      { userId: 10, branchId: 1, role: "manager", isOwner: false },
    );
    expect(res.replayed).toBe(false);
    expect(res.request.status).toBe("REJECTED");
    expect(hoisted.updates[0]!.values).toMatchObject({
      status: "REJECTED",
      pendingGuard: null,
      reviewedBy: 10,
    });
  });

  it("rejectDeliveryPaymentRefund marks PENDING deliveryRefund receipt FAILED/REJECTED to unblock dispatch", async () => {
    hoisted.selectQueue.push([
      {
        id: 301,
        branchId: 1,
        invoiceId: 800,
        direction: "OUT",
        amount: "15000.00",
        paymentMethod: "CARD",
        status: "PENDING",
        approvalStatus: "PENDING_APPROVAL",
        description: "طلب رد غير نقدي",
        internalNote: JSON.stringify({
          deliveryRefund: {
            kind: "FEE",
            consignmentId: 55,
            invoiceId: 800,
            sourceReceiptIds: [200],
          },
        }),
      },
    ]);

    const res = await rejectDeliveryPaymentRefund(
      {
        branchId: 1,
        receiptId: 301,
        reason: "رفض الاسترداد لتكرار الطلب",
        clientRequestId: "reject-rfd-301",
      },
      { userId: 1, branchId: 1, role: "admin", isOwner: true },
    );
    expect(res).toEqual({
      receiptId: 301,
      status: "FAILED",
      approvalStatus: "REJECTED",
      replayed: false,
    });
    expect(hoisted.updates[0]!.values).toMatchObject({
      status: "FAILED",
      approvalStatus: "REJECTED",
    });
  });

  it("reverseDeliveryRemittance rejects closed shifts and already-reversed remittances", async () => {
    const ownerAuthRow = {
      id: 1,
      role: "admin",
      branchId: 1,
      isActive: true,
      isOwner: true,
      customRoleId: null,
      permissionsOverride: null,
      operationPolicy: null,
    };
    // 1) Closed shift -> PRECONDITION_FAILED
    hoisted.selectQueue.push(
      [ownerAuthRow],
      [ownerAuthRow],
      [
        {
          id: 50,
          remittanceNumber: "DR-1-20261228-0001",
          partyId: 3,
          branchId: 1,
          shiftId: 9,
          receivedAt: new Date("2026-12-28T08:00:00Z"),
          notes: null,
        },
      ],
      [], // topupEntryReceipts
      [{ id: 9, status: "CLOSED", branchId: 1 }],
    );
    await expect(
      reverseDeliveryRemittance(
        {
          remittanceId: 50,
          reason: "خطأ في التوريد",
          clientRequestId: "rev-remit-50-closed",
        },
        { userId: 1, branchId: 1, role: "admin", isOwner: true },
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 2) Already reversed -> CONFLICT
    hoisted.selectQueue.push(
      [ownerAuthRow],
      [ownerAuthRow],
      [
        {
          id: 51,
          remittanceNumber: "DR-1-20261228-0002",
          partyId: 3,
          branchId: 1,
          shiftId: null,
          receiptInId: null,
          receiptOutId: null,
          receivedAt: new Date("2026-12-28T08:00:00Z"),
          notes: "[REVERSED:51] سابق",
        },
      ],
      [], // topupEntryReceipts
      [{ id: 3 }], // party lock
      [
        {
          id: 51,
          remittanceNumber: "DR-1-20261228-0002",
          partyId: 3,
          branchId: 1,
          shiftId: null,
          receiptInId: null,
          receiptOutId: null,
          receivedAt: new Date("2026-12-28T08:00:00Z"),
          notes: "[REVERSED:51] سابق",
        },
      ],
    );
    await expect(
      reverseDeliveryRemittance(
        {
          remittanceId: 51,
          reason: "محاولة عكس ثانية",
          clientRequestId: "rev-remit-51-dup",
        },
        { userId: 1, branchId: 1, role: "admin", isOwner: true },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("verifies guards.ts, excessFeeRefund.ts, dailySettlement.ts, remittance.ts, reconcileDeliveryAr.ts, and router cross-branch/owner fixes", () => {
    const guardsSrc = readRepo("server/services/delivery/guards.ts");
    expect(guardsSrc).toContain("effectiveDeliveryLedgerEntrySql");
    expect(guardsSrc).toContain("dle_chk.entryType = 'COD_COLLECTED'");

    const excessSrc = readRepo("server/services/delivery/excessFeeRefund.ts");
    expect(excessSrc).toContain('c.feeCollection !== "SHOP"');

    const dailySrc = readRepo("server/services/delivery/dailySettlement.ts");
    expect(dailySrc).toContain("cashInCustody.lt(remaining)");

    const remitSrc = readRepo("server/services/delivery/remittance.ts");
    expect(remitSrc).toContain("uncoveredSimpleFeeShortfall");
    expect(remitSrc).toContain("export async function reverseDeliveryRemittance");

    const reconcileSrc = readRepo("server/services/delivery/reconcileDeliveryAr.ts");
    expect(reconcileSrc).toContain("effectiveDeliveryLedgerEntrySql()");
    expect(reconcileSrc).toContain("SHORTFALL_SETTLED");
    expect(reconcileSrc).toContain("PAYMENT_IN:DELIVERY_RECONCILE:${cn.id}:R");

    const routerSrc = readRepo("server/routers/deliveryRouter.ts");
    expect(routerSrc).toContain("isOwner: ctx.user.isOwner === true");
    expect(routerSrc).toContain("writeOff: deliveryAdminProcedure");
    expect(routerSrc).toContain("cancelWriteOffRequest: deliveryManagerProcedure");
    expect(routerSrc).toContain("reverseRemittance: deliveryManagerProcedure");
  });
});
