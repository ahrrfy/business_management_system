import { COD_PICKUP_PAYMENT_ERROR_AR } from "@shared/codHandoverPolicy";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import {
  deliveryDocumentSnapshots,
  fulfillmentChargePayments,
  fulfillmentCharges,
} from "../../../drizzle/fulfillmentSchema";
import { getDb } from "../../db";
import {
  createConfirmedPosSale,
  type ConfirmedPosSaleInput,
} from "../posExternalPayment";
import { createPrintSale } from "../printSaleService";
import { checkoutReception } from "../receptionCheckoutService";
import { commitDraft, promoteDraft } from "../reception";
import { cancelSale } from "../sale/cancel";
import { correctSale } from "../sale/correct";
import { processPayment } from "../sale/payment";
import { returnSale } from "../returnService";
import { loadRefundCaps } from "../returns/refundCaps";
import { cancelDeliveryAssignment } from "../delivery/cancellation";
import { dispatchToDelivery } from "../delivery/dispatch";
import { dispatchInvoiceToDelivery } from "../delivery/dispatchInvoice";
import { previewWorkflowSource } from "../delivery/workflow/preview";
import { listCheckoutChargeOptions } from "../checkoutCharges";
import {
  approveFulfillmentCharge,
  collectFulfillmentCharges,
  createFulfillmentCharge,
  refundFulfillmentChargeInTx,
} from "../fulfillment/charges";
import { withTx } from "../tx";
import {
  confirmConsignmentDelivery,
  transitionConsignmentParcel,
} from "../delivery/courier";
import { recordDeliveryRemittance } from "../delivery/remittance";
import { listOpenConsignments, listPartyObligations } from "../delivery/queries";
import {
  listLegacyCodChargeCandidates,
  reconcileLegacyCodCharges,
} from "../delivery/reconcileLegacyExtraCharges";
import {
  loadInvoiceExtraHandoverSummaries,
  resolveWorkOrderHandoverFinancials,
} from "../workOrder/kanbanQueries";
import {
  getWorkOrderReverseDeliveryPreflight,
  reverseWorkOrderDelivery,
} from "../workOrder/reverseDelivery";
import { deliverWorkOrder } from "../workOrder/deliver";
import { createDeliveryParty } from "../deliveryService";
import { closeShift, computeExpectedCash } from "../shiftService";
import { money } from "../money";
import { truncateTables } from "./__testUtils__";

const CASHIER = { userId: 1, branchId: 1, role: "cashier" } as const;
const MANAGER = { userId: 2, branchId: 1, role: "admin", isOwner: true } as const;
const COURIER = { userId: 3 } as const;
const DEVICE = "COD-LIFECYCLE-DEV";

let seq = 0;
const key = (prefix = "COD-LC") => `${prefix.slice(0, 18)}-${Date.now().toString(36)}-${++seq}`;

function db() {
  const value = getDb();
  if (!value) throw new Error("isolated test DB required");
  return value;
}

async function shiftExpectedCash(shiftId: number): Promise<string> {
  return (await computeExpectedCash(db() as never, shiftId, "0")).toFixed(2);
}

async function assertAllJournalsBalanced() {
  const entries = await db().select().from(s.journalEntries);
  const lines = await db().select().from(s.journalLines);
  for (const entry of entries) {
    const entryLines = lines.filter((l) => Number(l.journalId) === Number(entry.id));
    if (entry.status === "MEMO") {
      expect(entryLines).toHaveLength(0);
      continue;
    }
    if (entry.status !== "POSTED") continue;
    expect(entryLines.length).toBeGreaterThan(0);
    const totalDr = entryLines.reduce((sum, l) => sum.plus(money(l.debit)), money(0));
    const totalCr = entryLines.reduce((sum, l) => sum.plus(money(l.credit)), money(0));
    expect(totalDr.toFixed(2)).toBe(totalCr.toFixed(2));
  }
}

async function confirmAndDeliverByCourier(consignmentId: number, collectedAmount?: string) {
  for (const toStatus of ["ACCEPTED", "PICKED_UP", "OUT_FOR_DELIVERY"] as const) {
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

  await db().insert(s.branches).values({ id: 1, name: "MAIN", code: "MAIN", type: "MAIN" });
  await db().insert(s.users).values([
    {
      id: 1,
      openId: "lc-cashier",
      name: "كاشير",
      role: "cashier",
      branchId: 1,
      operationalCaps: { maxServiceChargeAmountIqd: "100000" },
    },
    {
      id: 2,
      openId: "lc-admin",
      name: "مدير",
      role: "admin",
      isOwner: true,
      branchId: 1,
    },
    { id: 3, openId: "lc-courier", name: "مندوب", role: "courier", branchId: 1 },
  ]);
  await db().insert(s.customers).values([
    { id: 1, name: "عميل مسجل", phone: "07701112233", creditLimit: "100000", currentBalance: "0.00" },
    { id: 2, name: "عميل بسقف 50 الف", phone: "07701112244", creditLimit: "50000", currentBalance: "0.00" },
    { id: 3, name: "عميل بديل", phone: "07701112255", creditLimit: "200000", currentBalance: "0.00" },
  ]);
  await db().insert(s.products).values([
    { id: 1, name: "ألبوم صور" },
    { id: 2, name: "طباعة قياس خاص", isService: true, productType: "PRINT_SERVICE" },
  ]);
  await db().insert(s.productVariants).values([
    { id: 1, productId: 1, sku: "LC-ALBUM", costPrice: "20000" },
    { id: 2, productId: 2, sku: "LC-PRINT", costPrice: "0" },
  ]);
  await db().insert(s.productUnits).values([
    { id: 1, variantId: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true },
    { id: 2, variantId: 2, unitName: "خدمة", conversionFactor: "1", isBaseUnit: true },
  ]);
  await db().insert(s.productPrices).values([
    { productUnitId: 1, priceTier: "RETAIL", price: "45000" },
    { productUnitId: 2, priceTier: "RETAIL", price: "45000" },
  ]);
  await db().insert(s.branchStock).values({ variantId: 1, branchId: 1, quantity: 50 });
  await db().insert(s.shifts).values([
    { id: 1, branchId: 1, userId: 1, shiftType: "RETAIL", openingBalance: "0", status: "OPEN", openGuard: "1:1:RETAIL" },
    { id: 2, branchId: 1, userId: 1, shiftType: "RECEPTION", openingBalance: "0", status: "OPEN", openGuard: "1:1:RECEPTION" },
    { id: 3, branchId: 1, userId: 1, shiftType: "PRINT_SERVICES", openingBalance: "0", status: "OPEN", openGuard: "1:1:PRINT_SERVICES" },
  ]);
  await db().insert(s.doubleEntrySettings).values({
    id: 1,
    mode: "SHADOW",
    shadowCycleId: "extra-charges-cod-lifecycle",
  });
  partyId = (
    await createDeliveryParty(
      { partyType: "INDIVIDUAL", name: "ابراهيم احمد", defaultFee: "2000", userId: 3, branchId: 1 },
      MANAGER,
    )
  ).id;
});

describe("Extra Charges Unified COD, Delivery, Remittance, Z-Report & Legacy Lifecycle (DB Integration)", () => {
  it("(a) POS, PrintPOS & Reception COD with extra charges and 0 upfront (customer AND guest) put goods+extra into codAmount with 0 phantom cash", async () => {
    // 1) POS Guest COD (45,000 goods + 45,000 extra)
    const posGuestPayload: ConfirmedPosSaleInput = {
      branchId: 1,
      shiftId: 1,
      deviceId: DEVICE,
      sourceType: "POS",
      clientRequestId: key("pos-guest-cod"),
      paymentMode: "COD",
      contactName: "زبون عابر",
      contactPhone: "07709998877",
      lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
      serviceCharges: [{ description: "سحب ورق صور عدد 30", amount: "45000" }],
      delivery: {
        partyId,
        assignedUserId: 3,
        fee: "2000",
        feeCollection: "COURIER",
        recipientName: "زبون عابر",
        recipientPhone: "07709998877",
        address: "بغداد",
      },
    };
    const posRes = await createConfirmedPosSale(posGuestPayload, CASHIER);
    expect(posRes.checkoutReceipts).toEqual([]);
    const [posCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, posRes.invoiceId));
    expect(posCn.codAmount).toBe("90000.00");
    const [posCharge] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, posRes.invoiceId));
    expect(posCharge.customerId).toBeNull();
    expect(posCharge.invoiceId).toBe(posRes.invoiceId);
    expect(posCharge.paidAmount).toBe("0.00");

    // 2) PrintPOS registered-customer deferred reservation + later dispatch
    const printRes = await createPrintSale(
      {
        branchId: 1,
        shiftId: 3,
        customerId: 1,
        isReservation: true,
        paymentMode: "COD",
        clientRequestId: key("print-cod"),
        lines: [{ variantId: 2, productUnitId: 2, quantity: "1" }],
        serviceCharges: [{ description: "تجليد خاص", amount: "15000" }],
      },
      CASHIER,
    );
    const [printInv] = await db().select().from(s.invoices).where(eq(s.invoices.id, printRes.invoiceId));
    expect(printInv.paidAmount).toBe("0.00");
    expect(printInv.paymentMode).toBe("COD");
    const dispatchedPrint = await dispatchInvoiceToDelivery(
      {
        invoiceId: printRes.invoiceId,
        partyId,
        assignedUserId: 3,
        deliveryFee: "2000",
        feeCollection: "COURIER",
        clientRequestId: key("dispatch-print"),
      },
      CASHIER,
    );
    const [printCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, dispatchedPrint.consignmentId));
    expect(printCn.codAmount).toBe("60000.00");

    // 3) Reception Guest COD delivery (45,000 + 45,000)
    const recRes = await checkoutReception(
      {
        branchId: 1,
        shiftId: 2,
        contactName: "عابر استقبال",
        contactPhone: "07705554433",
        clientRequestId: key("rec-guest-cod"),
        paidAmount: "0.00",
        paymentMode: "COD",
        regularSale: {
          amount: "45000.00",
          lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        },
        serviceCharges: [{ description: "تصميم وغلاف", amount: "45000.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000.00",
          feeCollection: "COURIER",
          recipientName: "عابر استقبال",
          recipientPhone: "07705554433",
          address: "الكرادة",
        },
      },
      CASHIER,
    );
    const recInvId = recRes.regularSale!.invoiceId;
    const [recCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, recInvId));
    expect(recCn.codAmount).toBe("90000.00");

    // Zero drawer cash receipts created across all three zero-upfront COD sales!
    expect(await db().select().from(s.receipts)).toHaveLength(0);
    expect(await shiftExpectedCash(1)).toBe("0.00");
    expect(await shiftExpectedCash(2)).toBe("0.00");
    expect(await shiftExpectedCash(3)).toBe("0.00");
    await assertAllJournalsBalanced();
  });

  it("(b) partial upfront split, credit limit cumulative check, Z-Report zero ghost cash & balanced journals", async () => {
    // Customer 2 has creditLimit = 50,000. Goods = 45,000 + Extra = 45,000 = 90,000 on POS CREDIT -> must fail!
    await expect(
      createConfirmedPosSale(
        {
          branchId: 1,
          shiftId: 1,
          deviceId: DEVICE,
          sourceType: "POS",
          clientRequestId: key("credit-over-limit"),
          customerId: 2,
          paymentMode: "CREDIT",
          lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
          serviceCharges: [{ description: "سحب صور", amount: "45000.00" }],
        },
        CASHIER,
      ),
    ).rejects.toThrow();

    // Partial upfront 40,000 (20k goods + 20k extra) leaves 50,000 <= 50,000 creditLimit -> succeeds!
    await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("cred-within-pos"),
        customerId: 2,
        paymentMode: "CREDIT",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "20000.00" },
        serviceCharges: [{ description: "سحب صور", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "20000.00" }],
      },
      CASHIER,
    );
    const [cust2] = await db().select().from(s.customers).where(eq(s.customers.id, 2));
    expect(cust2.currentBalance).toBe("50000.00");
    expect(await shiftExpectedCash(1)).toBe("40000.00");

    // Reception partial split on Shift 2 -> Z-Report expected cash equals ONLY the 40,000 collected (zero ghost cash)
    const creditPartial = await checkoutReception(
      {
        branchId: 1,
        shiftId: 2,
        customerId: 3,
        clientRequestId: key("credit-within-limit"),
        paidAmount: "20000.00",
        paymentMethod: "CASH",
        deferredDirect: true,
        paymentMode: "CREDIT",
        regularSale: {
          amount: "45000.00",
          lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        },
        serviceCharges: [{ description: "سحب صور", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "20000.00" }],
      },
      CASHIER,
    );
    expect(creditPartial.checkoutPaymentSummary?.appliedAmount).toBe("40000.00");
    const [cust3] = await db().select().from(s.customers).where(eq(s.customers.id, 3));
    expect(cust3.currentBalance).toBe("50000.00");

    // Z-Report expected cash on Shift 2 equals ONLY the 40,000 actually collected (zero ghost cash for unpaid 50,000)
    expect(await shiftExpectedCash(2)).toBe("40000.00");
    await assertAllJournalsBalanced();
  });

  it("(c) later dispatch + confirmConsignmentDelivery + recordDeliveryRemittance settles goods+extra once with zero double-counting", async () => {
    const saleRes = await checkoutReception(
      {
        branchId: 1,
        shiftId: 2,
        customerId: 1,
        clientRequestId: key("later-dispatch"),
        paidAmount: "0.00",
        deferredDirect: true,
        paymentMode: "COD",
        regularSale: {
          amount: "45000.00",
          lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        },
        serviceCharges: [{ description: "سحب ورق صور عدد 30", amount: "45000.00" }],
      },
      CASHIER,
    );
    const invId = saleRes.regularSale!.invoiceId;
    const dispatched = await dispatchInvoiceToDelivery(
      {
        invoiceId: invId,
        partyId,
        assignedUserId: 3,
        deliveryFee: "2000",
        feeCollection: "COURIER",
        clientRequestId: key("later-disp-cn"),
      },
      CASHIER,
    );

    const open = await listOpenConsignments(partyId, 1);
    const row = open.rows.find((r) => r.id === dispatched.consignmentId);
    expect(row).toBeDefined();
    expect(row!.orderTotal).toBe("90000.00");
    expect(row!.codDue).toBe("90000.00");

    await confirmAndDeliverByCourier(dispatched.consignmentId, "90000.00");

    const [invAfterDeliver] = await db().select().from(s.invoices).where(eq(s.invoices.id, invId));
    expect(invAfterDeliver.paidAmount).toBe("45000.00");
    expect(invAfterDeliver.status).toBe("PAID");
    const [chargeAfterDeliver] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, invId));
    expect(chargeAfterDeliver.paidAmount).toBe("45000.00");

    await recordDeliveryRemittance(
      {
        branchId: 1,
        partyId,
        shiftType: "RECEPTION",
        lines: [{ consignmentId: dispatched.consignmentId, collectedAmount: "90000.00" }],
        countedCash: "90000.00",
        clientRequestId: key("remit"),
      },
      CASHIER,
    );

    const [invFinal] = await db().select().from(s.invoices).where(eq(s.invoices.id, invId));
    expect(invFinal.paidAmount).toBe("45000.00");
    const [partyFinal] = await db().select().from(s.deliveryParties).where(eq(s.deliveryParties.id, partyId));
    expect(partyFinal.currentBalance).toBe("0.00");
    const fcpRows = await db()
      .select()
      .from(fulfillmentChargePayments)
      .where(eq(fulfillmentChargePayments.chargeId, chargeAfterDeliver.id));
    expect(fcpRows.some((r) => r.kind === "COURIER_COLLECTION")).toBe(true);
    expect(fcpRows.some((r) => r.kind === "COURIER_REMITTANCE")).toBe(true);

    // Z-Report on shift 2 has the single 90,000.00 remittance cash inflow (no double count!)
    expect(await shiftExpectedCash(2)).toBe("90000.00");
    await assertAllJournalsBalanced();
  });

  it("(d) direct pickup (تسليم مباشر / handover) enforces COD full-payment and proportionally splits CREDIT partial handover before counter settlement", async () => {
    // (i) COD direct pickup (hasDelivery=false) rejects partial 45k over combined 60k (45k + 15k)
    const codPickupWo = await checkoutReception(
      {
        branchId: 1,
        shiftId: 2,
        customerId: 1,
        clientRequestId: key("wo-cod-pickup-reject"),
        paidAmount: "0.00",
        deferredDirect: true,
        paymentMode: "COD",
        workOrders: [{ title: "أمر شغل COD", quantity: 1, salePrice: "45000.00" }],
        serviceCharges: [{ description: "أجر تصميم COD", amount: "15000.00" }],
      },
      CASHIER,
    );
    const codWoId = codPickupWo.workOrders[0]!.workOrderId;
    await db().update(s.workOrders).set({ status: "READY" }).where(eq(s.workOrders.id, codWoId));
    // (i-a) COD direct pickup WITHOUT addToCustomerDebt still rejects unpaid remainder
    await expect(
      deliverWorkOrder(
        {
          workOrderId: codWoId,
          payment: { amount: "45000.00", method: "CASH" },
          clientRequestId: key("wo-cod-partial-fail"),
        },
        MANAGER,
      ),
    ).rejects.toThrow(COD_PICKUP_PAYMENT_ERROR_AR("15000.00"));

    // (i-b) COD direct pickup WITH addToCustomerDebt + manager approval succeeds and atomically upgrades paymentMode -> CREDIT
    const codConverted = await deliverWorkOrder(
      {
        workOrderId: codWoId,
        payment: { amount: "45000.00", method: "CASH" },
        addToCustomerDebt: true,
        managerOverrideByUserId: MANAGER.userId,
        clientRequestId: key("wo-cod-partial-approved"),
      },
      CASHIER,
    );
    const [codWoAfter] = await db().select().from(s.workOrders).where(eq(s.workOrders.id, codWoId));
    expect(codWoAfter.status).toBe("DELIVERED");
    expect(codWoAfter.paymentMode).toBe("CREDIT");
    const [codInvAfter] = await db().select().from(s.invoices).where(eq(s.invoices.id, codConverted.invoiceId));
    expect(codInvAfter.paymentMode).toBe("CREDIT");

    // (ii) CREDIT direct pickup with addToCustomerDebt=true allows partial 45k -> proportional split (33,750 goods + 11,250 extra)
    const woRes = await checkoutReception(
      {
        branchId: 1,
        shiftId: 2,
        customerId: 1,
        clientRequestId: key("wo-handover"),
        paidAmount: "0.00",
        deferredDirect: true,
        paymentMode: "CREDIT",
        workOrders: [{ title: "أمر شغل مع أجور", quantity: 1, salePrice: "45000.00" }],
        serviceCharges: [{ description: "أجر تصميم إضافي", amount: "15000.00" }],
      },
      CASHIER,
    );
    const woId = woRes.workOrders[0]!.workOrderId;

    await db()
      .update(s.workOrders)
      .set({ status: "READY" })
      .where(eq(s.workOrders.id, woId));

    const delivered = await deliverWorkOrder(
      {
        workOrderId: woId,
        payment: { amount: "45000.00", method: "CASH" },
        addToCustomerDebt: true,
        managerOverrideByUserId: MANAGER.userId,
        clientRequestId: key("wo-deliver"),
      },
      CASHIER,
    );

    const [woAfter] = await db().select().from(s.workOrders).where(eq(s.workOrders.id, woId));
    expect(woAfter.status).toBe("DELIVERED");
    const [invPartial] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, delivered.invoiceId));
    expect(invPartial.paidAmount).toBe("33750.00");

    const summaries = await loadInvoiceExtraHandoverSummaries([delivered.invoiceId]);
    const extraSummary = summaries.get(delivered.invoiceId);
    expect(extraSummary).toEqual({
      extraTotal: "15000.00",
      extraPaid: "11250.00",
      extraUnpaid: "3750.00",
    });
    const handoverFin = resolveWorkOrderHandoverFinancials(
      { salePrice: "45000.00", deposit: "0.00", invoiceId: delivered.invoiceId },
      invPartial,
      extraSummary!,
    );
    expect(handoverFin.salePrice).toBe("60000.00");
    expect(handoverFin.deposit).toBe("45000.00");

    // Counter settlement of remaining 15,000.00 (11,250 goods + 3,750 extra)
    await processPayment(
      {
        invoiceId: delivered.invoiceId,
        amount: "15000.00",
        method: "CASH",
        shiftId: 2,
        clientRequestId: key("wo-counter-extra"),
      },
      CASHIER,
    );
    const [invFinal] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, delivered.invoiceId));
    expect(invFinal.paidAmount).toBe("45000.00");
    const [woChargeAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, delivered.invoiceId));
    expect(woChargeAfter.paidAmount).toBe("15000.00");
    // 45,000 from (i-b) COD->CREDIT partial cash handover + 45,000 + 15,000 from (ii) = 105,000.00
    expect(await shiftExpectedCash(2)).toBe("105000.00");

    await assertAllJournalsBalanced();
  });

  it("(e) legacy open/in-transit unpaid extra charges AND closed-shift #1557/#124377 ADJUST reconciliation reject closed orders", async () => {
    // Part 1: Legacy open consignment where charge is attached via invoiceId (or unattached) with paidAmount=0
    const saleRes = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("legacy-unpaid-open"),
        customerId: 1,
        paymentMode: "COD",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "عميل قديم",
          recipientPhone: "07701234567",
          address: "بغداد",
        },
      },
      CASHIER,
    );
    // Simulate legacy pre-fix state: unattached unpaid charge linked to invoiceId with codAmount still 45,000
    await db().insert(fulfillmentCharges).values({
      branchId: 1,
      customerId: 1,
      invoiceId: saleRes.invoiceId,
      category: "SERVICE",
      status: "APPROVED",
      approvedBy: 1,
      approvedAt: new Date(),
      description: "أجر قديم غير مضاف للطرْد",
      amount: "45000.00",
      paidAmount: "0.00",
      createdBy: 1,
      clientRequestId: key("legacy-fc"),
      sourceHash: "0".repeat(64),
    });

    const openBefore = await listOpenConsignments(partyId, 1);
    const legacyRow = openBefore.rows.find((r) => r.invoiceId === saleRes.invoiceId);
    expect(legacyRow).toBeDefined();
    expect(legacyRow!.orderTotal).toBe("90000.00");
    expect(legacyRow!.codDue).toBe("90000.00");

    const partyObs = await listPartyObligations(1);
    const partyRow = partyObs.find((p) => Number(p.partyId) === partyId);
    expect(money(partyRow?.codDueTotal ?? "0").gte(90000)).toBe(true);

    // Part 2: Exact #1557/#124377 phantom-paid cash receipt in a CLOSED shift -> dryRun & CLOSED_SHIFT_ADJUST
    const phantomKey = key("phantom-124377");
    const phantomSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: phantomKey,
        customerId: 1,
        paymentMode: "COD",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "0.00" },
        serviceCharges: [{ description: "سحب ورق صور عدد 30", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "زبون 124377",
          recipientPhone: "07701234567",
          address: "بغداد",
        },
      },
      CASHIER,
    );
    const [phantomCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, phantomSale.invoiceId));
    expect(phantomCn.codAmount).toBe("45000.00");

    // Close Shift 1 (so shift is CLOSED like #1909!)
    const expectedShift1 = await shiftExpectedCash(1);
    await closeShift({ shiftId: 1, countedCash: expectedShift1 }, MANAGER);

    const candidates = await listLegacyCodChargeCandidates({ partyId, branchId: 1 });
    const cand = candidates.find((c) => c.consignmentId === phantomCn.id);
    expect(cand).toBeDefined();
    expect(cand!.mode).toBe("CLOSED_SHIFT_ADJUST");
    expect(cand!.projectedCodAmount).toBe("90000.00");

    const preview = await reconcileLegacyCodCharges(
      { consignmentId: phantomCn.id, dryRun: true },
      MANAGER,
    );
    expect(preview.applied).toBe(false);
    expect(preview.mode).toBe("CLOSED_SHIFT_ADJUST");
    expect(preview.newCodAmount).toBe("90000.00");

    const applied = await reconcileLegacyCodCharges(
      { consignmentId: phantomCn.id, dryRun: false },
      MANAGER,
    );
    expect(applied.applied).toBe(true);
    expect(applied.mode).toBe("CLOSED_SHIFT_ADJUST");
    expect(applied.newCodAmount).toBe("90000.00");
    expect(applied.compensatingReceiptIds).toEqual([]);
    expect(applied.accountingEntryIds.length).toBeGreaterThan(0);

    // Idempotent replay
    const replayed = await reconcileLegacyCodCharges(
      { consignmentId: phantomCn.id, dryRun: false },
      MANAGER,
    );
    expect(replayed.alreadyReconciled).toBe(true);
    expect(replayed.applied).toBe(false);

    // Settled/closed consignment rejection
    await db()
      .update(s.deliveryConsignments)
      .set({ status: "DELIVERED", moneyStatus: "SETTLED" })
      .where(eq(s.deliveryConsignments.id, legacyRow!.id));
    await expect(
      reconcileLegacyCodCharges({ consignmentId: legacyRow!.id }, MANAGER),
    ).rejects.toThrow();

    await assertAllJournalsBalanced();
  });

  it("(f) draftSave/draftCommit, invoice correction & cancellation preserve unified extra charges cleanly", async () => {
    // 1) Draft commit with COD + extra charges (0 upfront)
    const draft = await promoteDraft(
      {
        branchId: 1,
        shiftId: 2,
        clientRequestId: key("draft-promote"),
        header: {
          customerId: 1,
          checkoutCharges: {
            serviceCharges: [{ description: "خدمة مسودة", amount: "15000.00" }],
          },
        },
        lines: [
          {
            lineKind: "GOODS",
            variantId: 1,
            productUnitId: 1,
            quantity: "1",
            unitPrice: "45000.00",
            title: "ألبوم صور",
          },
        ],
      },
      CASHIER,
    );
    expect(await db().select().from(s.accountingEntries)).toHaveLength(0);

    const committed = await commitDraft(
      {
        draftId: draft.draftId,
        version: draft.version,
        expectedTotal: "45000.00",
        shiftId: 2,
        paymentMode: "COD",
        serviceCharges: [{ description: "خدمة مسودة", amount: "15000.00" }],
      },
      CASHIER,
    );
    const invId = committed.regularSale!.invoiceId;

    // 2) Correct invoice (change customer 1 -> customer 3 while unpaid extra charge is bound!)
    const corrected = await correctSale(
      {
        originalInvoiceId: invId,
        customerId: 3,
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1", unitPriceOverride: "45000.00" }],
        notes: "تصحيح العميل",
        clientRequestId: key("correct-sale"),
      },
      MANAGER,
    );
    const [reboundCharge] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, corrected.correctedInvoiceId));
    expect(reboundCharge).toBeDefined();
    expect(reboundCharge.customerId).toBe(3);

    // 3) Cancel corrected unpaid COD invoice -> cancels unpaid extra charge & releases customer AR!
    await cancelSale(
      {
        invoiceId: corrected.correctedInvoiceId,
        refundPaymentMethod: "CASH",
        reason: "إلغاء فاتورة COD",
        unpaidCodOnly: true,
        clientRequestId: key("cancel-cod"),
      },
      MANAGER,
    );
    const [cancelledCharge] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, reboundCharge.id));
    expect(cancelledCharge.status).toBe("CANCELLED");

    const [cust1After] = await db().select().from(s.customers).where(eq(s.customers.id, 1));
    const [cust3After] = await db().select().from(s.customers).where(eq(s.customers.id, 3));
    expect(cust1After.currentBalance).toBe("0.00");
    expect(cust3After.currentBalance).toBe("0.00");
    await assertAllJournalsBalanced();
  });

  it("(g) Gate 2 return, cancellation & correction regressions: returnSale after remittance, unremitted custody split, cancelled-delivery cancel, Codex P1 partial refunds, post-reconcileLegacyCodCharges, and null<->customer reclass", async () => {
    // 1) returnSale after COD remittance (45k goods + 45k extra remitted 90k -> loadRefundCaps goods pool = 45k, NOT 90k, refund 45k, customer bal 0)
    const remittedSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("return-remitted-sale"),
        customerId: 1,
        paymentMode: "COD",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر مرسَل ومورَّد", amount: "45000.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "عميل 1",
          recipientPhone: "07701112233",
          address: "بغداد",
        },
      },
      CASHIER,
    );
    const [remitCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, remittedSale.invoiceId));
    await confirmAndDeliverByCourier(remitCn.id, "90000.00");
    await recordDeliveryRemittance(
      {
        branchId: 1,
        partyId,
        shiftType: "RETAIL",
        lines: [{ consignmentId: remitCn.id, collectedAmount: "90000.00" }],
        countedCash: "90000.00",
        clientRequestId: key("return-remit"),
      },
      CASHIER,
    );
    const remittedCaps = await loadRefundCaps(db() as never, remittedSale.invoiceId);
    expect(remittedCaps.pool.toFixed(2)).toBe("45000.00");
    const [remitItem] = await db()
      .select()
      .from(s.invoiceItems)
      .where(eq(s.invoiceItems.invoiceId, remittedSale.invoiceId));
    const returnRemitted = await returnSale(
      {
        invoiceId: remittedSale.invoiceId,
        lines: [{ invoiceItemId: remitItem!.id, baseQuantity: 1 }],
        refund: { amount: "45000.00", method: "CASH", shiftId: 1 },
        restock: true,
        operatorReason: "مرتجع بضاعة بعد التحصيل والتوريد",
        clientRequestId: key("return-after-remit"),
      },
      MANAGER,
    );
    expect(money(returnRemitted.returnedTotal).toFixed(2)).toBe("45000.00");
    const [remittedChargeAfterReturn] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, remittedSale.invoiceId));
    expect(remittedChargeAfterReturn.paidAmount).toBe("45000.00");
    expect(remittedChargeAfterReturn.refundedAmount).toBe("0.00");
    expect((await db().select().from(s.customers).where(eq(s.customers.id, 1)))[0]!.currentBalance).toBe("0.00");

    // 2) Unremitted COURIER_COLLECTION custody split + cancelled-delivery cancelSale + Codex P1 bounded partial refunds
    const unremittedSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("unremit-custody"),
        customerId: 1,
        paymentMode: "COD",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر محصّل غير مورّد", amount: "45000.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "عميل 1",
          recipientPhone: "07701112233",
          address: "بغداد",
        },
      },
      CASHIER,
    );
    const [unremitCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, unremittedSale.invoiceId));
    await confirmAndDeliverByCourier(unremitCn.id, "90000.00");
    const unremitCaps = await loadRefundCaps(db() as never, unremittedSale.invoiceId);
    expect(unremitCaps.pool.toFixed(2)).toBe("0.00");
    expect(unremitCaps.unremittedDeliveryCustody.toFixed(2)).toBe("45000.00");

    // Cancelled-delivery consignment -> cancelSale releases unpaid COD extra charge cleanly
    const cancelAssignSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("cancel-assigned-sale"),
        customerId: 1,
        paymentMode: "COD",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "أجر إلغاء إسناد", amount: "45000.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "عميل 1",
          recipientPhone: "07701112233",
          address: "بغداد",
        },
      },
      CASHIER,
    );
    const [cancelAssignCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, cancelAssignSale.invoiceId));
    await cancelDeliveryAssignment(
      {
        consignmentId: cancelAssignCn!.id,
        reason: "إلغاء الإسناد لإلغاء الفاتورة",
        clientRequestId: key("cancel-assign-deliv"),
        physicalHeldConfirmed: true,
      },
      MANAGER,
    );
    await cancelSale(
      {
        invoiceId: cancelAssignSale.invoiceId,
        refundPaymentMethod: "CASH",
        reason: "إلغاء فاتورة بعد إلغاء إسناد التوصيل",
        unpaidCodOnly: true,
        clientRequestId: key("cancel-unassign"),
      },
      MANAGER,
    );
    const [cancelledAssignCharge] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, cancelAssignSale.invoiceId));
    expect(cancelledAssignCharge.status).toBe("CANCELLED");

    // Codex P1 bounded partial refunds legs ([CASH 50.00] on 100 goods + 100 extra paid upfront)
    await db().insert(s.products).values({ id: 3, name: "منتج 100" });
    await db().insert(s.productVariants).values({ id: 3, productId: 3, sku: "LC-100", costPrice: "40.00" });
    await db().insert(s.productUnits).values({ id: 3, variantId: 3, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true });
    await db().insert(s.productPrices).values({ productUnitId: 3, priceTier: "RETAIL", price: "100.00" });
    await db().insert(s.branchStock).values({ variantId: 3, branchId: 1, quantity: 10 });

    const partialCancelSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("p1-part-cancel"),
        customerId: 1,
        paymentMode: "PREPAID",
        lines: [{ variantId: 3, productUnitId: 3, quantity: "1" }],
        payment: { method: "CASH", amount: "200.00" },
        serviceCharges: [{ description: "أجر 100", amount: "100.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "100.00" }],
      },
      CASHIER,
    );
    const partialCancelRes = await cancelSale(
      {
        invoiceId: partialCancelSale.invoiceId,
        refundPaymentMethod: "CASH",
        refunds: [{ method: "CASH", amount: "50.00" }],
        refundShiftId: 1,
        reason: "استرداد جزئي مقيد بـ 50",
        clientRequestId: key("codex-p1-cancel-50"),
      },
      MANAGER,
    );
    expect(money(partialCancelRes.refundAmount).toFixed(2)).toBe("50.00");
    const [partialCancelCharge] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, partialCancelSale.invoiceId));
    expect(partialCancelCharge.refundedAmount).toBe("0.00");

    // 3) Cancel after reconcileLegacyCodCharges (LEGACY-RECLASS REFUND prevents stale COLLECTION error)
    const legacySale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("legacy-cancel-sale"),
        customerId: 1,
        paymentMode: "COD",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "0.00" },
        serviceCharges: [{ description: "سحب ورق قديم", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "45000.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "عميل قديم",
          recipientPhone: "07701112233",
          address: "بغداد",
        },
      },
      CASHIER,
    );
    const [legacyCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, legacySale.invoiceId));
    await reconcileLegacyCodCharges({ consignmentId: legacyCn.id, dryRun: false }, MANAGER);
    await cancelSale(
      {
        invoiceId: legacySale.invoiceId,
        refundPaymentMethod: "CASH",
        refundShiftId: 1,
        reason: "إلغاء بعد إعادة تصنيف الأجر القديم",
        clientRequestId: key("cancel-legacy-rec"),
      },
      MANAGER,
    );
    const [legacyChargeAfterCancel] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, legacySale.invoiceId));
    expect(legacyChargeAfterCancel.status).toBe("CANCELLED");

    // 4) correctSale switching customer null -> registered customer -> null with unpaid extra charges (OPENING_EQUITY nets to 0.00)
    const guestCod = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("guest-cust-corr"),
        contactName: "عابر تصحيح",
        contactPhone: "07701239999",
        paymentMode: "COD",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        serviceCharges: [{ description: "خدمة تعديل عميل", amount: "15000.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "عابر تصحيح",
          recipientPhone: "07701239999",
          address: "بغداد",
        },
      },
      CASHIER,
    );
    const corrToReg = await correctSale(
      {
        originalInvoiceId: guestCod.invoiceId,
        customerId: 3,
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1", unitPriceOverride: "45000.00" }],
        notes: "ربط بعميل مسجل",
        clientRequestId: key("corr-null-to-reg"),
      },
      MANAGER,
    );
    const corrBackToGuest = await correctSale(
      {
        originalInvoiceId: corrToReg.correctedInvoiceId,
        customerId: null,
        contactName: "عابر تصحيح",
        contactPhone: "07701239999",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1", unitPriceOverride: "45000.00" }],
        notes: "إعادة إلى عابر",
        clientRequestId: key("corr-reg-to-null"),
      },
      MANAGER,
    );
    expect(
      (await db().select().from(fulfillmentCharges).where(eq(fulfillmentCharges.invoiceId, corrBackToGuest.correctedInvoiceId)))[0]!
        .customerId,
    ).toBeNull();
    expect((await db().select().from(s.customers).where(eq(s.customers.id, 3)))[0]!.currentBalance).toBe("0.00");

    const openingEquityNet = (await db().select().from(s.journalLines))
      .filter((l) => l.role === "OPENING_EQUITY")
      .reduce((sum, l) => sum.plus(money(l.debit)).minus(money(l.credit)), money(0));
    expect(openingEquityNet.toFixed(2)).toBe("0.00");

    await assertAllJournalsBalanced();
  });

  it("(h) Gemini/Codex regressions: work-order deferred dispatch codAmount includes extraUnpaid, repeated processPayment without clientRequestId succeeds, and invoiceAmendment keeps net remaining after partial charge refund", async () => {
    // 1) Work-order-only Reception checkout with deferred serviceCharges -> dispatchToDelivery -> codAmount includes extraUnpaid
    const woDispatchCheckout = await checkoutReception(
      {
        branchId: 1,
        shiftId: 2,
        customerId: 1,
        clientRequestId: key("wo-def-dispatch"),
        paidAmount: "0.00",
        deferredDirect: true,
        paymentMode: "COD",
        workOrders: [
          {
            title: "أمر شغل للتوصيل",
            quantity: 1,
            salePrice: "45000.00",
            hasDelivery: true,
            deliveryAddress: "بغداد",
            deliveryPhone: "07701234567",
            deliveryCost: "2000.00",
          },
        ],
        serviceCharges: [{ description: "أجر تصميم للتوصيل", amount: "15000.00" }],
      },
      CASHIER,
    );
    const dispatchWoId = woDispatchCheckout.workOrders[0]!.workOrderId;
    await db().update(s.workOrders).set({ status: "READY" }).where(eq(s.workOrders.id, dispatchWoId));
    const dispatchedWo = await dispatchToDelivery(
      {
        workOrderId: dispatchWoId,
        partyId,
        assignedUserId: 3,
        deliveryFee: "2000",
        recipientName: "عميل أمر شغل",
        recipientPhone: "07701234567",
        deliveryAddress: "بغداد",
        clientRequestId: key("wo-dispatch-cn"),
      },
      CASHIER,
    );
    expect(dispatchedWo.codAmount).toBe("60000.00");
    const openWoRows = await listOpenConsignments(partyId, 1);
    const openWoRow = openWoRows.rows.find((r) => r.id === dispatchedWo.consignmentId);
    expect(openWoRow?.codDue).toBe("60000.00");

    // 2) processPayment called twice WITHOUT clientRequestId on an invoice with extra charges (no uq_fcp_key collision!)
    const multiPayCredit = await checkoutReception(
      {
        branchId: 1,
        shiftId: 2,
        customerId: 3,
        clientRequestId: key("repeat-pay-sale"),
        paidAmount: "0.00",
        deferredDirect: true,
        paymentMode: "CREDIT",
        regularSale: {
          amount: "45000.00",
          lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        },
        serviceCharges: [{ description: "أجر متكرر السداد", amount: "45000.00" }],
      },
      CASHIER,
    );
    const multiPayInvoiceId = multiPayCredit.regularSale!.invoiceId;
    await processPayment({ invoiceId: multiPayInvoiceId, amount: "20000.00", method: "CASH", shiftId: 2 }, CASHIER);
    await processPayment({ invoiceId: multiPayInvoiceId, amount: "20000.00", method: "CASH", shiftId: 2 }, CASHIER);
    const [multiPayInv] = await db().select().from(s.invoices).where(eq(s.invoices.id, multiPayInvoiceId));
    const [multiPayCharge] = await db().select().from(fulfillmentCharges).where(eq(fulfillmentCharges.invoiceId, multiPayInvoiceId));
    expect(multiPayInv.paidAmount).toBe("20000.00");
    expect(multiPayCharge.paidAmount).toBe("20000.00");

    // 3) invoiceAmendment (rebindCorrectedInvoiceDeliveryTx) with partial refund on extra charge (amount=100, paid=50, refunded=20 -> remaining=50, not 30!)
    await db().insert(s.products).values({ id: 4, name: "منتج تعديل 100" });
    await db().insert(s.productVariants).values({ id: 4, productId: 4, sku: "LC-AMEND-100", costPrice: "40.00" });
    await db().insert(s.productUnits).values({ id: 4, variantId: 4, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true });
    await db().insert(s.productPrices).values({ productUnitId: 4, priceTier: "RETAIL", price: "100.00" });
    await db().insert(s.branchStock).values({ variantId: 4, branchId: 1, quantity: 10 });

    const amendSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("amend-partial-refund"),
        customerId: 1,
        paymentMode: "COD",
        lines: [{ variantId: 4, productUnitId: 4, quantity: "1" }],
        payment: { method: "CASH", amount: "100.00" },
        serviceCharges: [{ description: "أجر تعديل 100", amount: "100.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "50.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "عميل تعديل",
          recipientPhone: "07701234567",
          address: "بغداد",
        },
      },
      CASHIER,
    );
    const [amendCharge] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, amendSale.invoiceId));
    const [amendChargePay] = await db()
      .select()
      .from(fulfillmentChargePayments)
      .where(eq(fulfillmentChargePayments.chargeId, amendCharge!.id));
    await withTx(async (tx) => {
      await refundFulfillmentChargeInTx(
        tx,
        {
          id: amendCharge!.id,
          expectedVersion: amendCharge!.version,
          originalPaymentId: amendChargePay!.id,
          amount: "20.00",
          reason: "رد جزئي للأجر قبل التصحيح",
          tenderOverride: { method: "CASH", cashBucket: "DRAWER", shiftId: 1 },
          skipBranchCheck: true,
          skipDrawerOwnerCheck: true,
          clientRequestId: key("amend-chg-ref-20"),
        },
        MANAGER,
      );
    });
    const correctedAmend = await correctSale(
      {
        originalInvoiceId: amendSale.invoiceId,
        customerId: 3,
        priorPaymentReceivedAmount: "50.00",
        lines: [{ variantId: 4, productUnitId: 4, quantity: "1", unitPriceOverride: "100.00" }],
        notes: "تصحيح بعد رد جزئي للأجر",
        clientRequestId: key("corr-part-chg-ref"),
      },
      MANAGER,
    );
    const [reboundCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, correctedAmend.correctedInvoiceId));
    // Goods remaining = 100 - 50 = 50.00; Extra remaining = amount (100) - paidAmount (50) = 50.00 (NOT 100 - 20 - 50 = 30.00!) -> 100.00 total
    expect(reboundCn!.codAmount).toBe("100.00");

    await assertAllJournalsBalanced();
  });

  it("(i) Codex P2 regressions: omitted paymentMode POS credit limit, partial approvedChargeAllocations stays unbound, correctSale credit limit on cash-only customer, and retired unpaid balance excluded from listCheckoutChargeOptions", async () => {
    // 1) Registered customer (customerId=2, creditLimit=50,000) partial upfront via createConfirmedPosSale (no delivery, omitted paymentMode) succeeds when totalUnpaid <= 50,000
    const shift1Before = money(await shiftExpectedCash(1));
    await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("pos-omit-mode"),
        customerId: 2,
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "20000.00" },
        serviceCharges: [{ description: "خدمة مجمعة ضمن السقف", amount: "45000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "20000.00" }],
      },
      CASHIER,
    );
    const [cust2After] = await db().select().from(s.customers).where(eq(s.customers.id, 2));
    expect(cust2After.currentBalance).toBe("50000.00");
    expect(money(await shiftExpectedCash(1)).minus(shift1Before).toFixed(2)).toBe("40000.00");

    // 2) Partial approvedChargeAllocations (40.00 paid out of 100.00 remaining) keeps invoiceId = null & remaining 60.00 standalone
    const standalone = await createFulfillmentCharge(
      {
        branchId: 1,
        customerId: 1,
        category: "SERVICE",
        description: "خدمة مستقلة جزئية",
        amount: "100.00",
        externalCost: "0.00",
        clientRequestId: key("standalone-alloc"),
      },
      MANAGER,
    );
    const approvedStandalone = await approveFulfillmentCharge(
      {
        id: standalone.id,
        expectedVersion: standalone.version,
        clientRequestId: key("appr-standalone"),
      },
      MANAGER,
    );
    await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("pos-part-appr"),
        customerId: 1,
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "45000.00" },
        approvedChargeAllocations: [
          {
            chargeId: approvedStandalone.id,
            expectedVersion: approvedStandalone.version,
            amount: "40.00",
          },
        ],
        chargePayments: [{ paymentIndex: 0, amount: "40.00" }],
      },
      CASHIER,
    );
    const [standaloneAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, approvedStandalone.id));
    expect(standaloneAfter.invoiceId).toBeNull();
    expect(standaloneAfter.paidAmount).toBe("40.00");
    const standaloneOpts = await listCheckoutChargeOptions(
      { branchId: 1, customerId: 1 },
      CASHIER,
      "workOrders.receptionCheckout",
    );
    expect(standaloneOpts.find((o) => o.id === approvedStandalone.id)?.remainingAmount).toBe("60.00");

    // 3) correctSale transferring unpaid extra charges (100.00) to a cash-only customer (creditLimit="0") rejects unless credit is approved
    await db().insert(s.customers).values({
      id: 4,
      name: "عميل نقدي فقط",
      phone: "07701112266",
      creditLimit: "0",
      currentBalance: "0.00",
    });
    const transferSrcSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("transfer-charge-src"),
        customerId: 3,
        paymentMode: "CREDIT",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "45000.00" },
        serviceCharges: [{ description: "أجر غير مدفوع للنقل", amount: "100.00" }],
      },
      CASHIER,
    );
    await expect(
      correctSale(
        {
          originalInvoiceId: transferSrcSale.invoiceId,
          customerId: 4,
          priorPaymentReceivedAmount: "45000.00",
          lines: [{ variantId: 1, productUnitId: 1, quantity: "1", unitPriceOverride: "45000.00" }],
          notes: "محاولة نقل أجر آجل لعميل نقدي",
          clientRequestId: key("corr-cash-rej"),
        },
        MANAGER,
      ),
    ).rejects.toThrow();

    await correctSale(
      {
        originalInvoiceId: transferSrcSale.invoiceId,
        customerId: 4,
        priorPaymentReceivedAmount: "45000.00",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1", unitPriceOverride: "45000.00" }],
        notes: "نقل أجر آجل لعميل نقدي بموافقة مدير",
        creditApproved: true,
        managerOverrideByUserId: MANAGER.userId,
        clientRequestId: key("corr-cash-appr"),
      },
      CASHIER,
    );
    const [cust4After] = await db().select().from(s.customers).where(eq(s.customers.id, 4));
    expect(cust4After.currentBalance).toBe("100.00");
    const [cust3AfterTransfer] = await db().select().from(s.customers).where(eq(s.customers.id, 3));
    expect(cust3AfterTransfer.currentBalance).toBe("0.00");

    // 4) Bounded partial cancellation leaving 50.00 paid on a 100.00 SERVICE charge retires the unpaid 50.00 (charge.amount="50.00") so listCheckoutChargeOptions excludes it
    await db().insert(s.products).values({ id: 5, name: "منتج سحب أجر 100" });
    await db().insert(s.productVariants).values({ id: 5, productId: 5, sku: "LC-RET-100", costPrice: "40.00" });
    await db().insert(s.productUnits).values({ id: 5, variantId: 5, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true });
    await db().insert(s.productPrices).values({ productUnitId: 5, priceTier: "RETAIL", price: "100.00" });
    await db().insert(s.branchStock).values({ variantId: 5, branchId: 1, quantity: 10 });

    const retireSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("retire-unpaid"),
        customerId: 1,
        paymentMode: "CREDIT",
        lines: [{ variantId: 5, productUnitId: 5, quantity: "1" }],
        payment: { method: "CASH", amount: "100.00" },
        serviceCharges: [{ description: "أجر 100 مدفوع منه 50", amount: "100.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "50.00" }],
      },
      CASHIER,
    );
    await cancelSale(
      {
        invoiceId: retireSale.invoiceId,
        refundPaymentMethod: "CASH",
        refunds: [{ method: "CASH", amount: "100.00" }],
        refundShiftId: 1,
        reason: "إلغاء الفاتورة مع رد البضاعة وتصفير الجزء غير المدفوع من الأجر",
        clientRequestId: key("cancel-retire-50"),
      },
      MANAGER,
    );
    const [retiredCharge] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, retireSale.invoiceId));
    expect(retiredCharge.amount).toBe("50.00");
    expect(retiredCharge.paidAmount).toBe("50.00");
    const optsAfterRetire = await listCheckoutChargeOptions(
      { branchId: 1, customerId: 1 },
      CASHIER,
      "workOrders.receptionCheckout",
    );
    expect(optsAfterRetire.find((o) => o.id === retiredCharge.id)).toBeUndefined();

    await assertAllJournalsBalanced();
  });

  it("(j) Codex P1/P2 regressions: reverseWorkOrderDelivery refunds handover extra charges cleanly and inline dispatch freezes unified currentTotal/paidAmount snapshot", async () => {
    // 1) Work-order reversal with handover-collected extra charges (45,000 + 15,000)
    const revWoCheckout = await checkoutReception(
      {
        branchId: 1,
        shiftId: 2,
        customerId: 1,
        clientRequestId: key("wo-rev-checkout"),
        paidAmount: "0.00",
        deferredDirect: true,
        paymentMode: "COD",
        workOrders: [{ title: "أمر شغل لعكس التسليم", quantity: 1, salePrice: "45000.00" }],
        serviceCharges: [{ description: "أجر تسليم للعكس", amount: "15000.00" }],
      },
      CASHIER,
    );
    const revWoId = revWoCheckout.workOrders[0]!.workOrderId;
    await db().update(s.workOrders).set({ status: "READY" }).where(eq(s.workOrders.id, revWoId));

    const revDelivered = await deliverWorkOrder(
      {
        workOrderId: revWoId,
        payment: { amount: "60000.00", method: "CASH" },
        clientRequestId: key("wo-rev-deliver"),
      },
      CASHIER,
    );
    const preflight = await getWorkOrderReverseDeliveryPreflight(revWoId, MANAGER);
    if (!preflight.eligible) throw new Error(preflight.ineligibleReason ?? "preflight not eligible");

    await reverseWorkOrderDelivery(
      {
        workOrderId: revWoId,
        expectedVersion: preflight.version,
        reason: "عكس تسليم أمر شغل مع استرداد الأجر الإضافي",
        reopen: false,
        refundShiftId: 2,
        refundSources: preflight.refundSources,
        clientRequestId: key("wo-rev-exec"),
      },
      MANAGER,
      { approvedControlRequestId: 999901 },
    );

    const [revChargeAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, revDelivered.invoiceId));
    expect(revChargeAfter.refundedAmount).toBe("15000.00");
    expect(revChargeAfter.status).toBe("CANCELLED");

    const revChargePayments = await db()
      .select()
      .from(fulfillmentChargePayments)
      .where(eq(fulfillmentChargePayments.chargeId, revChargeAfter.id));
    const origColl = revChargePayments.find((p) => p.kind === "COLLECTION");
    const revRefund = revChargePayments.find((p) => p.kind === "REFUND");
    expect(origColl).toBeDefined();
    expect(revRefund).toBeDefined();
    expect(revRefund!.amount).toBe("15000.00");

    // Subsequent refund attempt must reject (double-refund blocked)
    await expect(
      withTx((tx) =>
        refundFulfillmentChargeInTx(
          tx,
          {
            id: revChargeAfter.id,
            expectedVersion: revChargeAfter.version,
            originalPaymentId: origColl!.id,
            amount: "15000.00",
            reason: "محاولة رد مكررة",
            tenderOverride: { method: "CASH", cashBucket: "DRAWER", shiftId: 2 },
            skipBranchCheck: true,
            skipDrawerOwnerCheck: true,
            clientRequestId: key("wo-rev-dbl-block"),
          },
          MANAGER,
        ),
      ),
    ).rejects.toThrow();

    // 2) Inline checkout dispatch snapshot with partial upfront extra (100 goods + 100 extra, paid 50 + 50 = 100)
    await db().insert(s.products).values({ id: 6, name: "منتج لقطة إسناد 100" });
    await db().insert(s.productVariants).values({ id: 6, productId: 6, sku: "LC-SNAP-100", costPrice: "40.00" });
    await db().insert(s.productUnits).values({ id: 6, variantId: 6, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true });
    await db().insert(s.productPrices).values({ productUnitId: 6, priceTier: "RETAIL", price: "100.00" });
    await db().insert(s.branchStock).values({ variantId: 6, branchId: 1, quantity: 10 });

    const snapSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("inline-disp-snap"),
        customerId: 1,
        paymentMode: "COD",
        lines: [{ variantId: 6, productUnitId: 6, quantity: "1" }],
        payment: { method: "CASH", amount: "50.00" },
        serviceCharges: [{ description: "أجر لقطة الإسناد", amount: "100.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "50.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "عميل اللقطة",
          recipientPhone: "07701234567",
          address: "بغداد",
        },
      },
      CASHIER,
    );
    const [snapCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, snapSale.invoiceId));
    const snapRows = await db()
      .select()
      .from(deliveryDocumentSnapshots)
      .where(
        and(
          eq(deliveryDocumentSnapshots.sourceType, "SHIPMENT"),
          eq(deliveryDocumentSnapshots.sourceId, snapCn!.id),
          eq(deliveryDocumentSnapshots.documentType, "DISPATCH_SLIP"),
        ),
      );
    expect(snapRows.length).toBeGreaterThan(0);
    const snapPayload = snapRows[0]!.payload as {
      money?: { currentTotal?: string | null; paidAmount?: string | null; codAmount?: string | null };
    };
    expect(snapPayload.money?.currentTotal).toBe("200.00");
    expect(snapPayload.money?.paidAmount).toBe("100.00");
    expect(snapPayload.money?.codAmount).toBe("100.00");

    // 3) COD goods+extra courier-collected correction (100 goods + 100 extra, courier collected 200) -> correctSale separates deliveryPaid=100 cleanly
    const courierPaidSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("cour-paid-cod"),
        customerId: 1,
        paymentMode: "COD",
        lines: [{ variantId: 6, productUnitId: 6, quantity: "1" }],
        serviceCharges: [{ description: "أجر محصل عند التسليم للتصحيح", amount: "100.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "عميل تحصيل مندوب",
          recipientPhone: "07701234567",
          address: "بغداد",
        },
      },
      CASHIER,
    );
    const [courierPaidCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, courierPaidSale.invoiceId));
    await confirmAndDeliverByCourier(courierPaidCn!.id, "200.00");
    const correctedCourierPaid = await correctSale(
      {
        originalInvoiceId: courierPaidSale.invoiceId,
        customerId: 3,
        priorPaymentReceivedAmount: "100.00",
        lines: [{ variantId: 6, productUnitId: 6, quantity: "1", unitPriceOverride: "100.00" }],
        notes: "تصحيح بعد تحصيل المندوب للبضاعة والأجر",
        clientRequestId: key("corr-cour-cod"),
      },
      MANAGER,
    );
    const [correctedCourierInv] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, correctedCourierPaid.correctedInvoiceId));
    const [correctedCourierCharge] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, correctedCourierPaid.correctedInvoiceId));
    expect(correctedCourierInv.paidAmount).toBe("100.00");
    expect(correctedCourierCharge.customerId).toBe(3);
    expect(correctedCourierCharge.paidAmount).toBe("100.00");

    // 4) Workflow dispatch preview after partial charge refund (amount=100, paid=50, refunded=20 -> 50.00 collectible remaining, not 30.00)
    const previewRefundSale = await checkoutReception(
      {
        branchId: 1,
        shiftId: 2,
        customerId: 1,
        clientRequestId: key("prev-part-refund"),
        paidAmount: "50.00",
        paymentMethod: "CASH",
        deferredDirect: true,
        paymentMode: "COD",
        regularSale: {
          amount: "100.00",
          lines: [{ variantId: 6, productUnitId: 6, quantity: "1" }],
        },
        serviceCharges: [{ description: "أجر معاينة بعد رد جزئي", amount: "100.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "50.00" }],
      },
      CASHIER,
    );
    const previewRefundInvId = previewRefundSale.regularSale!.invoiceId;
    const [previewCharge] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, previewRefundInvId));
    const [previewChargePay] = await db()
      .select()
      .from(fulfillmentChargePayments)
      .where(eq(fulfillmentChargePayments.chargeId, previewCharge!.id));
    await withTx(async (tx) => {
      await refundFulfillmentChargeInTx(
        tx,
        {
          id: previewCharge!.id,
          expectedVersion: previewCharge!.version,
          originalPaymentId: previewChargePay!.id,
          amount: "20.00",
          reason: "رد جزئي قبل معاينة الإرسال",
          tenderOverride: { method: "CASH", cashBucket: "DRAWER", shiftId: 2 },
          skipBranchCheck: true,
          skipDrawerOwnerCheck: true,
          clientRequestId: key("prev-chg-ref-20"),
        },
        MANAGER,
      );
    });
    const dispatchPreview = await previewWorkflowSource(
      {
        source: { kind: "invoice", id: previewRefundInvId },
        station: "dispatch",
        branchId: 1,
      },
      MANAGER,
    );
    expect(dispatchPreview.money.serviceCharges).toBe("50.00");

    // 5) Codex P1: COD paymentMode without delivery/codDispatchPending/receptionDeferredAuthorized rejects under router context
    await expect(
      createConfirmedPosSale(
        {
          branchId: 1,
          shiftId: 1,
          deviceId: DEVICE,
          sourceType: "POS",
          clientRequestId: key("cod-bypass-reject"),
          customerId: 1,
          paymentMode: "COD",
          enforceRouterCodContext: true,
          lines: [{ variantId: 6, productUnitId: 6, quantity: "1" }],
          payment: { method: "CASH", amount: "0.00" },
        },
        CASHIER,
      ),
    ).rejects.toThrow();

    // 6) Codex P2: cancelSale refunds unbound standalone approvedChargeAllocations (40 of 100) while preserving standalone APPROVED 100.00 charge
    const unboundStandalone = await createFulfillmentCharge(
      {
        branchId: 1,
        customerId: 1,
        category: "SERVICE",
        description: "أجر مستقل لإلغاء فاتورة جزئية",
        amount: "100.00",
        externalCost: "0.00",
        clientRequestId: key("unbound-cancel-src"),
      },
      MANAGER,
    );
    const approvedUnbound = await approveFulfillmentCharge(
      {
        id: unboundStandalone.id,
        expectedVersion: unboundStandalone.version,
        clientRequestId: key("appr-unbound-can"),
      },
      MANAGER,
    );
    const unboundCancelSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("sale-unbound-can"),
        customerId: 1,
        lines: [{ variantId: 6, productUnitId: 6, quantity: "1" }],
        payment: { method: "CASH", amount: "100.00" },
        approvedChargeAllocations: [
          {
            chargeId: approvedUnbound.id,
            expectedVersion: approvedUnbound.version,
            amount: "40.00",
          },
        ],
        chargePayments: [{ paymentIndex: 0, amount: "40.00" }],
      },
      CASHIER,
    );
    const [unboundBeforeCancel] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, approvedUnbound.id));
    expect(unboundBeforeCancel.invoiceId).toBeNull();
    const cancelUnboundRes = await cancelSale(
      {
        invoiceId: unboundCancelSale.invoiceId,
        refundPaymentMethod: "CASH",
        refundShiftId: 1,
        reason: "إلغاء مع رد المبلغ المدفوع على الأجر المستقل",
        clientRequestId: key("cancel-unbound-140"),
      },
      MANAGER,
    );
    expect(money(cancelUnboundRes.refundAmount).toFixed(2)).toBe("140.00");
    const [unboundAfterCancel] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, approvedUnbound.id));
    expect(unboundAfterCancel.status).toBe("APPROVED");
    expect(unboundAfterCancel.amount).toBe("100.00");
    expect(unboundAfterCancel.invoiceId).toBeNull();
    expect(unboundAfterCancel.paidAmount).toBe("40.00");
    expect(unboundAfterCancel.refundedAmount).toBe("40.00");
    expect(
      money(unboundAfterCancel.paidAmount).minus(unboundAfterCancel.refundedAmount).toFixed(2),
    ).toBe("0.00");

    // 7) Codex P2: shortfall-settled courier delivery (100 collected + 100 shortfall on 200 COD) allows correctSale cleanly
    const shortfallSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("shortfall-cod-sale"),
        customerId: 1,
        paymentMode: "COD",
        lines: [{ variantId: 6, productUnitId: 6, quantity: "1" }],
        serviceCharges: [{ description: "أجر تسليم بعجز", amount: "100.00" }],
        delivery: {
          partyId,
          assignedUserId: 3,
          fee: "2000",
          feeCollection: "COURIER",
          recipientName: "عميل عجز",
          recipientPhone: "07701234567",
          address: "بغداد",
        },
      },
      CASHIER,
    );
    const [shortfallCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, shortfallSale.invoiceId));
    for (const toStatus of ["ACCEPTED", "PICKED_UP", "OUT_FOR_DELIVERY"] as const) {
      await transitionConsignmentParcel(
        { consignmentId: shortfallCn!.id, toStatus, clientRequestId: key(`sf-${toStatus}`) },
        COURIER,
      );
    }
    await confirmConsignmentDelivery(
      {
        consignmentId: shortfallCn!.id,
        collectedAmount: "100.00",
        shortfallReason: "OTHER",
        clientRequestId: key("sf-deliver-100"),
      },
      COURIER,
    );
    const correctedShortfall = await correctSale(
      {
        originalInvoiceId: shortfallSale.invoiceId,
        customerId: 3,
        priorPaymentReceivedAmount: "100.00",
        lines: [{ variantId: 6, productUnitId: 6, quantity: "1", unitPriceOverride: "100.00" }],
        notes: "تصحيح بعد تسليم بعجز المندوب",
        clientRequestId: key("corr-shortfall-cod"),
      },
      MANAGER,
    );
    const [correctedShortfallInv] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, correctedShortfall.correctedInvoiceId));
    const [correctedShortfallCharge] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, correctedShortfall.correctedInvoiceId));
    const [reboundShortfallCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, correctedShortfall.correctedInvoiceId));
    expect(correctedShortfallInv.paidAmount).toBe("100.00");
    expect(correctedShortfallCharge.paidAmount).toBe("100.00");
    expect(reboundShortfallCn.codAmount).toBe("200.00");
    expect(reboundShortfallCn.status).toBe("DISPATCHED");
    expect(reboundShortfallCn.parcelStatus).toBe("DELIVERED");
    expect(reboundShortfallCn.moneyStatus).toBe("UNSETTLED");

    // 8) Codex P2: multi-invoice collectFulfillmentCharges sets shared receipt.invoiceId=null and cancelling A does not refund B's charge
    const multiInvA = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("multi-coll-a"),
        customerId: 1,
        paymentMode: "CREDIT",
        lines: [{ variantId: 6, productUnitId: 6, quantity: "1" }],
        serviceCharges: [{ description: "أجر فاتورة A", amount: "50.00" }],
      },
      CASHIER,
    );
    const multiInvB = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("multi-coll-b"),
        customerId: 1,
        paymentMode: "CREDIT",
        lines: [{ variantId: 6, productUnitId: 6, quantity: "1" }],
        serviceCharges: [{ description: "أجر فاتورة B", amount: "50.00" }],
      },
      CASHIER,
    );
    const [chargeA] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, multiInvA.invoiceId));
    const [chargeB] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.invoiceId, multiInvB.invoiceId));
    const multiCollect = await collectFulfillmentCharges(
      {
        branchId: 1,
        clientRequestId: key("collect-ab"),
        allocations: [
          { chargeId: chargeA!.id, expectedVersion: chargeA!.version, amount: "50.00" },
          { chargeId: chargeB!.id, expectedVersion: chargeB!.version, amount: "50.00" },
        ],
        amount: "100.00",
        tender: { method: "CASH", cashBucket: "DRAWER", shiftId: 1 },
      },
      CASHIER,
    );
    const [sharedReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, multiCollect.receiptId));
    expect(sharedReceipt.invoiceId).toBeNull();
    await cancelSale(
      {
        invoiceId: multiInvA.invoiceId,
        refundPaymentMethod: "CASH",
        refundShiftId: 1,
        reason: "إلغاء فاتورة A فقط دون المساس بفاتورة B",
        clientRequestId: key("cancel-multi-a"),
      },
      MANAGER,
    );
    const [chargeBAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, chargeB!.id));
    expect(chargeBAfter.paidAmount).toBe("50.00");
    expect(chargeBAfter.refundedAmount).toBe("0.00");
    expect(chargeBAfter.status).toBe("COMPLETED");

    // 9) Codex P2: unbound standalone allocation (40 of 100) transfers across correctSale -> cancelSale refunds 140.00 cleanly
    const unboundTransferChg = await createFulfillmentCharge(
      {
        branchId: 1,
        customerId: 1,
        category: "SERVICE",
        description: "أجر مستقل للتصحيح ثم الإلغاء",
        amount: "100.00",
        externalCost: "0.00",
        clientRequestId: key("unbound-corr-src"),
      },
      MANAGER,
    );
    const approvedUnboundTransfer = await approveFulfillmentCharge(
      {
        id: unboundTransferChg.id,
        expectedVersion: unboundTransferChg.version,
        clientRequestId: key("appr-unbound-corr"),
      },
      MANAGER,
    );
    const unboundCorrSrcSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 1,
        deviceId: DEVICE,
        sourceType: "POS",
        clientRequestId: key("sale-unbound-corr"),
        customerId: 1,
        lines: [{ variantId: 6, productUnitId: 6, quantity: "1" }],
        payment: { method: "CASH", amount: "100.00" },
        approvedChargeAllocations: [
          {
            chargeId: approvedUnboundTransfer.id,
            expectedVersion: approvedUnboundTransfer.version,
            amount: "40.00",
          },
        ],
        chargePayments: [{ paymentIndex: 0, amount: "40.00" }],
      },
      CASHIER,
    );
    const correctedUnboundSale = await correctSale(
      {
        originalInvoiceId: unboundCorrSrcSale.invoiceId,
        customerId: 1,
        lines: [{ variantId: 6, productUnitId: 6, quantity: "1", unitPriceOverride: "100.00" }],
        notes: "تصحيح فاتورة مع تخصيص أجر مستقل",
        clientRequestId: key("corr-unbound-alloc"),
      },
      MANAGER,
    );
    const cancelCorrectedUnbound = await cancelSale(
      {
        invoiceId: correctedUnboundSale.correctedInvoiceId,
        refundPaymentMethod: "CASH",
        refundShiftId: 1,
        reason: "إلغاء الفاتورة البديلة ورد الأجر المستقل",
        clientRequestId: key("can-corr-unbound"),
      },
      MANAGER,
    );
    expect(money(cancelCorrectedUnbound.refundAmount).toFixed(2)).toBe("140.00");
    const [unboundTransferAfter] = await db()
      .select()
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, approvedUnboundTransfer.id));
    expect(unboundTransferAfter.status).toBe("APPROVED");
    expect(unboundTransferAfter.amount).toBe("100.00");
    expect(unboundTransferAfter.invoiceId).toBeNull();
    expect(unboundTransferAfter.paidAmount).toBe("40.00");
    expect(unboundTransferAfter.refundedAmount).toBe("40.00");

    await assertAllJournalsBalanced();
  });
});
