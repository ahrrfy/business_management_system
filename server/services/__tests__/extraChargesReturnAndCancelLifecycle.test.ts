import { and, eq, inArray, or } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import {
  fulfillmentChargePayments,
  fulfillmentCharges,
} from "../../../drizzle/fulfillmentSchema";
import type { TrpcContext } from "../../context";
import { getDb } from "../../db";
import { appRouter } from "../../routers";
import { computeTreasuryCashBalance } from "../cash/cashAvailability";
import {
  confirmConsignmentDelivery,
  transitionConsignmentParcel,
} from "../delivery/courier";
import { approveDeliveryPaymentRefund } from "../delivery/paymentRefunds";
import { returnConsignment } from "../delivery/returns";
import { createDeliveryParty } from "../deliveryService";
import {
  approveFulfillmentCharge,
  createFulfillmentCharge,
  settleFulfillmentChargePayee,
} from "../fulfillment/charges";
import { money } from "../money";
import {
  confirmExternalPaymentAttempt,
  createConfirmedPosSale,
  initiateExternalPaymentAttempt,
  type ConfirmedPosSaleInput,
} from "../posExternalPayment";
import {
  loadRefundCaps,
  loadRefundCapsByInvoiceIds,
} from "../returns/refundCaps";
import { returnSale } from "../returnService";
import { computeExpectedCash } from "../shiftService";
import { truncateTables } from "./__testUtils__";

const CASHIER = { userId: 1, branchId: 1, role: "cashier" } as const;
const MANAGER = { userId: 2, branchId: 1, role: "manager" } as const;
const ADMIN_OWNER = {
  userId: 4,
  branchId: 1,
  role: "admin",
  isOwner: true,
} as const;
const COURIER = { userId: 3 } as const;
const DEVICE = "EXTRA-RET-CANCEL-DEV";

let seq = 0;
const key = (prefix = "EX-RC") =>
  `${prefix.slice(0, 18)}-${Date.now().toString(36)}-${++seq}`;

function db() {
  const value = getDb();
  if (!value) throw new Error("isolated test DB required");
  return value;
}

function makeCaller(user: {
  id: number;
  role: "cashier" | "manager" | "admin";
  branchId: number;
  name: string;
  isOwner?: boolean;
}) {
  const ctx: TrpcContext = {
    req: { headers: {}, ip: "127.0.0.1" } as unknown as TrpcContext["req"],
    res: {} as TrpcContext["res"],
    user: {
      id: user.id,
      role: user.role,
      branchId: user.branchId,
      name: user.name,
      isActive: true,
      isOwner: Boolean(user.isOwner),
    } as TrpcContext["user"],
    sessionId: null,
    nativeClientId: null,
  };
  return appRouter.createCaller(ctx);
}

async function shiftExpectedCash(shiftId: number): Promise<string> {
  return (await computeExpectedCash(db() as never, shiftId, "0")).toFixed(2);
}

async function treasuryCash(branchId = 1): Promise<string> {
  return (await computeTreasuryCashBalance(db() as never, branchId)).toFixed(2);
}

async function assertAllJournalsBalanced() {
  const entries = await db().select().from(s.journalEntries);
  const lines = await db().select().from(s.journalLines);
  for (const entry of entries) {
    const entryLines = lines.filter(
      (l) => Number(l.journalId) === Number(entry.id),
    );
    if (entry.status === "MEMO") {
      expect(entryLines).toHaveLength(0);
      continue;
    }
    if (entry.status !== "POSTED") continue;
    expect(entryLines.length).toBeGreaterThan(0);
    const totalDr = entryLines.reduce(
      (sum, l) => sum.plus(money(l.debit)),
      money(0),
    );
    const totalCr = entryLines.reduce(
      (sum, l) => sum.plus(money(l.credit)),
      money(0),
    );
    expect(totalDr.toFixed(2)).toBe(totalCr.toFixed(2));
  }
}

async function confirmAndDeliverByCourier(
  consignmentId: number,
  collectedAmount?: string,
) {
  for (const toStatus of [
    "ACCEPTED",
    "PICKED_UP",
    "OUT_FOR_DELIVERY",
  ] as const) {
    await transitionConsignmentParcel(
      { consignmentId, toStatus, clientRequestId: key(`tr-${toStatus}`) },
      COURIER,
    );
  }
  return confirmConsignmentDelivery(
    {
      consignmentId,
      clientRequestId: key("deliver"),
      ...(collectedAmount !== undefined ? { collectedAmount } : {}),
    },
    COURIER,
  );
}

let partyId: number;

beforeEach(async () => {
  await truncateTables([
    "journalLines",
    "journalEntries",
    "doubleEntrySettings",
    "documentEffects",
    "deliveryDocumentPrints",
    "deliveryDocumentSnapshots",
    "salesControlRequests",
    "returnRequestLines",
    "returnRequests",
    "workOrderControlRequests",
    "fulfillmentChargePayments",
    "fulfillmentCharges",
    "fulfillmentRequestItems",
    "fulfillmentRequests",
    "externalPaymentAttempts",
    "idempotencyKeys",
    "accountingEntries",
    "auditLogs",
    "receipts",
    "deliveryShipmentMembers",
    "deliveryOutbox",
    "deliveryEvents",
    "deliveryLedgerEntries",
    "deliveryRemittanceLines",
    "deliveryConsignments",
    "deliveryRemittances",
    "deliveryPartyMembers",
    "deliveryParties",
    "receptionDraftLines",
    "receptionDrafts",
    "workOrderEvents",
    "workOrderMaterials",
    "workOrders",
    "invoiceItems",
    "invoices",
    "inventoryMovements",
    "branchStock",
    "productPrices",
    "productUnits",
    "productVariants",
    "products",
    "shifts",
    "creditApprovals",
    "customers",
    "suppliers",
    "branches",
    "users",
  ]);

  await db()
    .insert(s.branches)
    .values({ id: 1, name: "MAIN", code: "MAIN", type: "MAIN" });
  await db()
    .insert(s.users)
    .values([
      {
        id: 1,
        openId: "ex-rc-cashier",
        name: "هبه الكاشير",
        role: "cashier",
        branchId: 1,
        operationalCaps: {
          maxServiceChargeAmountIqd: "100000",
          maxDirectRefundIqd: "100000",
        },
      },
      {
        id: 2,
        openId: "ex-rc-manager",
        name: "مدير الفرع",
        role: "manager",
        branchId: 1,
      },
      {
        id: 3,
        openId: "ex-rc-courier",
        name: "ابراهيم المندوب",
        role: "courier",
        branchId: 1,
      },
      {
        id: 4,
        openId: "ex-rc-owner",
        name: "المالك العام",
        role: "admin",
        isOwner: true,
        branchId: 1,
      },
    ]);
  await db()
    .insert(s.customers)
    .values([
      {
        id: 1,
        name: "كباب الفلوجة",
        phone: "07834444519",
        creditLimit: "250000",
        currentBalance: "0.00",
      },
    ]);
  await db()
    .insert(s.products)
    .values([{ id: 1, name: "كبس حراري A4 عظم عاج" }]);
  await db()
    .insert(s.productVariants)
    .values([{ id: 1, productId: 1, sku: "LAM-A4", costPrice: "15000" }]);
  await db()
    .insert(s.productUnits)
    .values([
      {
        id: 1,
        variantId: 1,
        unitName: "حزمة",
        conversionFactor: "1",
        isBaseUnit: true,
      },
    ]);
  await db()
    .insert(s.productPrices)
    .values([{ productUnitId: 1, priceTier: "RETAIL", price: "45000" }]);
  await db()
    .insert(s.branchStock)
    .values({ variantId: 1, branchId: 1, quantity: 50 });
  await db()
    .insert(s.shifts)
    .values([
      {
        id: 1,
        branchId: 1,
        userId: 1,
        shiftType: "RETAIL",
        openingBalance: "0",
        status: "OPEN",
        openGuard: "1:1:RETAIL",
      },
    ]);
  await db().insert(s.doubleEntrySettings).values({
    id: 1,
    mode: "SHADOW",
    shadowCycleId: "extra-chg-lifecycle",
  });
  partyId = (
    await createDeliveryParty(
      {
        partyType: "INDIVIDUAL",
        name: "ابراهيم احمد",
        defaultFee: "2000",
        userId: 3,
        branchId: 1,
      },
      ADMIN_OWNER,
    )
  ).id;
});

describe("Invoice Extra Charges Atomic Return, Post-RETURNED Recovery & Cash-Source Cancellation Lifecycle", () => {
  it("① atomically returns full 90,000 invoice (45,000 COD goods + 45,000 upfront CASH extra charge) refunding 45,000 from source drawer and cancelling extra charge", async () => {
    // Create exact production scenario: 45,000 goods on COD + 45,000 extra charge paid upfront in CASH on shift #1
    const saleInput: ConfirmedPosSaleInput = {
      branchId: 1,
      shiftId: 1,
      deviceId: DEVICE,
      sourceType: "POS",
      clientRequestId: key("pos-cod-with-paid-extra"),
      customerId: 1,
      paymentMode: "COD",
      payment: { method: "CASH", amount: "0.00" },
      lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
      serviceCharges: [{ description: "سحب ورق صور عدد 30", amount: "45000.00" }],
      chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
    };
    const sale = await createConfirmedPosSale(saleInput, CASHIER);
    expect(await shiftExpectedCash(1)).toBe("45000.00");

    const ownerCaller = makeCaller({
      id: 4,
      role: "admin",
      branchId: 1,
      name: "المالك العام",
      isOwner: true,
    });

    // Verify return query surfaces combined 90,000 total + 45,000 extra charge + 45,000 refundable pool
    const detail = await ownerCaller.returns.getInvoice({
      invoiceId: sale.invoiceId,
    });
    expect(detail?.combinedTotal).toBe("90000.00");
    expect(detail?.refundablePaidAmount).toBe("45000.00");
    expect(detail?.extraCharges.hasRemaining).toBe(true);
    expect(detail?.extraCharges.lines).toHaveLength(1);
    expect(detail?.extraCharges.lines[0].remainingAmount).toBe("45000.00");
    expect(detail?.refundShifts.find((s) => s.shiftId === 1)?.isSourceShift).toBe(
      true,
    );

    const inspected = await ownerCaller.returns.inspectInvoiceForReturn({
      invoiceNumber: detail!.invoiceNumber,
    });
    expect(inspected?.total).toBe("90000.00");
    expect(inspected?.remainingInvoiceTotal).toBe("90000.00");
    expect(inspected?.maxRefundable).toBe("45000.00");
    expect(inspected?.extraCharges.hasRemaining).toBe(true);

    const itemId = detail!.items[0].invoiceItemId;
    const chargeId = detail!.extraCharges.lines[0].chargeId;

    // Execute atomic full return via returns.create (goods + extraChargeLines)
    const retRes = await ownerCaller.returns.create({
      invoiceId: sale.invoiceId,
      lines: [{ invoiceItemId: itemId, baseQuantity: 1 }],
      extraChargeLines: [{ chargeId, amount: "45000.00" }],
      refund: {
        amount: "45000.00",
        method: "CASH",
        cashBucket: "DRAWER",
        shiftId: 1,
      },
      restock: true,
      reason: "مرتجع كامل للفاتورة مع الأجور الإضافية",
      clientRequestId: key("ret-full-cod-extra"),
      directExecution: true,
    });
    expect(retRes.mode).toBe("EXECUTED");

    const [invAfter] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, sale.invoiceId));
    expect(invAfter.status).toBe("RETURNED");
    expect(invAfter.returnedTotal).toBe("45000.00");

    const [chargeAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, chargeId));
    expect(chargeAfter.refundedAmount).toBe("45000.00");
    expect(chargeAfter.status).toBe("CANCELLED");

    const [custAfter] = await db()
      .select()
      .from(s.customers)
      .where(eq(s.customers.id, 1));
    expect(custAfter.currentBalance).toBe("0.00");

    // Shift #1 cash drawer paid out the 45,000 upfront extra charge -> back to 0.00
    expect(await shiftExpectedCash(1)).toBe("0.00");

    // Verify sales.get enriches payment/return history with explicit funding source
    const fullView = await ownerCaller.sales.get({ invoiceId: sale.invoiceId });
    expect(fullView).not.toBeNull();
    const outPayments = (fullView!.payments ?? []).filter(
      (p) => p.direction === "OUT",
    );
    expect(outPayments.length).toBeGreaterThan(0);
    expect(outPayments[0].cashBucket).toBe("DRAWER");
    expect(outPayments[0].shiftId).toBe(1);
    expect(fullView!.hasRemainingExtraCharges).toBe(false);

    await assertAllJournalsBalanced();
  });

  it("② atomically returns full 90,000 upfront-paid CASH invoice via executeSalesReturnCart (SalesReturnPortal)", async () => {
    const sale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("pos-90k-cash"),
        customerId: 1,
        paymentMode: "PREPAID",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "طباعة وتغليف", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
      },
      CASHIER,
    );
    expect(await shiftExpectedCash(1)).toBe("90000.00");

    const ownerCaller = makeCaller({
      id: 4,
      role: "admin",
      branchId: 1,
      name: "المالك العام",
      isOwner: true,
    });
    const [invRow] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, sale.invoiceId));
    const inspected = await ownerCaller.returns.inspectInvoiceForReturn({
      invoiceNumber: invRow.invoiceNumber,
    });
    expect(inspected?.total).toBe("90000.00");
    expect(inspected?.maxRefundable).toBe("90000.00");

    const item = inspected!.items[0];
    const extra = inspected!.extraCharges.lines[0];

    const cartRes = await ownerCaller.returns.executeSalesReturnCart({
      invoiceNumber: invRow.invoiceNumber,
      customer: { customerId: 1, name: "كباب الفلوجة" },
      disposition: "RESTOCK",
      items: [
        {
          variantId: item.variantId,
          productUnitId: item.productUnitId,
          invoiceItemId: item.invoiceItemId,
          productName: item.productName,
          quantity: 1,
          unitPrice: item.effectiveUnitPrice || item.unitPrice,
        },
      ],
      extraChargeLines: [{ chargeId: extra.chargeId, amount: "45000.00" }],
      settlement: {
        method: "CASH",
        totalAmount: "90000.00",
        cashBucket: "DRAWER",
        shiftId: 1,
      },
      reason: "مرتجع كامل مع الأجور عبر بوابة المرتجعات",
      clientRequestId: key("cart-ret-90k"),
    });

    expect(cartRes.payoutAmount).toBe("90000.00");
    expect(await shiftExpectedCash(1)).toBe("0.00");

    const [chargeAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, extra.chargeId));
    expect(chargeAfter.refundedAmount).toBe("45000.00");
    expect(chargeAfter.status).toBe("CANCELLED");

    await assertAllJournalsBalanced();
  });

  it("③ atomically reverses delivered unremitted COD (90,000 courier custody) and unpaid credit (90,000 AR) including extra charges with zero store cash leakage", async () => {
    const ownerCaller = makeCaller({
      id: 4,
      role: "admin",
      branchId: 1,
      name: "المالك العام",
      isOwner: true,
    });

    // Part A: Delivered unremitted COD (45k goods + 45k extra = 90k in courier custody)
    const codSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("cod-unremitted-90k"),
        contactName: "زبون توصيل",
        contactPhone: "07709990000",
        paymentMode: "COD",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "تجهيز خاص", amount: "45000" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "زبون توصيل",
          recipientPhone: "07709990000",
          address: "العامرية",
        },
      },
      CASHIER,
    );
    const [cn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, codSale.invoiceId));
    expect(cn.codAmount).toBe("90000.00");
    await confirmAndDeliverByCourier(cn.id);

    const codDetail = await ownerCaller.returns.getInvoice({
      invoiceId: codSale.invoiceId,
    });
    expect(codDetail?.refundablePaidAmount).toBe("0.00");
    expect(codDetail?.unremittedDeliveryCustody).toBe("90000.00");

    const codRet = await ownerCaller.returns.create({
      invoiceId: codSale.invoiceId,
      lines: [
        { invoiceItemId: codDetail!.items[0].invoiceItemId, baseQuantity: 1 },
      ],
      extraChargeLines: [
        {
          chargeId: codDetail!.extraCharges.lines[0].chargeId,
          amount: "45000.00",
        },
      ],
      resolution: {
        kind: "IMMEDIATE_REFUND",
        method: "CASH",
        amount: "0.00",
        reason: "إرجاع طرد مسلّم قبل توريد العهدة",
        disposition: "RESTOCK",
      },
      reason: "إرجاع طرد مسلّم قبل توريد العهدة",
      clientRequestId: key("ret-unremitted-cod"),
      directExecution: true,
    });
    expect(codRet.mode).toBe("EXECUTED");
    expect(await shiftExpectedCash(1)).toBe("0.00");

    const [codChargeAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(
        eq(fulfillmentCharges.id, codDetail!.extraCharges.lines[0].chargeId),
      );
    expect(codChargeAfter.status).toBe("CANCELLED");

    const [partyAfter] = await db()
      .select()
      .from(s.deliveryParties)
      .where(eq(s.deliveryParties.id, partyId));
    // Courier collected 2,000 fee directly from customer (feeCollection=COURIER) and 90,000 COD was reversed -> 0.00 net balance
    expect(partyAfter.currentBalance).toBe("0.00");

    // Part B: Unpaid credit invoice (45k goods + 45k extra = 90k customer AR)
    const creditSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("credit-90k"),
        customerId: 1,
        paymentMode: "CREDIT",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "خدمة تصميم آجل", amount: "45000.00" }],
      },
      CASHIER,
    );
    const [custBefore] = await db()
      .select()
      .from(s.customers)
      .where(eq(s.customers.id, 1));
    expect(custBefore.currentBalance).toBe("90000.00");

    const creditDetail = await ownerCaller.returns.getInvoice({
      invoiceId: creditSale.invoiceId,
    });
    await ownerCaller.returns.create({
      invoiceId: creditSale.invoiceId,
      lines: [
        {
          invoiceItemId: creditDetail!.items[0].invoiceItemId,
          baseQuantity: 1,
        },
      ],
      extraChargeLines: [
        {
          chargeId: creditDetail!.extraCharges.lines[0].chargeId,
          amount: "45000.00",
        },
      ],
      restock: true,
      reason: "إرجاع فاتورة آجلة بالكامل مع الأجور",
      clientRequestId: key("ret-credit-90k"),
      directExecution: true,
    });

    const [custAfterCredit] = await db()
      .select()
      .from(s.customers)
      .where(eq(s.customers.id, 1));
    expect(custAfterCredit.currentBalance).toBe("0.00");

    await assertAllJournalsBalanced();
  });

  it("④ recovers remaining unreturned extra charges on already-RETURNED invoices via both extra-charge-only return AND cancelSale", async () => {
    const ownerCaller = makeCaller({
      id: 4,
      role: "admin",
      branchId: 1,
      name: "المالك العام",
      isOwner: true,
    });

    // Helper to reproduce today's stuck invoice state (goods returned = RETURNED, 45k paid extra charge still active)
    async function createStuckReturnedInvoiceWithActiveExtraCharge(tag: string) {
      const sale = await createConfirmedPosSale(
        {
          branchId: 1,
          shiftId: 1,
          deviceId: DEVICE,
          sourceType: "POS",
          clientRequestId: key(`stuck-${tag}`),
          customerId: 1,
          paymentMode: "PREPAID",
          payment: { method: "CASH", amount: "45000.00" },
          lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
          serviceCharges: [{ description: "أجور إضافية عالقة", amount: "45000.00" }],
          chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
        },
        CASHIER,
      );
      const det = await ownerCaller.returns.getInvoice({
        invoiceId: sale.invoiceId,
      });
      // Return ONLY goods without extraChargeLines
      await ownerCaller.returns.create({
        invoiceId: sale.invoiceId,
        lines: [{ invoiceItemId: det!.items[0].invoiceItemId, baseQuantity: 1 }],
        refund: {
          amount: "45000.00",
          method: "CASH",
          cashBucket: "DRAWER",
          shiftId: 1,
        },
        restock: true,
        reason: "إرجاع الأصناف فقط سابقاً",
        clientRequestId: key(`goods-only-${tag}`),
        directExecution: true,
      });
      const [stuckInv] = await db()
        .select()
        .from(s.invoices)
        .where(eq(s.invoices.id, sale.invoiceId));
      expect(stuckInv.status).toBe("RETURNED");
      return {
        invoiceId: sale.invoiceId,
        invoiceNumber: stuckInv.invoiceNumber,
        chargeId: det!.extraCharges.lines[0].chargeId,
      };
    }

    // Case 4A: Recover remaining 45,000 extra charge via returns.create (lines: [], extraChargeLines)
    const stuckA = await createStuckReturnedInvoiceWithActiveExtraCharge("A");
    const stuckDetailA = await ownerCaller.returns.getInvoice({
      invoiceId: stuckA.invoiceId,
    });
    expect(stuckDetailA?.extraCharges.hasRemaining).toBe(true);
    expect(stuckDetailA?.refundablePaidAmount).toBe("45000.00");

    const listRows = await ownerCaller.sales.list({});
    const listedStuckA = listRows.find((r) => r.id === stuckA.invoiceId);
    expect(listedStuckA?.hasRemainingExtraCharges).toBe(true);

    const recRet = await ownerCaller.returns.create({
      invoiceId: stuckA.invoiceId,
      lines: [],
      extraChargeLines: [{ chargeId: stuckA.chargeId, amount: "45000.00" }],
      refund: {
        amount: "45000.00",
        method: "CASH",
        cashBucket: "DRAWER",
        shiftId: 1,
      },
      restock: true,
      reason: "استرداد الأجر الإضافي المتبقي بعد إرجاع الأصناف",
      clientRequestId: key("recover-ret-A"),
      directExecution: true,
    });
    expect(recRet.mode).toBe("EXECUTED");
    expect(await shiftExpectedCash(1)).toBe("0.00");

    const [chargeAAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, stuckA.chargeId));
    expect(chargeAAfter.refundedAmount).toBe("45000.00");
    expect(chargeAAfter.status).toBe("CANCELLED");

    // Case 4B: Recover remaining 45,000 extra charge via sales.cancel on RETURNED invoice
    const stuckB = await createStuckReturnedInvoiceWithActiveExtraCharge("B");
    const cancelRes = await ownerCaller.sales.cancel({
      invoiceId: stuckB.invoiceId,
      refundPaymentMethod: "CASH",
      refundCashBucket: "DRAWER",
      refundShiftId: 1,
      reason: "إلغاء واسترداد الأجور المتبقية على الفاتورة المرتجعة",
      clientRequestId: key("recover-cancel-B"),
    });
    expect(cancelRes.mode).toBe("EXECUTED");
    expect(cancelRes.refundAmount).toBe("45000.00");
    expect(cancelRes.refundCashBucket).toBe("DRAWER");
    expect(cancelRes.refundShiftId).toBe(1);
    expect(await shiftExpectedCash(1)).toBe("0.00");

    const [invBAfter] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, stuckB.invoiceId));
    expect(invBAfter.status).toBe("CANCELLED");

    await assertAllJournalsBalanced();
  });

  it("⑤ unblocks manager invoice cancellation with smart cash-source resolution when Treasury=0.00 and supports explicit DRAWER vs TREASURY selection", async () => {
    // Manager (userId=2) has NO open shift; Cashier (userId=1) has open shift #1; Treasury has 0.00
    expect(await treasuryCash(1)).toBe("0.00");

    const sale1 = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("mgr-smart-cancel-sale"),
        customerId: 1,
        paymentMode: "PREPAID",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجور خدمة نقدية", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
      },
      CASHIER,
    );
    expect(await shiftExpectedCash(1)).toBe("90000.00");
    expect(await treasuryCash(1)).toBe("0.00");

    const managerCaller = makeCaller({
      id: 2,
      role: "manager",
      branchId: 1,
      name: "مدير الفرع",
    });

    // Verify SALE_CANCEL preflight exposes both DRAWER (with isSourceShift=true) and TREASURY rails
    const cancelPreflight = await managerCaller.refundRails.preflight({
      sourceDocType: "SALE_CANCEL",
      sourceDocId: sale1.invoiceId,
    });
    expect(cancelPreflight.needsCashDrawer).toBe(true);
    expect(cancelPreflight.estimatedCashOut).toBe("90000.00");
    expect(cancelPreflight.rails.DRAWER.available).toBe(true);
    expect(cancelPreflight.rails.TREASURY.available).toBe(true);
    expect(cancelPreflight.drawers[0]?.shiftId).toBe(1);
    expect(cancelPreflight.drawers[0]?.isSourceShift).toBe(true);

    // 5A: Manager cancels using the preflight-recommended funded source shift #1 while Treasury is 0.00
    const smartCancel = await managerCaller.sales.cancel({
      invoiceId: sale1.invoiceId,
      refundPaymentMethod: "CASH",
      refundCashBucket: "DRAWER",
      refundShiftId: cancelPreflight.drawers[0]!.shiftId,
      reason: "إلغاء فاتورة نقدية بتحديد درج الوردية الممولة صراحة",
      clientRequestId: key("mgr-smart-cancel"),
    });
    expect(smartCancel.mode).toBe("EXECUTED");
    expect(smartCancel.refundAmount).toBe("90000.00");
    expect(smartCancel.refundCashBucket).toBe("DRAWER");
    expect(smartCancel.refundShiftId).toBe(1);
    expect(await shiftExpectedCash(1)).toBe("0.00");

    // 5B: Seed 100,000.00 into Branch Treasury, create another 90,000.00 CASH sale on shift #1,
    // and have Manager explicitly choose TREASURY even while shift #1 is open!
    await db().insert(s.receipts).values({
      branchId: 1,
      shiftId: null,
      direction: "IN",
      amount: "100000.00",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      partyType: "OTHER",
      description: "تغذية خزينة الفرع",
      createdBy: 4,
    });
    expect(await treasuryCash(1)).toBe("100000.00");

    const sale2 = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("mgr-treasury-cancel-sale"),
        customerId: 1,
        paymentMode: "PREPAID",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجور خدمة للخزينة", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
      },
      CASHIER,
    );
    expect(await shiftExpectedCash(1)).toBe("90000.00");

    const treasuryCancel = await managerCaller.sales.cancel({
      invoiceId: sale2.invoiceId,
      refundPaymentMethod: "CASH",
      refundCashBucket: "TREASURY",
      reason: "إلغاء فاتورة مع الصرف الصريح من خزينة الفرع",
      clientRequestId: key("mgr-treasury-cancel"),
    });
    expect(treasuryCancel.mode).toBe("EXECUTED");
    expect(treasuryCancel.refundAmount).toBe("90000.00");
    expect(treasuryCancel.refundCashBucket).toBe("TREASURY");
    expect(treasuryCancel.refundShiftId).toBeNull();

    // Shift #1 untouched (90,000.00), Branch Treasury paid out 90,000.00 -> 10,000.00 remaining!
    expect(await shiftExpectedCash(1)).toBe("90000.00");
    expect(await treasuryCash(1)).toBe("10000.00");

    const outReceipts = await db()
      .select()
      .from(s.receipts)
      .where(
        and(
          eq(s.receipts.invoiceId, sale2.invoiceId),
          eq(s.receipts.direction, "OUT"),
        ),
      );
    expect(outReceipts.length).toBeGreaterThan(0);
    for (const r of outReceipts) {
      expect(r.cashBucket).toBe("TREASURY");
      expect(r.shiftId).toBeNull();
    }

    await assertAllJournalsBalanced();
  });

  it("⑥ retires paid extra charges on STORE_CREDIT cart returns, handles partial unpaid/courier returns, walk-in extra-only COD returns, and legacy returnRequests approval", async () => {
    const ownerCaller = makeCaller({
      id: 4,
      role: "admin",
      branchId: 1,
      name: "المالك العام",
      isOwner: true,
    });
    const managerCaller = makeCaller({
      id: 2,
      role: "manager",
      branchId: 1,
      name: "مدير الفرع",
    });

    // 6A: STORE_CREDIT return of paid goods + paid extra charge retires the extra charge (cannot be returned twice)
    const scSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("sc-90k-sale"),
        customerId: 1,
        paymentMode: "PREPAID",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر تصميم لرصيد المتجر", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
      },
      CASHIER,
    );
    const [scInv] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, scSale.invoiceId));
    const scInspected = await ownerCaller.returns.inspectInvoiceForReturn({
      invoiceNumber: scInv.invoiceNumber,
    });
    const scItem = scInspected!.items[0]!;
    const scExtra = scInspected!.extraCharges.lines[0]!;

    await ownerCaller.returns.executeSalesReturnCart({
      invoiceNumber: scInv.invoiceNumber,
      customer: { customerId: 1, name: "كباب الفلوجة" },
      disposition: "RESTOCK",
      items: [
        {
          variantId: scItem.variantId,
          productUnitId: scItem.productUnitId,
          invoiceItemId: scItem.invoiceItemId,
          productName: scItem.productName,
          quantity: 1,
          unitPrice: scItem.effectiveUnitPrice || scItem.unitPrice,
        },
      ],
      extraChargeLines: [{ chargeId: scExtra.chargeId, amount: "45000.00" }],
      settlement: {
        method: "STORE_CREDIT",
        totalAmount: "90000.00",
      },
      reason: "مرتجع كامل إلى رصيد المتجر مع الأجور",
      clientRequestId: key("sc-90k-ret"),
    });

    const [scChargeAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, scExtra.chargeId));
    expect(scChargeAfter.refundedAmount).toBe("45000.00");
    expect(scChargeAfter.status).toBe("CANCELLED");

    const [custAfterSc] = await db()
      .select()
      .from(s.customers)
      .where(eq(s.customers.id, 1));
    expect(custAfterSc.currentBalance).toBe("-90000.00");
    const scAfterView = await ownerCaller.sales.get({ invoiceId: scSale.invoiceId });
    expect(scAfterView?.hasRemainingExtraCharges).toBe(false);
    expect(scAfterView?.extraChargesRemaining).toBe("0.00");
    expect(scAfterView?.refundablePaidAmount).toBe("45000.00");

    // Attempting a second return of the retired extra charge must fail
    await expect(
      ownerCaller.returns.create({
        invoiceId: scSale.invoiceId,
        lines: [],
        extraChargeLines: [{ chargeId: scExtra.chargeId, amount: "45000.00" }],
        reason: "محاولة إرجاع مزدوج للأجر",
        clientRequestId: key("sc-double-ret"),
        directExecution: true,
      }),
    ).rejects.toThrow();

    // Reset customer balance back to 0.00 for clean checks below
    await db()
      .update(s.customers)
      .set({ currentBalance: "0.00" })
      .where(eq(s.customers.id, 1));

    // 6B: Walk-in COD goods (45,000 unpaid) + store-prepaid extra charge (45,000 CASH):
    // Returning ONLY the 45,000 paid extra charge refunds 45,000 CASH and does NOT release the 45,000 goods COD consignment!
    const walkInCodExtra = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("walkin-cod-prepaid-extra"),
        contactName: "زبون عابر توصيل",
        contactPhone: "07708881111",
        paymentMode: "COD",
        payment: { method: "CASH", amount: "0.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر مدفوع مقدماً", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "زبون عابر توصيل",
          recipientPhone: "07708881111",
          address: "حي الجامعة",
        },
      },
      CASHIER,
    );
    const [cnBeforeExtraRet] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, walkInCodExtra.invoiceId));
    expect(cnBeforeExtraRet.codAmount).toBe("45000.00");
    expect(cnBeforeExtraRet.counterSettledAmount).toBe("0.00");

    const walkInDetail = await ownerCaller.returns.getInvoice({
      invoiceId: walkInCodExtra.invoiceId,
    });
    const walkInExtraId = walkInDetail!.extraCharges.lines[0]!.chargeId;

    await ownerCaller.returns.create({
      invoiceId: walkInCodExtra.invoiceId,
      lines: [],
      extraChargeLines: [{ chargeId: walkInExtraId, amount: "45000.00" }],
      resolution: {
        kind: "IMMEDIATE_REFUND",
        method: "CASH",
        amount: "45000.00",
        shiftId: 1,
        reason: "إرجاع الأجر المدفوع مقدماً فقط مع بقاء البضاعة قيد التوصيل",
        disposition: "RESTOCK",
      },
      reason: "إرجاع الأجر المدفوع مقدماً فقط مع بقاء البضاعة قيد التوصيل",
      clientRequestId: key("walkin-extra-only-ret"),
      directExecution: true,
    });

    const [cnAfterExtraRet] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, walkInCodExtra.invoiceId));
    expect(cnAfterExtraRet.counterSettledAmount).toBe("0.00");

    // 6C: Two-step partial return of unremitted courier-collected extra charge (20,000 then 25,000) succeeds without dedupeKey collision
    const partialCourierSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("partial-courier-extra-sale"),
        contactName: "زبون تجزئة عهدة",
        contactPhone: "07707772222",
        paymentMode: "COD",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر محصل بيد المندوب", amount: "45000.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "زبون تجزئة عهدة",
          recipientPhone: "07707772222",
          address: "المنصور",
        },
      },
      CASHIER,
    );
    const [cnCourier] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, partialCourierSale.invoiceId));
    await confirmAndDeliverByCourier(cnCourier.id);
    const courierDet = await ownerCaller.returns.getInvoice({
      invoiceId: partialCourierSale.invoiceId,
    });
    const courierChargeId = courierDet!.extraCharges.lines[0]!.chargeId;

    await ownerCaller.returns.create({
      invoiceId: partialCourierSale.invoiceId,
      lines: [],
      extraChargeLines: [{ chargeId: courierChargeId, amount: "20000.00" }],
      resolution: {
        kind: "IMMEDIATE_REFUND",
        method: "CASH",
        amount: "0.00",
        reason: "عكس دفعة أولى من أجر المندوب",
        disposition: "RESTOCK",
      },
      reason: "عكس دفعة أولى من أجر المندوب",
      clientRequestId: key("courier-extra-step-1"),
      directExecution: true,
    });
    await ownerCaller.returns.create({
      invoiceId: partialCourierSale.invoiceId,
      lines: [],
      extraChargeLines: [{ chargeId: courierChargeId, amount: "25000.00" }],
      resolution: {
        kind: "IMMEDIATE_REFUND",
        method: "CASH",
        amount: "0.00",
        reason: "عكس الدفعة المتبقية من أجر المندوب",
        disposition: "RESTOCK",
      },
      reason: "عكس الدفعة المتبقية من أجر المندوب",
      clientRequestId: key("courier-extra-step-2"),
      directExecution: true,
    });
    const [courierChargeAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, courierChargeId));
    expect(courierChargeAfter.status).toBe("CANCELLED");

    // 6D: Legacy station returns.request -> returns.getRequest -> returns.approveRequest preserves and reverses extraChargeLines
    // Created by admin (userId=4), requested by cashier (userId=1), approved by manager (userId=2) -> strict 3-way SoD
    await db().insert(s.shifts).values({
      id: 2,
      branchId: 1,
      userId: 4,
      shiftType: "RETAIL",
      openingBalance: "0",
      status: "OPEN",
      openGuard: "1:4:RETAIL",
    });
    const reqSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 2,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("legacy-req-extra-sale"),
        customerId: 1,
        paymentMode: "PREPAID",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر ضمن طلب محطة", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
      },
      ADMIN_OWNER,
    );
    const cashierCaller = makeCaller({
      id: 1,
      role: "cashier",
      branchId: 1,
      name: "هبة محمد النعيمي",
    });
    const reqInvDet = await ownerCaller.returns.getInvoice({
      invoiceId: reqSale.invoiceId,
    });
    const createdReq = await cashierCaller.returns.request({
      invoiceId: reqSale.invoiceId,
      lines: [
        { invoiceItemId: reqInvDet!.items[0]!.invoiceItemId, baseQuantity: 1 },
      ],
      extraChargeLines: [
        {
          chargeId: reqInvDet!.extraCharges.lines[0]!.chargeId,
          amount: "45000.00",
        },
      ],
      reason: "طلب مرتجع من الاستقبال شامل الأجور الإضافية",
    });
    const fetchedReq = await managerCaller.returns.getRequest({
      requestId: createdReq.requestId,
    });
    expect(fetchedReq?.hasExplicitExtraSelection).toBe(true);
    expect(fetchedReq?.extraChargeLines).toEqual([
      {
        chargeId: reqInvDet!.extraCharges.lines[0]!.chargeId,
        amount: "45000.00",
      },
    ]);

    await managerCaller.returns.approveRequest({
      requestId: createdReq.requestId,
      refund: {
        amount: "90000.00",
        method: "CASH",
        cashBucket: "DRAWER",
        shiftId: 2,
      },
      restock: true,
      clientRequestId: key("approve-legacy-req-extra"),
    });
    const [reqChargeAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, reqInvDet!.extraCharges.lines[0]!.chargeId));
    expect(reqChargeAfter.refundedAmount).toBe("45000.00");
    expect(reqChargeAfter.status).toBe("CANCELLED");
    expect(await shiftExpectedCash(2)).toBe("0.00");

    // 6E: Partially-paid extra charge (45,000 amount, 25,000 paid, 20,000 unpaid):
    // Returning ONLY the 20,000 unpaid portion reduces charge.amount to 25,000.00 and drops 20,000.00 from customer AR
    const partialPaidExtraSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("partial-paid-extra-sale"),
        customerId: 1,
        paymentMode: "CREDIT",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر مدفوع جزئياً", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "25000.00" }],
      },
      CASHIER,
    );
    const partialPaidDet = await ownerCaller.returns.getInvoice({
      invoiceId: partialPaidExtraSale.invoiceId,
    });
    const partialPaidChargeId = partialPaidDet!.extraCharges.lines[0]!.chargeId;

    await ownerCaller.returns.create({
      invoiceId: partialPaidExtraSale.invoiceId,
      lines: [],
      extraChargeLines: [{ chargeId: partialPaidChargeId, amount: "20000.00" }],
      reason: "إسقاط الجزء الآجل غير المدفوع من الأجر الإضافي",
      clientRequestId: key("partial-paid-extra-unpaid-slice"),
      directExecution: true,
    });

    const [partialPaidChargeAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, partialPaidChargeId));
    expect(partialPaidChargeAfter.amount).toBe("25000.00");
    expect(partialPaidChargeAfter.paidAmount).toBe("25000.00");
    expect(partialPaidChargeAfter.status).not.toBe("CANCELLED");

    const [custAfterPartialExtra] = await db()
      .select()
      .from(s.customers)
      .where(eq(s.customers.id, 1));
    expect(custAfterPartialExtra.currentBalance).toBe("0.00");

    // 6F: Partially-paid goods (90,000 = 2 units * 45,000, with 55,000 paid and 35,000 unpaid)
    // + fully-paid extra charge (45,000 paid): returning 1 unit of goods (45,000) + full extra charge (45,000)
    // requires 55,000 refund (10,000 excess on goods + 45,000 on extra charge) and fully retires the extra charge!
    const mixedPartialGoodsSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("partial-goods-paid-extra"),
        customerId: 1,
        paymentMode: "CREDIT",
        payment: { method: "CASH", amount: "55000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "2" }],
        serviceCharges: [{ description: "أجر مدفوع بالكامل مع بضاعة جزئية", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
      },
      CASHIER,
    );
    const mixedDet = await ownerCaller.returns.getInvoice({
      invoiceId: mixedPartialGoodsSale.invoiceId,
    });
    const mixedChargeId = mixedDet!.extraCharges.lines[0]!.chargeId;

    await ownerCaller.returns.create({
      invoiceId: mixedPartialGoodsSale.invoiceId,
      lines: [{ invoiceItemId: mixedDet!.items[0]!.invoiceItemId, baseQuantity: 1 }],
      extraChargeLines: [{ chargeId: mixedChargeId, amount: "45000.00" }],
      refund: {
        amount: "55000.00",
        method: "CASH",
        cashBucket: "DRAWER",
        shiftId: 1,
      },
      restock: true,
      reason: "إرجاع وحدة بضاعة واحدة مع كامل الأجر الإضافي",
      clientRequestId: key("ret-partial-goods-full-extra"),
      directExecution: true,
    });

    const [mixedChargeAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, mixedChargeId));
    expect(mixedChargeAfter.refundedAmount).toBe("45000.00");
    expect(mixedChargeAfter.status).toBe("CANCELLED");

    const [mixedInvAfter] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, mixedPartialGoodsSale.invoiceId));
    expect(mixedInvAfter.paidAmount).toBe("45000.00");

    const [custAfterMixed] = await db()
      .select()
      .from(s.customers)
      .where(eq(s.customers.id, 1));
    expect(custAfterMixed.currentBalance).toBe("0.00");

    // 6G: Returned parcel with CARD-paid goods (45,000) + CARD-paid extra charge (45,000):
    // approving the EXTRA_CHARGE refund first keeps the GOODS refund pool intact so GOODS approval succeeds!
    const cardAttempt = await initiateExternalPaymentAttempt(
      {
        branchId: 1,
        channel: "POS",
        method: "CARD",
        amount: "90000",
        reference: key("card-90k-ref"),
        requestId: key("card-90k-req"),
        deviceId: DEVICE,
      },
      CASHIER,
    );
    await confirmExternalPaymentAttempt(
      { attemptId: cardAttempt.attemptId, branchId: 1, channel: "POS", deviceId: DEVICE },
      CASHIER,
    );
    const cardParcelSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("card-parcel-90k"),
        customerId: 1,
        paymentMode: "PREPAID",
        payment: {
          method: "CARD",
          amount: "45000.00",
          externalPaymentAttemptId: cardAttempt.attemptId,
        },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر بطاقة مع طرد مرتجع", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "كباب الفلوجة",
          recipientPhone: "07834444519",
          address: "العامرية",
        },
      },
      CASHIER,
    );
    const [cardCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, cardParcelSale.invoiceId));
    await returnConsignment(cardCn.id, {
      ...CASHIER,
      clientRequestId: key("ret-card-parcel"),
      returnReason: "رفض الاستلام",
    });
    const pendingCardRefunds = (
      await db()
        .select()
        .from(s.receipts)
        .where(eq(s.receipts.invoiceId, cardParcelSale.invoiceId))
    ).filter((r) => r.direction === "OUT" && r.status === "PENDING");
    expect(pendingCardRefunds).toHaveLength(2);
    const pendingExtraReceipt = pendingCardRefunds.find((r) =>
      r.referenceNumber?.startsWith("DLV-EXTRA-REFUND-"),
    )!;
    const pendingGoodsReceipt = pendingCardRefunds.find((r) =>
      r.referenceNumber?.startsWith("DLV-GOODS-REFUND-"),
    )!;
    expect(pendingExtraReceipt).toBeDefined();
    expect(pendingGoodsReceipt).toBeDefined();

    // Approve EXTRA_CHARGE refund FIRST!
    await approveDeliveryPaymentRefund(
      {
        receiptId: pendingExtraReceipt.id,
        providerReference: "REF-EXTRA-CARD-1",
        clientRequestId: key("appr-extra-card"),
      },
      ADMIN_OWNER,
    );
    const goodsCapAfterExtra = await loadRefundCaps(
      db() as never,
      cardParcelSale.invoiceId,
      { includeExtraCharges: false },
    );
    expect(goodsCapAfterExtra.pool.toFixed(2)).toBe("45000.00");
    const combinedCapAfterExtra = await loadRefundCaps(
      db() as never,
      cardParcelSale.invoiceId,
      { includeExtraCharges: true },
    );
    expect(combinedCapAfterExtra.pool.toFixed(2)).toBe("45000.00");

    // Approving GOODS refund SECOND must succeed cleanly!
    await approveDeliveryPaymentRefund(
      {
        receiptId: pendingGoodsReceipt.id,
        providerReference: "REF-GOODS-CARD-1",
        clientRequestId: key("appr-goods-card"),
      },
      ADMIN_OWNER,
    );

    // 6H: PASS_THROUGH extra charge already paid to its beneficiary cannot be retired into STORE_CREDIT!
    await db()
      .insert(s.suppliers)
      .values({ id: 1, name: "مستفيد الأمانة الخارجي", currentBalance: "0.00" });
    const ptDraft = await createFulfillmentCharge(
      {
        branchId: 1,
        customerId: 1,
        category: "PASS_THROUGH",
        description: "أمانة لطرف ثالث مسددة للمستفيد",
        amount: "45000.00",
        externalCost: "45000.00",
        payeeSupplierId: 1,
        clientRequestId: key("pt-chg-create"),
      },
      MANAGER,
    );
    const ptApproved = await approveFulfillmentCharge(
      {
        id: ptDraft.id,
        expectedVersion: ptDraft.version,
        clientRequestId: key("pt-chg-approve"),
      },
      ADMIN_OWNER,
    );
    const ptSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("pt-pos-sale"),
        customerId: 1,
        paymentMode: "PREPAID",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        approvedChargeAllocations: [
          {
            chargeId: ptApproved.id,
            expectedVersion: ptApproved.version,
            amount: "45000.00",
          },
        ],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
      },
      CASHIER,
    );
    const [ptAfterSale] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, ptApproved.id));
    await settleFulfillmentChargePayee(
      {
        id: ptApproved.id,
        expectedVersion: ptAfterSale.version,
        amount: "45000.00",
        clientRequestId: key("pt-settle-payee"),
        tender: { method: "TRANSFER", reference: "PAYEE-WIRE-1" },
      },
      ADMIN_OWNER,
    );
    const [ptInv] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, ptSale.invoiceId));
    const ptInspected = await ownerCaller.returns.inspectInvoiceForReturn({
      invoiceNumber: ptInv.invoiceNumber,
    });
    const ptItem = ptInspected!.items[0]!;
    await expect(
      ownerCaller.returns.executeSalesReturnCart({
        invoiceNumber: ptInv.invoiceNumber,
        customer: { customerId: 1, name: "كباب الفلوجة" },
        disposition: "RESTOCK",
        items: [
          {
            variantId: ptItem.variantId,
            productUnitId: ptItem.productUnitId,
            invoiceItemId: ptItem.invoiceItemId,
            productName: ptItem.productName,
            quantity: 1,
            unitPrice: ptItem.effectiveUnitPrice || ptItem.unitPrice,
          },
        ],
        extraChargeLines: [{ chargeId: ptApproved.id, amount: "45000.00" }],
        settlement: {
          method: "STORE_CREDIT",
          totalAmount: "90000.00",
        },
        reason: "محاولة تحويل أمانة مسددة للمستفيد إلى رصيد متجر",
        clientRequestId: key("pt-sc-blocked"),
      }),
    ).rejects.toThrow("دُفع هذا الجزء للمستفيد");

    // 6I: Extra-charge-only returns AND combined goods+extra returns appear with full document total in returns.list
    const returnListRes = await ownerCaller.returns.list({
      q: walkInDetail!.invoiceNumber,
    });
    expect(returnListRes.total).toBeGreaterThanOrEqual(1);
    expect(
      returnListRes.rows.some(
        (r) =>
          r.invoiceId === walkInCodExtra.invoiceId &&
          r.amount === "-45000.00",
      ),
    ).toBe(true);
    const [mixedInvRow] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, mixedPartialGoodsSale.invoiceId));
    const combinedListRes = await ownerCaller.returns.list({
      q: mixedInvRow.invoiceNumber,
    });
    expect(
      combinedListRes.rows.some(
        (r) =>
          r.invoiceId === mixedPartialGoodsSale.invoiceId &&
          r.amount === "-90000.00",
      ),
    ).toBe(true);
    const performersList = await ownerCaller.returns.performers({ branchId: 1 });
    expect(performersList.some((p) => p.id === 4)).toBe(true);
    const walkInSaleDetail = await ownerCaller.sales.get({
      invoiceId: walkInCodExtra.invoiceId,
    });
    expect(
      walkInSaleDetail?.returns.some((r) => r.amount === "45000.00"),
    ).toBe(true);

    // 6J: Extra-charge-only STORE_CREDIT return on delivered unremitted COD goods does NOT discharge courier goods custody!
    const codGoodsPrepaidExtra = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("cod-goods-prepaid-extra-sc"),
        customerId: 1,
        paymentMode: "COD",
        payment: { method: "CASH", amount: "0.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر مدفوع لرصيد المتجر", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "كباب الفلوجة",
          recipientPhone: "07834444519",
          address: "العامرية",
        },
      },
      CASHIER,
    );
    const [codGoodsCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, codGoodsPrepaidExtra.invoiceId));
    await confirmAndDeliverByCourier(codGoodsCn.id);
    const [invAfterCourierDeliver] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, codGoodsPrepaidExtra.invoiceId));
    expect(invAfterCourierDeliver.paidAmount).toBe("45000.00");

    const codGoodsInspected = await ownerCaller.returns.inspectInvoiceForReturn({
      invoiceNumber: invAfterCourierDeliver.invoiceNumber,
    });
    const codExtraId = codGoodsInspected!.extraCharges.lines[0]!.chargeId;
    const custBefore6J = money(
      (
        await db()
          .select()
          .from(s.customers)
          .where(eq(s.customers.id, 1))
      )[0]!.currentBalance,
    );
    await ownerCaller.returns.executeSalesReturnCart({
      invoiceNumber: invAfterCourierDeliver.invoiceNumber,
      customer: { customerId: 1, name: "كباب الفلوجة" },
      disposition: "RESTOCK",
      items: [],
      extraChargeLines: [{ chargeId: codExtraId, amount: "45000.00" }],
      settlement: {
        method: "STORE_CREDIT",
        totalAmount: "45000.00",
      },
      reason: "إرجاع الأجر المدفوع فقط لرصيد المتجر دون مساس عهدة البضاعة",
      clientRequestId: key("extra-only-sc-keep-custody"),
    });
    const [invAfterExtraSc] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, codGoodsPrepaidExtra.invoiceId));
    expect(invAfterExtraSc.paidAmount).toBe("45000.00");
    const custAfter6J = money(
      (
        await db()
          .select()
          .from(s.customers)
          .where(eq(s.customers.id, 1))
      )[0]!.currentBalance,
    );
    expect(custAfter6J.minus(custBefore6J).toFixed(2)).toBe("-45000.00");

    // 6K: Extra-charge-only refund cannot exceed the selected extra charge's actual paid capacity
    // even when paid goods exist in the invoice's combined payment pool (pool = 70,000, return doc = 45,000, charge paid = 25,000)!
    const overPayoutSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("extra-only-over-cap-sale"),
        customerId: 1,
        paymentMode: "CREDIT",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر مدفوع جزئياً 25 ألف من 45 ألف", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "25000.00" }],
      },
      CASHIER,
    );
    const overPayoutDet = await ownerCaller.returns.getInvoice({
      invoiceId: overPayoutSale.invoiceId,
    });
    const overPayoutChargeId = overPayoutDet!.extraCharges.lines[0]!.chargeId;
    await expect(
      ownerCaller.returns.create({
        invoiceId: overPayoutSale.invoiceId,
        lines: [],
        extraChargeLines: [{ chargeId: overPayoutChargeId, amount: "45000.00" }],
        refund: {
          amount: "45000.00",
          method: "CASH",
          cashBucket: "DRAWER",
          shiftId: 1,
        },
        reason: "محاولة استرداد يتجاوز المدفوع الفعلي للأجر المختار",
        clientRequestId: key("extra-only-over-charge-paid"),
        directExecution: true,
      }),
    ).rejects.toThrow("يتجاوز السقف الفعلي");

    // 6L: Partially-allocated standalone charge (fc.invoiceId === null) retired to STORE_CREDIT
    // deducts from both loadRefundCaps and loadRefundCapsByInvoiceIds via original checkout receipt!
    const stDraft = await createFulfillmentCharge(
      {
        branchId: 1,
        customerId: 1,
        category: "SERVICE",
        description: "أجر مستقل جزئي 100 ألف",
        amount: "100000.00",
        externalCost: "0.00",
        clientRequestId: key("st-part-create"),
      },
      MANAGER,
    );
    const stApproved = await approveFulfillmentCharge(
      {
        id: stDraft.id,
        expectedVersion: stDraft.version,
        clientRequestId: key("st-part-approve"),
      },
      ADMIN_OWNER,
    );
    const stPartSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("st-part-pos"),
        customerId: 1,
        paymentMode: "PREPAID",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        approvedChargeAllocations: [
          {
            chargeId: stApproved.id,
            expectedVersion: stApproved.version,
            amount: "40000.00",
          },
        ],
        chargePayments: [{ paymentIndex: 0, amount: "40000.00" }],
      },
      CASHIER,
    );
    const [stPartInv] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, stPartSale.invoiceId));
    await ownerCaller.returns.executeSalesReturnCart({
      invoiceNumber: stPartInv.invoiceNumber,
      customer: { customerId: 1, name: "كباب الفلوجة" },
      disposition: "RESTOCK",
      items: [],
      extraChargeLines: [{ chargeId: stApproved.id, amount: "40000.00" }],
      settlement: {
        method: "STORE_CREDIT",
        totalAmount: "40000.00",
      },
      reason: "إرجاع تخصيص الأجر المستقل لرصيد المتجر",
      clientRequestId: key("st-part-sc-ret"),
    });
    const stCombinedCap = await loadRefundCaps(
      db() as never,
      stPartSale.invoiceId,
      { includeExtraCharges: true },
    );
    expect(stCombinedCap.pool.toFixed(2)).toBe("45000.00");
    const stBatchCaps = await loadRefundCapsByInvoiceIds(
      db() as never,
      [stPartSale.invoiceId],
      { includeExtraCharges: true },
    );
    expect(stBatchCaps.get(stPartSale.invoiceId)?.pool.toFixed(2)).toBe(
      "45000.00",
    );

    // 6M: Historical CHECK-paid invoice rejects CHECK refund when extra-charge payout > 0 rather than silently converting extra portion to store credit,
    // and SUPERSEDED invoices remain dead/locked even when extra charges have remaining balance.
    const histCheckSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("hist-check-extra-sale"),
        customerId: 1,
        paymentMode: "PREPAID",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر مقبوض بشيك تاريخي", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
      },
      CASHIER,
    );
    const histCheckDet = await ownerCaller.returns.getInvoice({
      invoiceId: histCheckSale.invoiceId,
    });
    const histCheckChargeId = histCheckDet!.extraCharges.lines[0]!.chargeId;
    const histFcpRows = await db()
      .select({ receiptId: fulfillmentChargePayments.receiptId })
      .from(fulfillmentChargePayments)
      .where(eq(fulfillmentChargePayments.chargeId, histCheckChargeId));
    const histFcpReceiptIds = histFcpRows
      .map((r) => r.receiptId)
      .filter((id): id is number => id != null);
    await db()
      .update(s.invoices)
      .set({ paymentMethod: "CHECK" })
      .where(eq(s.invoices.id, histCheckSale.invoiceId));
    await db()
      .update(s.receipts)
      .set({
        paymentMethod: "CHECK",
        cashBucket: null,
        shiftId: null,
      })
      .where(
        histFcpReceiptIds.length > 0
          ? or(
              eq(s.receipts.invoiceId, histCheckSale.invoiceId),
              inArray(s.receipts.id, histFcpReceiptIds),
            )
          : eq(s.receipts.invoiceId, histCheckSale.invoiceId),
      );
    const histCheckCaps = await loadRefundCaps(
      db() as never,
      histCheckSale.invoiceId,
      { includeExtraCharges: true },
    );
    expect(histCheckCaps.capByMethod.get("CHECK")?.toFixed(2)).toBe("90000.00");
    await expect(
      returnSale(
        {
          invoiceId: histCheckSale.invoiceId,
          lines: [
            {
              invoiceItemId: histCheckDet!.items[0]!.invoiceItemId,
              baseQuantity: 1,
            },
          ],
          extraChargeLines: [{ chargeId: histCheckChargeId, amount: "45000.00" }],
          refund: {
            amount: "70000.00",
            method: "CHECK",
            reference: "CHK-EXTRA-1",
          },
          restock: true,
          operatorReason: "محاولة استرداد شيك مؤجل يشمل أجراً إضافياً",
          clientRequestId: key("chk-extra-blocked"),
        },
        ADMIN_OWNER,
      ),
    ).rejects.toThrow("بشيك مؤجّل");

    await db()
      .update(s.invoices)
      .set({ status: "SUPERSEDED" })
      .where(eq(s.invoices.id, histCheckSale.invoiceId));
    await expect(
      ownerCaller.returns.getInvoice({
        invoiceId: histCheckSale.invoiceId,
      }),
    ).rejects.toThrow("الفاتورة المصححة");
    await expect(
      returnSale(
        {
          invoiceId: histCheckSale.invoiceId,
          lines: [],
          extraChargeLines: [{ chargeId: histCheckChargeId, amount: "45000.00" }],
          restock: true,
          operatorReason: "محاولة إرجاع أجر من فاتورة مستبدلة",
          clientRequestId: key("superseded-extra-blocked"),
        },
        ADMIN_OWNER,
      ),
    ).rejects.toThrow("مستبدَلة");
    await expect(
      ownerCaller.returns.inspectInvoiceForReturn({
        invoiceNumber: histCheckDet!.invoiceNumber,
      }),
    ).rejects.toThrow("الفاتورة المصححة");

    // 6N: Partial extra-charge refund (20,000 out of 45,000) followed by invoice cancellation + idempotent replay
    // reports ONLY the cancellation's refund (45,000 goods + 25,000 remaining extra = 70,000), never historical 20,000!
    const partialThenCancelSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("partial-extra-then-cancel"),
        customerId: 1,
        paymentMode: "PREPAID",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر يُردّ جزئياً ثم تُلغى الفاتورة", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
      },
      CASHIER,
    );
    const ptcDet = await ownerCaller.returns.getInvoice({
      invoiceId: partialThenCancelSale.invoiceId,
    });
    const ptcChargeId = ptcDet!.extraCharges.lines[0]!.chargeId;
    await ownerCaller.returns.create({
      invoiceId: partialThenCancelSale.invoiceId,
      lines: [],
      extraChargeLines: [{ chargeId: ptcChargeId, amount: "20000.00" }],
      refund: {
        amount: "20000.00",
        method: "CASH",
        cashBucket: "DRAWER",
        shiftId: 1,
      },
      reason: "رد جزئي للأجر قبل الإلغاء",
      clientRequestId: key("ptc-part-ret"),
      directExecution: true,
    });
    const cancelReplayKey = key("ptc-cancel-replay");
    const firstCancelRes = await ownerCaller.sales.cancel({
      invoiceId: partialThenCancelSale.invoiceId,
      reason: "إلغاء بعد رد جزئي للأجر",
      refundPaymentMethod: "CASH",
      refundCashBucket: "DRAWER",
      refundShiftId: 1,
      clientRequestId: cancelReplayKey,
    });
    if (firstCancelRes.mode !== "EXECUTED") {
      throw new Error("expected EXECUTED cancellation");
    }
    expect(firstCancelRes.refundAmount).toBe("70000.00");
    const replayedCancelRes = await ownerCaller.sales.cancel({
      invoiceId: partialThenCancelSale.invoiceId,
      reason: "إلغاء بعد رد جزئي للأجر",
      refundPaymentMethod: "CASH",
      refundCashBucket: "DRAWER",
      refundShiftId: 1,
      clientRequestId: cancelReplayKey,
    });
    if (replayedCancelRes.mode !== "EXECUTED") {
      throw new Error("expected EXECUTED replayed cancellation");
    }
    expect(replayedCancelRes.replayed).toBe(true);
    expect(replayedCancelRes.refundAmount).toBe("70000.00");

    // 6O: Multi-charge STORE_CREDIT validation enforces per-selected-charge store-paid capacity
    const multiChargeScSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("multi-charge-sc-cap-sale"),
        customerId: 1,
        paymentMode: "CREDIT",
        payment: { method: "CASH", amount: "45000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [
          { description: "أجر B مسدد نقداً للمحل", amount: "30000.00" },
          { description: "أجر A غير مسدد للمحل", amount: "30000.00" },
        ],
        chargePayments: [{ paymentIndex: 0, amount: "30000.00" }],
      },
      CASHIER,
    );
    const mcDet = await ownerCaller.returns.getInvoice({
      invoiceId: multiChargeScSale.invoiceId,
    });
    const paidExtraLine = mcDet!.extraCharges.lines.find(
      (l) => l.storePaidRemaining === "30000.00",
    )!;
    const unbackedExtraLine = mcDet!.extraCharges.lines.find(
      (l) => l.storePaidRemaining === "0.00",
    )!;
    expect(paidExtraLine).toBeDefined();
    expect(unbackedExtraLine).toBeDefined();
    await expect(
      ownerCaller.returns.executeSalesReturnCart({
        invoiceNumber: mcDet!.invoiceNumber,
        customer: { customerId: 1, name: "كباب الفلوجة" },
        disposition: "RESTOCK",
        items: [],
        extraChargeLines: [
          { chargeId: unbackedExtraLine.chargeId, amount: "30000.00" },
        ],
        settlement: {
          method: "STORE_CREDIT",
          totalAmount: "30000.00",
        },
        reason: "محاولة تحويل أجر غير مسدد للمحل إلى رصيد متجر اعتماداً على أجر آخر",
        clientRequestId: key("mc-sc-unbacked-blocked"),
      }),
    ).rejects.toThrow("مبلغ رصيد المتجر يتجاوز المدفوع الفعلي للبند المحدّد");

    await assertAllJournalsBalanced();
  });
});
