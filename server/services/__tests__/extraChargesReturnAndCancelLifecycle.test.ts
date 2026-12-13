import { and, eq } from "drizzle-orm";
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
import { createDeliveryParty } from "../deliveryService";
import { money } from "../money";
import {
  createConfirmedPosSale,
  type ConfirmedPosSaleInput,
} from "../posExternalPayment";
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
    shadowCycleId: "extra-charges-return-cancel-lifecycle",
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

    // 5A: Manager cancels WITHOUT specifying refundShiftId/refundCashBucket while Treasury is 0.00
    // Smart resolution picks Cashier's open source shift #1 instead of crashing on 0.00 Treasury!
    const smartCancel = await managerCaller.sales.cancel({
      invoiceId: sale1.invoiceId,
      refundPaymentMethod: "CASH",
      reason: "إلغاء فاتورة نقدية باختيار ذكي لمصدر الصرف",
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
});
