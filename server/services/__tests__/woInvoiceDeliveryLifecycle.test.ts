import { and, desc, eq, inArray, like, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { appRouter } from "../../routers";
import type { TrpcContext } from "../../context";
import { getDb } from "../../db";
import { withTx } from "../tx";
import { money } from "../money";
import { CHART_ACCOUNTS } from "./helpers/operationalChartFixture";
import { createDeliveryParty } from "../deliveryService";
import { createWorkOrder } from "../workOrderService";
import { startWorkOrder, markWorkOrderReady } from "../workOrder/lifecycle";
import { deliverWorkOrder } from "../workOrder/deliver";
import { reverseWorkOrderDelivery } from "../workOrder/reverseDelivery";
import { cancelWorkOrder } from "../workOrder/cancel";
import {
  confirmExternalPaymentAttempt,
  createConfirmedPosSale,
  initiateExternalPaymentAttempt,
  type PosExternalPaymentChannel,
} from "../posExternalPayment";
import { createPrintSale } from "../printSaleService";
import { correctSale } from "../sale/correct";
import { returnSale } from "../returnService";
import { returnConsignment, refundHeldInvoiceFeeTx } from "../delivery/returns";
import { assertNoPendingHeldFeeRefundTx, prelockDeliveryFeeTenderTx, recordDeliveryFeeHeldInTx } from "../delivery/feeHeld";
import {
  loadExcessFeeSourceTx,
  previewExcessFeeRefund,
  requestExcessFeeRefund,
} from "../delivery/excessFeeRefund";
import { approveDeliveryPaymentRefund } from "../delivery/paymentRefunds";
import { reserveExternalRefundConfirmationTx } from "../externalRefundConfirmation";
import { previewWorkflowScan } from "../delivery/workflow/preview";
import { dispatchWorkflowBatch } from "../delivery/workflow/dispatch";
import { ROLE_TEMPLATES, SECTION_CASHIER_ROLES } from "@shared/permissions";

function db() {
  const d = getDb();
  if (!d) throw new Error("TEST_DATABASE_URL / database connection is required");
  return d;
}

let seq = 0;
const nextKey = (prefix = "DLV-LC") => `${prefix}-${Date.now()}-${++seq}`;
const DEVICE_ID = "POS-TERM-LC-1";

function callerForUser(user: {
  id: number;
  role: string;
  branchId: number | null;
  name: string;
  isOwner?: boolean;
  permissionsOverride?: Record<string, string> | null;
}) {
  const ctx: TrpcContext = {
    req: { headers: {}, ip: "127.0.0.1" } as unknown as TrpcContext["req"],
    res: { cookie() {}, clearCookie() {} } as unknown as TrpcContext["res"],
    sessionId: null,
    user: {
      id: user.id,
      openId: `user-${user.id}`,
      role: user.role,
      branchId: user.branchId,
      name: user.name,
      email: `u${user.id}@test.local`,
      isActive: true,
      isOwner: Boolean(user.isOwner),
      permissionsOverride: user.permissionsOverride ?? null,
      totpEnabledAt: new Date(),
    } as unknown as TrpcContext["user"],
  };
  return appRouter.createCaller(ctx);
}

const ownerActor = { userId: 1, branchId: 1, role: "admin", isOwner: true };
const receptionActor: { userId: number; branchId: number; role: string } = { userId: 2, branchId: 1, role: "cashier" };
const retailActor: { userId: number; branchId: number; role: string } = { userId: 3, branchId: 1, role: "cashier" };
const printActor: { userId: number; branchId: number; role: string } = { userId: 4, branchId: 1, role: "cashier" };

const receptionSpec = SECTION_CASHIER_ROLES.find((r) => r.key === "reception_clerk")!;
const retailSpec = SECTION_CASHIER_ROLES.find((r) => r.key === "retail_cashier")!;
const printSpec = SECTION_CASHIER_ROLES.find((r) => r.key === "print_cashier")!;

let partyId = 0;

beforeEach(async () => {
  const d = db();
  await d.insert(s.branches).values({
    id: 1,
    name: "الفرع الرئيسي",
    code: "MAIN",
    type: "MAIN",
  });

  await d.insert(s.accounts).values(
    CHART_ACCOUNTS.map((a) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      type: a.type,
      parentId: a.parentId,
      systemRole: a.systemRole,
      sortOrder: a.sortOrder,
    })),
  );
  await d.insert(s.doubleEntrySettings).values({ id: 1, mode: "SHADOW" });

  await d.insert(s.users).values([
    {
      id: 1,
      openId: "lc-owner",
      name: "المالك",
      role: "admin",
      isOwner: true,
      branchId: 1,
      loginMethod: "local",
    },
    {
      id: 2,
      openId: "lc-reception",
      name: "موظف الاستقبال",
      role: "cashier",
      branchId: 1,
      permissionsOverride: receptionSpec.permissions,
      loginMethod: "local",
    },
    {
      id: 3,
      openId: "lc-retail",
      name: "كاشير التجزئة",
      role: "cashier",
      branchId: 1,
      permissionsOverride: retailSpec.permissions,
      loginMethod: "local",
    },
    {
      id: 4,
      openId: "lc-print",
      name: "كاشير الطباعة",
      role: "cashier",
      branchId: 1,
      permissionsOverride: printSpec.permissions,
      loginMethod: "local",
    },
    {
      id: 5,
      openId: "lc-sales-rep",
      name: "مندوب المبيعات",
      role: "sales_rep",
      branchId: 1,
      permissionsOverride: ROLE_TEMPLATES.sales_rep,
      loginMethod: "local",
    },
    {
      id: 6,
      openId: "lc-courier",
      name: "مندوب التوصيل",
      role: "courier",
      branchId: 1,
      loginMethod: "local",
    },
  ]);

  await d.insert(s.customers).values({
    id: 1,
    name: "زينب عبد الكريم",
    phone: "+9647701234567",
    whatsapp: "+9647701234567",
    address: "بغداد - الكرادة",
    currentBalance: "0.00",
    creditLimit: "2000000.00",
  });

  await d.insert(s.products).values([
    { id: 1, name: "دفتر مخصص", productType: "STANDARD" },
    { id: 2, name: "طباعة كتاب ملون", productType: "PRINT_SERVICE", showInPrintPos: true },
  ]);
  await d.insert(s.productVariants).values([
    { id: 1, productId: 1, sku: "LC-BOOK-1", costPrice: "10000.00" },
    { id: 2, productId: 2, sku: "LC-PRINT-SVC", costPrice: "2000.00" },
  ]);
  await d.insert(s.productUnits).values([
    { id: 1, variantId: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true },
    { id: 2, variantId: 2, unitName: "نسخة", conversionFactor: "1", isBaseUnit: true },
  ]);
  await d.insert(s.productPrices).values([
    { productUnitId: 1, priceTier: "RETAIL", price: "30000.00" },
    { productUnitId: 2, priceTier: "RETAIL", price: "15000.00" },
  ]);
  await d.insert(s.branchStock).values([
    { variantId: 1, branchId: 1, quantity: 50 },
    { variantId: 2, branchId: 1, quantity: 50 },
  ]);

  await d.insert(s.shifts).values([
    {
      id: 1,
      branchId: 1,
      userId: 2,
      shiftType: "RECEPTION",
      openingBalance: "100000.00",
      status: "OPEN",
      openGuard: "1:2:RECEPTION",
    },
    {
      id: 2,
      branchId: 1,
      userId: 3,
      shiftType: "RETAIL",
      openingBalance: "100000.00",
      status: "OPEN",
      openGuard: "1:3:RETAIL",
    },
    {
      id: 3,
      branchId: 1,
      userId: 4,
      shiftType: "PRINT_SERVICES",
      openingBalance: "100000.00",
      status: "OPEN",
      openGuard: "1:4:PRINT_SERVICES",
    },
  ]);

  partyId = (
    await createDeliveryParty(
      {
        partyType: "INDIVIDUAL",
        name: "مندوب بغداد السريع",
        userId: 6,
        branchId: 1,
        defaultFee: "5000.00",
      },
      ownerActor,
    )
  ).id;
});

async function confirmCardProof(
  amount: string,
  channel: PosExternalPaymentChannel = "SALES_COLLECTION",
  actor = receptionActor,
) {
  const init = await initiateExternalPaymentAttempt(
    {
      branchId: 1,
      channel,
      method: "CARD",
      amount,
      reference: nextKey("CARD-REF"),
      requestId: nextKey("CARD-REQ"),
      deviceId: DEVICE_ID,
    },
    actor,
  );
  await confirmExternalPaymentAttempt(
    {
      attemptId: init.attemptId,
      branchId: 1,
      channel,
      deviceId: DEVICE_ID,
    },
    actor,
  );
  return init.attemptId;
}

async function drawerNetForShift(shiftId: number): Promise<string> {
  const [row] = await db()
    .select({
      net: sql<string>`COALESCE(SUM(CASE WHEN ${s.receipts.direction} = 'IN' THEN ${s.receipts.amount} ELSE -${s.receipts.amount} END), 0.00)`,
    })
    .from(s.receipts)
    .where(
      and(
        eq(s.receipts.shiftId, shiftId),
        eq(s.receipts.cashBucket, "DRAWER"),
        eq(s.receipts.paymentMethod, "CASH"),
        eq(s.receipts.status, "COMPLETED"),
      ),
    );
  return money(row?.net ?? "0").toFixed(2);
}

describe("1. Work Order Delivery Switching, Fee Payment, Sibling Guard & Cleanup", () => {
  it("switches IN_PROGRESS/READY pickup WO to DELIVERY with atomic CASH & CARD fee payment and replays idempotently", async () => {
    const receptionCaller = callerForUser({
      id: 2,
      role: "cashier",
      branchId: 1,
      name: "موظف الاستقبال",
      permissionsOverride: receptionSpec.permissions,
    });

    // CASH flow on IN_PROGRESS WO
    const woCash = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "بطاقات دعوة",
        salePrice: "40000.00",
        deposit: "40000.00",
        paymentMethod: "CASH",
        hasDelivery: false,
        shiftId: 1,
        clientRequestId: nextKey("WO-CASH"),
      },
      receptionActor,
    );
    await startWorkOrder(woCash.workOrderId, receptionActor);

    const reqIdCash = nextKey("SET-DEL-CASH");
    const cashSwitch = await receptionCaller.workOrders.setDeliveryMethod({
      workOrderId: woCash.workOrderId,
      hasDelivery: true,
      deliveryAddress: "الكرادة داخل - شارع 62",
      deliveryPhone: "07701234567",
      governorate: "baghdad",
      deliveryCost: "5000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: {
        method: "CASH",
        shiftId: 1,
      },
      clientRequestId: reqIdCash,
    });
    expect(cashSwitch.collectedFee).toBe("5000.00");
    expect(cashSwitch.feeReceiptId).toBeGreaterThan(0);

    const woCashReceipts = await db()
      .select()
      .from(s.receipts)
      .where(
        and(
          eq(s.receipts.workOrderId, woCash.workOrderId),
          eq(s.receipts.referenceNumber, `DLV-FEE-WO-${woCash.workOrderId}`),
        ),
      );
    expect(woCashReceipts).toHaveLength(1);
    expect(woCashReceipts[0]).toMatchObject({
      direction: "IN",
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 1,
      amount: "5000.00",
    });

    const woCashLedger = await db()
      .select()
      .from(s.accountingEntries)
      .where(eq(s.accountingEntries.receiptId, woCashReceipts[0]!.id));
    expect(woCashLedger).toHaveLength(1);
    expect(woCashLedger[0]!.entryType).toBe("DELIVERY_FEE_HELD");
    expect(woCashLedger[0]!.dedupeKey).toBe(`DELIVERY_FEE_HELD:WO:${woCash.workOrderId}`);

    // Idempotent replay with same clientRequestId must not duplicate receipt or ledger
    const replayCash = await receptionCaller.workOrders.setDeliveryMethod({
      workOrderId: woCash.workOrderId,
      hasDelivery: true,
      deliveryAddress: "الكرادة داخل - شارع 62",
      deliveryPhone: "07701234567",
      governorate: "baghdad",
      deliveryCost: "5000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: {
        method: "CASH",
        shiftId: 1,
      },
      clientRequestId: reqIdCash,
    });
    expect(replayCash.feeReceiptId).toBe(cashSwitch.feeReceiptId);
    expect(
      await db()
        .select()
        .from(s.receipts)
        .where(eq(s.receipts.referenceNumber, `DLV-FEE-WO-${woCash.workOrderId}`)),
    ).toHaveLength(1);

    // CARD flow on READY WO
    const woCard = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "فولدرات شركة",
        salePrice: "60000.00",
        deposit: "60000.00",
        paymentMethod: "CASH",
        hasDelivery: false,
        shiftId: 1,
        clientRequestId: nextKey("WO-CARD"),
      },
      receptionActor,
    );
    await startWorkOrder(woCard.workOrderId, receptionActor);
    await markWorkOrderReady(woCard.workOrderId, receptionActor);

    const drawerBeforeCard = await drawerNetForShift(1);
    const cardAttemptId = await confirmCardProof("7000.00", "SALES_COLLECTION", receptionActor);
    const cardSwitch = await receptionCaller.workOrders.setDeliveryMethod({
      workOrderId: woCard.workOrderId,
      hasDelivery: true,
      deliveryAddress: "المنصور - شارع 14 رمضان",
      deliveryPhone: "07709998877",
      governorate: "baghdad",
      deliveryCost: "7000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: {
        method: "CARD",
        externalPaymentAttemptId: cardAttemptId,
        externalPaymentDeviceId: DEVICE_ID,
        channel: "SALES_COLLECTION",
      },
      clientRequestId: nextKey("SET-DEL-CARD"),
    });
    expect(cardSwitch.collectedFee).toBe("7000.00");
    expect(await drawerNetForShift(1)).toBe(drawerBeforeCard);

    const [cardFeeReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, cardSwitch.feeReceiptId!));
    expect(cardFeeReceipt).toMatchObject({
      paymentMethod: "CARD",
      cashBucket: null,
      amount: "7000.00",
      referenceNumber: `DLV-FEE-WO-${woCard.workOrderId}`,
    });
    const [consumedAttempt] = await db()
      .select()
      .from(s.externalPaymentAttempts)
      .where(eq(s.externalPaymentAttempts.id, cardAttemptId));
    expect(consumedAttempt!.consumedAt).not.toBeNull();
  });

  it("enforces multi-open-shift selection and sibling basket single-leader fee collection", async () => {
    const receptionCaller = callerForUser({
      id: 2,
      role: "cashier",
      branchId: 1,
      name: "موظف الاستقبال",
      permissionsOverride: receptionSpec.permissions,
    });

    // Multi-open-shift validation: 3 open shifts exist in branch 1 -> cashier without open shift fails, another user's shiftId rejects FORBIDDEN, nonexistent shiftId rejects NOT_FOUND, explicit own shiftId=1 succeeds
    const shiftlessCashierCaller = callerForUser({
      id: 7,
      role: "cashier",
      branchId: 1,
      name: "كاشير بلا وردية",
      permissionsOverride: receptionSpec.permissions,
    });
    await db().insert(s.users).values({
      id: 7,
      openId: "lc-shiftless",
      name: "كاشير بلا وردية",
      role: "cashier",
      branchId: 1,
      loginMethod: "local",
    });
    const woShift = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "بوستر عرض",
        salePrice: "25000.00",
        hasDelivery: false,
        shiftId: 1,
        clientRequestId: nextKey("WO-SHIFT"),
      },
      receptionActor,
    );

    await expect(
      shiftlessCashierCaller.workOrders.setDeliveryMethod({
        workOrderId: woShift.workOrderId,
        hasDelivery: true,
        deliveryAddress: "الجادرية",
        deliveryCost: "4000.00",
        deliveryFeeCollection: "COUNTER",
        deliveryFeeTender: { method: "CASH" },
        clientRequestId: nextKey("NO-SHIFT"),
      }),
    ).rejects.toThrow();

    await expect(
      receptionCaller.workOrders.setDeliveryMethod({
        workOrderId: woShift.workOrderId,
        hasDelivery: true,
        deliveryAddress: "الجادرية",
        deliveryCost: "4000.00",
        deliveryFeeCollection: "COUNTER",
        deliveryFeeTender: { method: "CASH", shiftId: 2 },
        clientRequestId: nextKey("OTHER-USER-SHIFT"),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      receptionCaller.workOrders.setDeliveryMethod({
        workOrderId: woShift.workOrderId,
        hasDelivery: true,
        deliveryAddress: "الجادرية",
        deliveryCost: "4000.00",
        deliveryFeeCollection: "COUNTER",
        deliveryFeeTender: { method: "CASH", shiftId: 9999 },
        clientRequestId: nextKey("BAD-SHIFT"),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const chosenShiftRes = await receptionCaller.workOrders.setDeliveryMethod({
      workOrderId: woShift.workOrderId,
      hasDelivery: true,
      deliveryAddress: "الجادرية",
      deliveryCost: "4000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 1 },
      clientRequestId: nextKey("GOOD-SHIFT"),
    });
    const [feeOnShift1] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, chosenShiftRes.feeReceiptId!));
    expect(feeOnShift1!.shiftId).toBe(1);

    // Sibling basket single-leader rule: two WOs sharing a reception draft collect COUNTER fee once only
    const [draft] = await db()
      .insert(s.receptionDrafts)
      .values({
        branchId: 1,
        draftNumber: nextKey("DFT"),
        commitRequestId: nextKey("CMT"),
        customerId: 1,
        createdBy: 2,
        status: "COMMITTED",
      });
    const draftId = Number((draft as unknown as { insertId: number }).insertId);
    const sharedCode = nextKey("RCP-SIB");
    const sib1 = await createWorkOrder(
      {
        branchId: 1,
        draftId,
        orderNumber: `${sharedCode}-1`,
        siblingIndex: 1,
        customerId: 1,
        title: "شقيق أول",
        salePrice: "20000.00",
        hasDelivery: false,
        shiftId: 1,
        clientRequestId: nextKey("SIB1"),
      },
      receptionActor,
    );
    const sib2 = await createWorkOrder(
      {
        branchId: 1,
        draftId,
        orderNumber: `${sharedCode}-2`,
        siblingIndex: 2,
        customerId: 1,
        title: "شقيق ثانٍ",
        salePrice: "20000.00",
        hasDelivery: false,
        shiftId: 1,
        clientRequestId: nextKey("SIB2"),
      },
      receptionActor,
    );

    const sib1Res = await receptionCaller.workOrders.setDeliveryMethod({
      workOrderId: sib1.workOrderId,
      hasDelivery: true,
      deliveryAddress: "حي الجامعة",
      deliveryCost: "5000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 1 },
      clientRequestId: nextKey("SIB1-DEL"),
    });
    expect(sib1Res.collectedFee).toBe("5000.00");

    // Switching sibling 2 with the same fee must NOT collect a second DLV-FEE-WO-* receipt
    await expect(
      receptionCaller.workOrders.setDeliveryMethod({
        workOrderId: sib2.workOrderId,
        hasDelivery: true,
        deliveryAddress: "حي الجامعة",
        deliveryCost: "5000.00",
        deliveryFeeCollection: "COUNTER",
        deliveryFeeTender: { method: "CASH", shiftId: 1 },
        clientRequestId: nextKey("SIB2-DEL"),
      }),
    ).rejects.toThrow(/أمانة الأجرة محصّلة مسبقاً|DLV-FEE|شقيق|مرة واحدة|محصلة/);

    const totalSiblingFeeReceipts = await db()
      .select()
      .from(s.receipts)
      .where(
        inArray(s.receipts.referenceNumber, [
          `DLV-FEE-WO-${sib1.workOrderId}`,
          `DLV-FEE-WO-${sib2.workOrderId}`,
        ]),
      );
    expect(totalSiblingFeeReceipts).toHaveLength(1);
  });

  it("refunds held WO fee on deliver(convertToDirectPickup), cleans both WO and INV fees on reverseDelivery(reopen:false), and dedupes repeated refunds", async () => {
    const receptionCaller = callerForUser({
      id: 2,
      role: "cashier",
      branchId: 1,
      name: "موظف الاستقبال",
      permissionsOverride: receptionSpec.permissions,
    });

    // 1. deliverWorkOrder with convertToDirectPickup: true refunds DLV-FEE-WO-*
    const woConvert = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "بروشور A4",
        salePrice: "35000.00",
        deposit: "35000.00",
        paymentMethod: "CASH",
        hasDelivery: true,
        deliveryAddress: "الأعظمية",
        deliveryPhone: "07701234567",
        deliveryCost: "5000.00",
        deliveryFeeCollection: "COUNTER",
        shiftId: 1,
        clientRequestId: nextKey("WO-CONV"),
      },
      receptionActor,
    );
    await startWorkOrder(woConvert.workOrderId, receptionActor);
    await markWorkOrderReady(woConvert.workOrderId, receptionActor);

    const deliveredConv = await deliverWorkOrder(
      {
        workOrderId: woConvert.workOrderId,
        convertToDirectPickup: true,
        confirmFeeRefund: true,
        refundShiftId: 1,
        clientRequestId: nextKey("DELIV-CONV"),
      },
      receptionActor,
    );
    expect(deliveredConv.status).toBe("PAID");
    const [woConvAfter] = await db()
      .select()
      .from(s.workOrders)
      .where(eq(s.workOrders.id, woConvert.workOrderId));
    expect(woConvAfter!.status).toBe("DELIVERED");
    expect(woConvAfter!.hasDelivery).toBe(false);
    const convFeeRows = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.referenceNumber, `DLV-FEE-WO-${woConvert.workOrderId}`));
    const convNet = convFeeRows.reduce(
      (sum, r) => (r.direction === "IN" ? sum + Number(r.amount) : sum - Number(r.amount)),
      0,
    );
    expect(convNet).toBe(0);

    // 2. reverseWorkOrderDelivery(reopen: false) on a DELIVERED WO that had BOTH WO + INV held fees cleans BOTH
    const woBothPickup = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "كتالوج مطبوع",
        salePrice: "50000.00",
        deposit: "50000.00",
        paymentMethod: "CASH",
        hasDelivery: false,
        shiftId: 1,
        clientRequestId: nextKey("WO-BOTH-P"),
      },
      receptionActor,
    );
    await startWorkOrder(woBothPickup.workOrderId, receptionActor);
    await markWorkOrderReady(woBothPickup.workOrderId, receptionActor);
    const delBoth = await deliverWorkOrder(
      {
        workOrderId: woBothPickup.workOrderId,
        clientRequestId: nextKey("DELIV-BOTH"),
      },
      receptionActor,
    );

    await withTx(async (tx) => {
      await recordDeliveryFeeHeldInTx(tx, {
        branchId: 1,
        shiftId: 1,
        workOrderId: woBothPickup.workOrderId,
        amount: money("3000.00"),
        actorUserId: 2,
        actorRole: "cashier",
        tender: { method: "CASH", shiftId: 1 },
        description: "أمانة توصيل أمر الشغل",
      });
    });
    await receptionCaller.sales.switchDeliveryMethod({
      invoiceId: delBoth.invoiceId,
      hasDelivery: true,
      deliveryAddress: "البياع",
      deliveryPhone: "07701234567",
      deliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 1 },
      clientRequestId: nextKey("SW-BOTH"),
    });

    const [woBothRow] = await db()
      .select()
      .from(s.workOrders)
      .where(eq(s.workOrders.id, woBothPickup.workOrderId));
    const { getWorkOrderReverseDeliveryPreflight } = await import("../workOrder/reverseDelivery");
    const preflightBoth = await getWorkOrderReverseDeliveryPreflight(
      woBothPickup.workOrderId,
      ownerActor,
    );
    const revReq = await receptionCaller.workOrders.requestControl({
      requestType: "REVERSE_DELIVERY",
      requestKey: nextKey("REV-REQ"),
      workOrderId: woBothPickup.workOrderId,
      baseVersion: woBothRow!.version,
      reason: "إلغاء شامل وتصفية الأمانتين",
      payload: {
        expectedVersion: woBothRow!.version,
        reopen: false,
        refundRail: "DRAWER",
        refundShiftId: 1,
        refundSources: preflightBoth.refundSources.map((p) => ({
          sourceReceiptId: p.sourceReceiptId,
          amount: p.amount,
          collectedMethod: p.collectedMethod as "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET" | "TELECOM",
          refundMethod: p.refundMethod as "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET",
          counterRole: p.counterRole,
        })),
      },
    });
    const ownerCallerForRev = callerForUser({
      id: 1,
      role: "admin",
      branchId: 1,
      name: "المالك",
      isOwner: true,
    });
    await ownerCallerForRev.workOrders.approveControl({
      id: revReq.id,
      note: "اعتماد عكس وتصفية الأمانتين",
    });

    const remainingBothFees = await db()
      .select({
        ref: s.receipts.referenceNumber,
        dir: s.receipts.direction,
        amt: s.receipts.amount,
      })
      .from(s.receipts)
      .where(
        inArray(s.receipts.referenceNumber, [
          `DLV-FEE-WO-${woBothPickup.workOrderId}`,
          `DLV-FEE-INV-${delBoth.invoiceId}`,
        ]),
      );
    const netAllFees = remainingBothFees.reduce(
      (sum, r) => (r.dir === "IN" ? sum + Number(r.amt) : sum - Number(r.amt)),
      0,
    );
    expect(netAllFees).toBe(0);

    // 3. Repeated refund :R:${refundReceiptId} dedupe safety in cancelWorkOrder
    const woRepeat = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "لاصق تغليف",
        salePrice: "30000.00",
        hasDelivery: true,
        deliveryAddress: "زيونة",
        deliveryCost: "4000.00",
        deliveryFeeCollection: "COUNTER",
        shiftId: 1,
        clientRequestId: nextKey("WO-REP"),
      },
      receptionActor,
    );
    // Partial refund via switchDeliveryMethod (4000 -> 2000) writes first DELIVERY_FEE_HELD_REFUND:WO:${id}
    await receptionCaller.workOrders.setDeliveryMethod({
      workOrderId: woRepeat.workOrderId,
      hasDelivery: true,
      deliveryAddress: "زيونة",
      deliveryCost: "2000.00",
      deliveryFeeCollection: "COUNTER",
      confirmFeeRefund: true,
      refundShiftId: 1,
      clientRequestId: nextKey("PART-REF"),
    });
    const [woRepeatRow] = await db()
      .select()
      .from(s.workOrders)
      .where(eq(s.workOrders.id, woRepeat.workOrderId));
    // Cancel via requestControl + approveControl refunds the remaining 2000 without uq_ae_dedupe collision
    const cancelReq = await receptionCaller.workOrders.requestControl({
      requestType: "CANCEL",
      requestKey: nextKey("CANCEL-REQ"),
      workOrderId: woRepeat.workOrderId,
      baseVersion: woRepeatRow!.version,
      reason: "إلغاء أمر الشغل بعد رد جزئي",
      payload: {
        refundShiftId: 1,
        refundRail: "DRAWER",
      },
    });
    await ownerCallerForRev.workOrders.approveControl({
      id: cancelReq.id,
      note: "اعتماد إلغاء أمر الشغل ورد باقي الأمانة",
    });
    const refundLedgerKeys = await db()
      .select({ dedupeKey: s.accountingEntries.dedupeKey })
      .from(s.accountingEntries)
      .where(
        like(
          s.accountingEntries.dedupeKey,
          `DELIVERY_FEE_HELD_REFUND:WO:${woRepeat.workOrderId}%`,
        ),
      );
    expect(refundLedgerKeys.length).toBeGreaterThanOrEqual(2);
    expect(refundLedgerKeys.some((k) => k.dedupeKey?.includes(":R:"))).toBe(true);
  });

  it("handles non-cash reverseDelivery single PENDING OUT refund, mixed CASH+CARD WO fee cancel split, and invoiced WO DLV-FEE-INV cleanup on pickup switch/deliver", async () => {
    const receptionCaller = callerForUser({
      id: 2,
      role: "cashier",
      branchId: 1,
      name: "موظف الاستقبال",
      permissionsOverride: receptionSpec.permissions,
    });
    const ownerCaller = callerForUser({
      id: 1,
      role: "admin",
      branchId: 1,
      name: "المالك",
      isOwner: true,
    });

    // 1. reverseDelivery(reopen: false) with non-cash CARD DLV-FEE-WO-* creates only ONE PENDING OUT refund
    const woCardRev = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "ألبوم بطاقة",
        salePrice: "40000.00",
        deposit: "40000.00",
        paymentMethod: "CASH",
        hasDelivery: false,
        shiftId: 1,
        clientRequestId: nextKey("WO-CARD-REV"),
      },
      receptionActor,
    );
    await startWorkOrder(woCardRev.workOrderId, receptionActor);
    await markWorkOrderReady(woCardRev.workOrderId, receptionActor);
    await deliverWorkOrder(
      { workOrderId: woCardRev.workOrderId, clientRequestId: nextKey("DELIV-CARD-REV") },
      receptionActor,
    );
    const cardOnlyAttempt = await confirmCardProof("5000.00", "SALES_COLLECTION", receptionActor);
    await withTx(async (tx) => {
      const prelocked = await prelockDeliveryFeeTenderTx(tx, {
        branchId: 1,
        amount: money("5000.00"),
        tender: {
          method: "CARD",
          externalPaymentAttemptId: cardOnlyAttempt,
          externalPaymentDeviceId: DEVICE_ID,
          channel: "SALES_COLLECTION",
        },
        actor: receptionActor,
      });
      await recordDeliveryFeeHeldInTx(tx, {
        branchId: 1,
        shiftId: null,
        workOrderId: woCardRev.workOrderId,
        amount: money("5000.00"),
        actorUserId: 2,
        actorRole: "cashier",
        prelockedTender: prelocked,
        description: "أمانة بطاقة لأمر الشغل",
      });
    });

    const [woCardRevRow] = await db()
      .select()
      .from(s.workOrders)
      .where(eq(s.workOrders.id, woCardRev.workOrderId));
    const { getWorkOrderReverseDeliveryPreflight } = await import("../workOrder/reverseDelivery");
    const cardPreflight = await getWorkOrderReverseDeliveryPreflight(
      woCardRev.workOrderId,
      ownerActor,
    );
    const revCardReq = await receptionCaller.workOrders.requestControl({
      requestType: "REVERSE_DELIVERY",
      requestKey: nextKey("REV-CARD-REQ"),
      workOrderId: woCardRev.workOrderId,
      baseVersion: woCardRevRow!.version,
      reason: "عكس أمر شغل بأمانة بطاقة غير نقدية",
      payload: {
        expectedVersion: woCardRevRow!.version,
        reopen: false,
        refundRail: "DRAWER",
        refundShiftId: 1,
        refundSources: cardPreflight.refundSources.map((p) => ({
          sourceReceiptId: p.sourceReceiptId,
          amount: p.amount,
          collectedMethod: p.collectedMethod as "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET" | "TELECOM",
          refundMethod: p.refundMethod as "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET",
          counterRole: p.counterRole,
        })),
      },
    });
    await ownerCaller.workOrders.approveControl({
      id: revCardReq.id,
      note: "اعتماد عكس بأمانة بطاقة",
    });

    const cardOutReceipts = await db()
      .select()
      .from(s.receipts)
      .where(
        and(
          eq(s.receipts.referenceNumber, `DLV-FEE-WO-${woCardRev.workOrderId}`),
          eq(s.receipts.direction, "OUT"),
        ),
      );
    expect(cardOutReceipts).toHaveLength(1);
    expect(cardOutReceipts[0]).toMatchObject({
      status: "PENDING",
      paymentMethod: "CARD",
      amount: "5000.00",
    });

    // 2. Multi-receipt mixed-method (CASH + CARD) DLV-FEE-WO-* split and refund cleanly across rails on cancel
    const woMixed = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "طلب أمانة مختلطة",
        salePrice: "30000.00",
        hasDelivery: true,
        deliveryAddress: "الجادرية",
        deliveryPhone: "07701234567",
        deliveryCost: "3000.00",
        deliveryFeeCollection: "COUNTER",
        shiftId: 1,
        clientRequestId: nextKey("WO-MIXED"),
      },
      receptionActor,
    );
    const cardTopupMixed = await confirmCardProof("2000.00", "SALES_COLLECTION", receptionActor);
    await receptionCaller.workOrders.setDeliveryMethod({
      workOrderId: woMixed.workOrderId,
      hasDelivery: true,
      deliveryAddress: "الجادرية",
      deliveryPhone: "07701234567",
      deliveryCost: "5000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: {
        method: "CARD",
        externalPaymentAttemptId: cardTopupMixed,
        externalPaymentDeviceId: DEVICE_ID,
        channel: "SALES_COLLECTION",
      },
      clientRequestId: nextKey("MIXED-TOPUP"),
    });
    const [woMixedRow] = await db()
      .select()
      .from(s.workOrders)
      .where(eq(s.workOrders.id, woMixed.workOrderId));
    const cancelMixedReq = await receptionCaller.workOrders.requestControl({
      requestType: "CANCEL",
      requestKey: nextKey("CANCEL-MIXED"),
      workOrderId: woMixed.workOrderId,
      baseVersion: woMixedRow!.version,
      reason: "إلغاء أمر شغل بأمانة مختلطة نقد وبطاقة",
      payload: {
        refundShiftId: 1,
        refundRail: "DRAWER",
      },
    });
    await ownerCaller.workOrders.approveControl({
      id: cancelMixedReq.id,
      note: "اعتماد إلغاء المختلط",
    });

    const mixedOutReceipts = await db()
      .select()
      .from(s.receipts)
      .where(
        and(
          eq(s.receipts.referenceNumber, `DLV-FEE-WO-${woMixed.workOrderId}`),
          eq(s.receipts.direction, "OUT"),
        ),
      );
    expect(mixedOutReceipts).toHaveLength(2);
    expect(
      mixedOutReceipts.find((r) => r.paymentMethod === "CASH" && r.status === "COMPLETED")?.amount,
    ).toBe("3000.00");
    expect(
      mixedOutReceipts.find((r) => r.paymentMethod === "CARD" && r.status === "PENDING")?.amount,
    ).toBe("2000.00");

    // 3. Invoiced WO switching to pickup (fulfillment.ts) and delivering (deliver.ts convertToDirectPickup) with DLV-FEE-INV-* held fee refunds DLV-FEE-INV-* without orphaning
    const woInvPickup = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "بروشور فاتورة مرتجعة",
        salePrice: "45000.00",
        deposit: "45000.00",
        paymentMethod: "CASH",
        hasDelivery: true,
        deliveryAddress: "الكرادة",
        deliveryPhone: "07701234567",
        deliveryCost: "5000.00",
        deliveryFeeCollection: "COURIER",
        shiftId: 1,
        clientRequestId: nextKey("WO-INV-SW"),
      },
      receptionActor,
    );
    await startWorkOrder(woInvPickup.workOrderId, receptionActor);
    await markWorkOrderReady(woInvPickup.workOrderId, receptionActor);
    // Dispatch via courier -> creates invoice; collect COUNTER fee on invoice -> cancel assignment -> WO is back to READY with invoiceId & DLV-FEE-INV-*
    const dispInvWo = await receptionCaller.delivery.dispatch({
      workOrderId: woInvPickup.workOrderId,
      partyId,
      assignedUserId: 6,
      deliveryFee: "5000.00",
      feeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 1 },
      recipientName: "زينب عبد الكريم",
      recipientPhone: "07701234567",
      deliveryAddress: "الكرادة",
      clientRequestId: nextKey("DISP-WO-INV"),
    });
    await receptionCaller.delivery.cancelAssignment({
      consignmentId: dispInvWo.consignmentId,
      reason: "إلغاء الإسناد لتحويل الزبون لاستلام مباشر",
      physicalHeldConfirmed: true,
      heldFeeDisposition: "KEEP_FOR_REDISPATCH",
      clientRequestId: nextKey("CANCEL-ASN-WO"),
    });

    const [woAfterCancelAsn] = await db()
      .select()
      .from(s.workOrders)
      .where(eq(s.workOrders.id, woInvPickup.workOrderId));
    expect(woAfterCancelAsn!.invoiceId).not.toBeNull();
    // Switch invoiced WO back to direct pickup -> must refund DLV-FEE-INV-* cleanly
    const swPickupRes = await receptionCaller.workOrders.setDeliveryMethod({
      workOrderId: woInvPickup.workOrderId,
      hasDelivery: false,
      confirmFeeRefund: true,
      refundShiftId: 1,
      clientRequestId: nextKey("SW-WO-INV-PICKUP"),
    });
    expect(swPickupRes.refundedFee).toBe("5000.00");

    const invFeeAfterSwitch = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.referenceNumber, `DLV-FEE-INV-${woAfterCancelAsn!.invoiceId}`));
    const invFeeNetAfterSwitch = invFeeAfterSwitch.reduce(
      (sum, r) => (r.direction === "IN" ? sum + Number(r.amount) : sum - Number(r.amount)),
      0,
    );
    expect(invFeeNetAfterSwitch).toBe(0);

    // Also test deliverWorkOrder(convertToDirectPickup: true) when invoiced READY WO has DLV-FEE-INV-* held fee
    const woInvDeliver = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "بوستر استلام نهائي",
        salePrice: "40000.00",
        deposit: "40000.00",
        paymentMethod: "CASH",
        hasDelivery: true,
        deliveryAddress: "المنصور",
        deliveryPhone: "07701234567",
        deliveryCost: "5000.00",
        deliveryFeeCollection: "COURIER",
        shiftId: 1,
        clientRequestId: nextKey("WO-INV-DELIV"),
      },
      receptionActor,
    );
    await startWorkOrder(woInvDeliver.workOrderId, receptionActor);
    await markWorkOrderReady(woInvDeliver.workOrderId, receptionActor);
    const dispInvWo2 = await receptionCaller.delivery.dispatch({
      workOrderId: woInvDeliver.workOrderId,
      partyId,
      assignedUserId: 6,
      deliveryFee: "5000.00",
      feeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 1 },
      recipientName: "زينب عبد الكريم",
      recipientPhone: "07701234567",
      deliveryAddress: "المنصور",
      clientRequestId: nextKey("DISP-WO-INV2"),
    });
    await receptionCaller.delivery.cancelAssignment({
      consignmentId: dispInvWo2.consignmentId,
      reason: "العميل سيستلم مباشرة من المحل",
      physicalHeldConfirmed: true,
      heldFeeDisposition: "KEEP_FOR_REDISPATCH",
      clientRequestId: nextKey("CANCEL-ASN-WO2"),
    });
    const [woDeliverRow] = await db()
      .select()
      .from(s.workOrders)
      .where(eq(s.workOrders.id, woInvDeliver.workOrderId));

    await deliverWorkOrder(
      {
        workOrderId: woInvDeliver.workOrderId,
        convertToDirectPickup: true,
        confirmFeeRefund: true,
        refundShiftId: 1,
        clientRequestId: nextKey("DELIV-CONVERT-INV"),
      },
      receptionActor,
    );
    const invFeeAfterDeliver = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.referenceNumber, `DLV-FEE-INV-${woDeliverRow!.invoiceId}`));
    const invFeeNetAfterDeliver = invFeeAfterDeliver.reduce(
      (sum, r) => (r.direction === "IN" ? sum + Number(r.amount) : sum - Number(r.amount)),
      0,
    );
    expect(invFeeNetAfterDeliver).toBe(0);
  });
});

describe("2. Invoice Delivery Switching, Reissue, Return, Inline Dispatch & Workflow", () => {
  it("switches PAID pickup invoice to DELIVERY + CASH/CARD, lists in readyForDispatch, tops up with :R: dedupe, and reverts cleanly", async () => {
    const retailCaller = callerForUser({
      id: 3,
      role: "cashier",
      branchId: 1,
      name: "كاشير التجزئة",
      permissionsOverride: retailSpec.permissions,
    });

    const sale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 2,
        deviceId: DEVICE_ID,
        sourceType: "POS",
        customerId: 1,
        clientRequestId: nextKey("POS-PAID"),
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "30000.00" },
      },
      retailActor,
    );

    const switched = await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: true,
      deliveryAddress: "الدورة - أبو دشير",
      deliveryPhone: "07701234567",
      governorate: "baghdad",
      deliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 2 },
      clientRequestId: nextKey("INV-SW-CASH"),
    });
    expect(switched.hasDelivery).toBe(true);
    expect(switched.collectedFee).toBe("5000.00");

    // Invoice totals/paidAmount/status stay intact
    const [invAfterSwitch] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, sale.invoiceId));
    expect(invAfterSwitch).toMatchObject({
      status: "PAID",
      total: "30000.00",
      paidAmount: "30000.00",
      hasDelivery: true,
      plannedDeliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
    });

    // Appears in readyForDispatch, countReadyForDispatch, sales.list, and sales.listPage
    const salesList = await retailCaller.sales.list({ limit: 10 });
    expect(salesList.some((r) => r.id === sale.invoiceId)).toBe(true);
    const salesPage = await retailCaller.sales.listPage({ limit: 10 });
    expect(salesPage.rows.some((r) => r.id === sale.invoiceId)).toBe(true);
    const readyList = await retailCaller.delivery.readyForDispatch();
    const readyCount = await retailCaller.delivery.readyForDispatchCount();
    expect(readyList.some((row) => row.sourceType === "INVOICE" && row.id === sale.invoiceId)).toBe(true);
    expect(readyCount).toBeGreaterThanOrEqual(1);

    // Top-up fee via CARD (5000 -> 8000 = +3000 delta) exercises :R:${receiptId} dedupe safety
    const topupAttemptId = await confirmCardProof("3000.00", "SALES_COLLECTION", retailActor);
    const toppedUp = await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: true,
      deliveryAddress: "الدورة - أبو دشير",
      deliveryPhone: "07701234567",
      governorate: "baghdad",
      deliveryFee: "8000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: {
        method: "CARD",
        externalPaymentAttemptId: topupAttemptId,
        externalPaymentDeviceId: DEVICE_ID,
        channel: "SALES_COLLECTION",
      },
      clientRequestId: nextKey("INV-TOPUP"),
    });
    expect(toppedUp.collectedFee).toBe("3000.00");
    expect(toppedUp.heldDeliveryFee).toBe("8000.00");

    const invHeldEntries = await db()
      .select({ dedupeKey: s.accountingEntries.dedupeKey })
      .from(s.accountingEntries)
      .where(
        like(
          s.accountingEntries.dedupeKey,
          `DELIVERY_FEE_HELD:INV:${sale.invoiceId}%`,
        ),
      );
    expect(invHeldEntries).toHaveLength(2);
    expect(invHeldEntries.some((e) => e.dedupeKey?.includes(":R:"))).toBe(true);

    // Revert back to direct pickup with confirmFeeRefund: true refunds net 8000 cleanly (CASH 5000 + CARD 3000 -> CARD creates pending refund or immediate depending on cash/non-cash; let's check both!)
    const reverted = await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: false,
      confirmFeeRefund: true,
      refundShiftId: 2,
      clientRequestId: nextKey("INV-REV"),
    });
    expect(reverted.hasDelivery).toBe(false);
    // Note: if non-cash portion triggers pending refund, complete it or verify held net drops when refunded
    if (reverted.pendingRefundReceiptId != null) {
      await withTx(async (tx) => {
        await reserveExternalRefundConfirmationTx(tx, {
          receiptId: reverted.pendingRefundReceiptId!,
          method: "CARD",
          reference: "EXT-REF-CARD-1",
        });
      });
      await approveDeliveryPaymentRefund(
        {
          receiptId: reverted.pendingRefundReceiptId!,
          providerReference: "EXT-REF-CARD-1",
          clientRequestId: nextKey("APR-REF"),
        },
        ownerActor,
      );
    }
    const readyAfterRevert = await retailCaller.delivery.readyForDispatch();
    expect(readyAfterRevert.some((row) => row.sourceType === "INVOICE" && row.id === sale.invoiceId)).toBe(false);
  });

  it("carries delivery plan through correctSale, blocks pending-refund bypass via assertNoPendingHeldFeeRefundTx, and refunds held fee on full returnSale", async () => {
    const retailCaller = callerForUser({
      id: 3,
      role: "cashier",
      branchId: 1,
      name: "كاشير التجزئة",
      permissionsOverride: retailSpec.permissions,
    });

    const sale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 2,
        deviceId: DEVICE_ID,
        sourceType: "POS",
        customerId: 1,
        clientRequestId: nextKey("POS-CORR"),
        lines: [{ variantId: 1, productUnitId: 1, quantity: "2" }],
        payment: { method: "CASH", amount: "60000.00" },
      },
      retailActor,
    );

    const cardAttempt = await confirmCardProof("5000.00", "SALES_COLLECTION", retailActor);
    await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: true,
      deliveryAddress: "حي العامل",
      deliveryPhone: "07701234567",
      governorate: "baghdad",
      deliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: {
        method: "CARD",
        externalPaymentAttemptId: cardAttempt,
        externalPaymentDeviceId: DEVICE_ID,
        channel: "SALES_COLLECTION",
      },
      clientRequestId: nextKey("SW-FOR-CORR"),
    });

    // Reissue invoice via correctSale -> delivery plan metadata carries forward
    const corrected = await correctSale(
      {
        originalInvoiceId: sale.invoiceId,
        customerId: 1,
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        overpayHandling: "CREDIT",
        clientRequestId: nextKey("CORR"),
      },
      ownerActor,
    );

    const [corrInv] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, corrected.correctedInvoiceId));
    expect(corrInv).toMatchObject({
      hasDelivery: true,
      deliveryAddress: "حي العامل",
      deliveryPhone: "07701234567",
      deliveryGovernorate: "baghdad",
      plannedDeliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
    });

    // Create a pending OUT refund linked to the corrected invoice with DLV-FEE-INV-${sale.invoiceId}
    await db().insert(s.receipts).values({
      branchId: 1,
      shiftId: 2,
      invoiceId: corrected.correctedInvoiceId,
      partyType: "CUSTOMER",
      partyId: 1,
      direction: "OUT",
      amount: "5000.00",
      paymentMethod: "CARD",
      cashBucket: null,
      status: "PENDING",
      approvalStatus: "PENDING_APPROVAL",
      referenceNumber: `DLV-FEE-INV-${sale.invoiceId}`,
      createdBy: 3,
    });

    // assertNoPendingHeldFeeRefundTx must catch the transferred DLV-FEE-INV-${originalId} pending refund on correctedInvoiceId!
    await expect(
      withTx((tx) =>
        assertNoPendingHeldFeeRefundTx(tx, {
          invoiceId: corrected.correctedInvoiceId,
        }),
      ),
    ).rejects.toThrow(/معلق|استرداد/);

    // Clear that synthetic pending row and test full returnSale on a CASH-fee switched pickup invoice
    await db()
      .delete(s.receipts)
      .where(
        and(
          eq(s.receipts.invoiceId, corrected.correctedInvoiceId),
          eq(s.receipts.direction, "OUT"),
        ),
      );

    const cashSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 2,
        deviceId: DEVICE_ID,
        sourceType: "POS",
        customerId: 1,
        clientRequestId: nextKey("POS-RET"),
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "30000.00" },
      },
      retailActor,
    );
    await retailCaller.sales.switchDeliveryMethod({
      invoiceId: cashSale.invoiceId,
      hasDelivery: true,
      deliveryAddress: "بغداد الجديدة",
      deliveryPhone: "07701234567",
      governorate: "baghdad",
      deliveryFee: "4000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 2 },
      clientRequestId: nextKey("SW-FOR-RET"),
    });
    const [cashSaleItem] = await db()
      .select()
      .from(s.invoiceItems)
      .where(eq(s.invoiceItems.invoiceId, cashSale.invoiceId));
    await returnSale(
      {
        invoiceId: cashSale.invoiceId,
        lines: [{ invoiceItemId: cashSaleItem!.id, baseQuantity: 1 }],
        refund: { amount: "30000.00", method: "CASH", shiftId: 2 },
        restock: true,
        clientRequestId: nextKey("FULL-RET"),
      },
      ownerActor,
    );

    const retFeeRows = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.referenceNumber, `DLV-FEE-INV-${cashSale.invoiceId}`));
    const retFeeNet = retFeeRows.reduce(
      (sum, r) => (r.direction === "IN" ? sum + Number(r.amount) : sum - Number(r.amount)),
      0,
    );
    expect(retFeeNet).toBe(0);
  });

  it("dispatches completed DELIVERED pickup WO via dispatchInvoice & dispatchByBarcode with atomic workOrders READY sync, inline fee tender, excessFeeRefund multi-receipt & workflow", async () => {
    const receptionCaller = callerForUser({
      id: 2,
      role: "cashier",
      branchId: 1,
      name: "موظف الاستقبال",
      permissionsOverride: receptionSpec.permissions,
    });

    // 1. Completed DELIVERED pickup WO dispatched via delivery.dispatchInvoice with inline CASH deliveryFeeTender
    const wo1 = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "ألبوم تخرج",
        salePrice: "45000.00",
        deposit: "45000.00",
        paymentMethod: "CASH",
        hasDelivery: false,
        shiftId: 1,
        clientRequestId: nextKey("WO-DELIV-1"),
      },
      receptionActor,
    );
    await startWorkOrder(wo1.workOrderId, receptionActor);
    await markWorkOrderReady(wo1.workOrderId, receptionActor);
    const del1 = await deliverWorkOrder(
      { workOrderId: wo1.workOrderId, clientRequestId: nextKey("DELIV-1") },
      receptionActor,
    );

    const disp1 = await receptionCaller.delivery.dispatchInvoice({
      invoiceId: del1.invoiceId,
      partyId,
      assignedUserId: 6,
      deliveryFee: "5000.00",
      feeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 1 },
      recipientName: "زينب عبد الكريم",
      recipientPhone: "07701234567",
      deliveryAddress: "الكرادة",
      governorate: "baghdad",
      clientRequestId: nextKey("DISP-INV-1"),
    });
    expect(disp1.consignmentId).toBeGreaterThan(0);

    const [wo1Synced] = await db()
      .select()
      .from(s.workOrders)
      .where(eq(s.workOrders.id, wo1.workOrderId));
    expect(wo1Synced).toMatchObject({
      hasDelivery: true,
      status: "READY",
      deliveredAt: null,
      deliveryCost: "5000.00",
      deliveryFeeCollection: "COUNTER",
    });
    const wo1Events = await db()
      .select()
      .from(s.workOrderEvents)
      .where(eq(s.workOrderEvents.workOrderId, wo1.workOrderId));
    expect(wo1Events.some((e) => e.eventType === "DELIVERY_RECLASSIFIED")).toBe(true);

    // 2. Completed DELIVERED pickup WO dispatched via delivery.dispatchByBarcode with inline CARD tender (must not double-charge if already pre-paid)
    const wo2 = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "لوحة جدارية",
        salePrice: "55000.00",
        deposit: "55000.00",
        paymentMethod: "CASH",
        hasDelivery: false,
        shiftId: 1,
        clientRequestId: nextKey("WO-DELIV-2"),
      },
      receptionActor,
    );
    await startWorkOrder(wo2.workOrderId, receptionActor);
    await markWorkOrderReady(wo2.workOrderId, receptionActor);
    const del2 = await deliverWorkOrder(
      { workOrderId: wo2.workOrderId, clientRequestId: nextKey("DELIV-2") },
      receptionActor,
    );
    const [wo2Row] = await db().select().from(s.workOrders).where(eq(s.workOrders.id, wo2.workOrderId));

    // Pre-pay 5000 via CARD on invoice switch first, then dispatchByBarcode with same 5000 COUNTER fee -> must NOT double-charge!
    const preCardAttempt = await confirmCardProof("5000.00", "SALES_COLLECTION", receptionActor);
    await receptionCaller.sales.switchDeliveryMethod({
      invoiceId: del2.invoiceId,
      hasDelivery: true,
      deliveryAddress: "حي الصحة",
      deliveryPhone: "07701234567",
      governorate: "baghdad",
      deliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: {
        method: "CARD",
        externalPaymentAttemptId: preCardAttempt,
        externalPaymentDeviceId: DEVICE_ID,
        channel: "SALES_COLLECTION",
      },
      clientRequestId: nextKey("PRE-SW-2"),
    });

    const dispByBarcode = await receptionCaller.delivery.dispatchByBarcode({
      barcode: wo2Row!.orderNumber,
      partyId,
      assignedUserId: 6,
      deliveryFee: "5000.00",
      feeCollection: "COUNTER",
      recipientName: "زينب عبد الكريم",
      recipientPhone: "07701234567",
      deliveryAddress: "حي الصحة",
      governorate: "baghdad",
      clientRequestId: nextKey("DISP-BAR-2"),
    });
    expect(dispByBarcode.consignmentId).toBeGreaterThan(0);

    const wo2FeeReceipts = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.referenceNumber, `DLV-FEE-INV-${del2.invoiceId}`));
    expect(wo2FeeReceipts).toHaveLength(1);
    const [wo2Synced] = await db().select().from(s.workOrders).where(eq(s.workOrders.id, wo2.workOrderId));
    expect(wo2Synced).toMatchObject({ hasDelivery: true, status: "READY", deliveredAt: null });

    // 3. Multi-receipt held fee history (sources.length > 1) on non-READY WO -> excessFeeRefund + refundHeldInvoiceFeeTx
    const woMulti = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "دفتر ملاحظات خاص",
        salePrice: "20000.00",
        hasDelivery: true,
        deliveryAddress: "الكرادة",
        deliveryCost: "3000.00",
        deliveryFeeCollection: "COUNTER",
        shiftId: 1,
        clientRequestId: nextKey("WO-MULTI"),
      },
      receptionActor,
    );
    await startWorkOrder(woMulti.workOrderId, receptionActor); // IN_PROGRESS (non-READY)
    // Add second fee receipt (top-up 3000 -> 6000)
    await receptionCaller.workOrders.setDeliveryMethod({
      workOrderId: woMulti.workOrderId,
      hasDelivery: true,
      deliveryAddress: "الكرادة",
      deliveryCost: "6000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 1 },
      clientRequestId: nextKey("MULTI-TOPUP"),
    });
    const [woMultiRow] = await db()
      .select()
      .from(s.workOrders)
      .where(eq(s.workOrders.id, woMulti.workOrderId));
    const excessPreview = await previewExcessFeeRefund(
      { documentNumber: woMultiRow!.orderNumber },
      receptionActor,
    );
    expect(excessPreview.eligible).toBe(true);
    if (!excessPreview.eligible) throw new Error("expected eligible");
    expect(excessPreview.amount).toBe("6000.00");
    await requestExcessFeeRefund(
      {
        sourceKind: "WORK_ORDER",
        sourceId: woMulti.workOrderId,
        reason: "إرجاع فائض الأجرة متعددة الإيصالات",
        clientRequestId: nextKey("EX-REF"),
        expectedReceiptId: excessPreview.receipt!.id,
        expectedAmount: excessPreview.amount,
        refundShiftId: 1,
      },
      receptionActor,
    );
    await expect(
      withTx((tx) =>
        loadExcessFeeSourceTx(
          tx,
          { sourceKind: "WORK_ORDER", sourceId: woMulti.workOrderId },
          ownerActor,
        ),
      ),
    ).rejects.toThrow();

    // Multi-receipt refundHeldInvoiceFeeTx on returnConsignment (sources.length > 1)
    const saleMultiInv = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 2,
        deviceId: DEVICE_ID,
        sourceType: "POS",
        customerId: 1,
        clientRequestId: nextKey("POS-MULTI-FEE"),
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "30000.00" },
      },
      retailActor,
    );
    await callerForUser({
      id: 3,
      role: "cashier",
      branchId: 1,
      name: "كاشير التجزئة",
      permissionsOverride: retailSpec.permissions,
    }).sales.switchDeliveryMethod({
      invoiceId: saleMultiInv.invoiceId,
      hasDelivery: true,
      deliveryAddress: "بغداد",
      deliveryPhone: "07701234567",
      deliveryFee: "3000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 2 },
      clientRequestId: nextKey("SW-M1"),
    });
    await callerForUser({
      id: 3,
      role: "cashier",
      branchId: 1,
      name: "كاشير التجزئة",
      permissionsOverride: retailSpec.permissions,
    }).sales.switchDeliveryMethod({
      invoiceId: saleMultiInv.invoiceId,
      hasDelivery: true,
      deliveryAddress: "بغداد",
      deliveryPhone: "07701234567",
      deliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 2 },
      clientRequestId: nextKey("SW-M2"),
    });
    const cnMulti = await callerForUser({
      id: 3,
      role: "cashier",
      branchId: 1,
      name: "كاشير التجزئة",
      permissionsOverride: retailSpec.permissions,
    }).delivery.dispatchInvoice({
      invoiceId: saleMultiInv.invoiceId,
      partyId,
      assignedUserId: 6,
      deliveryFee: "5000.00",
      feeCollection: "COUNTER",
      deliveryAddress: "بغداد",
      recipientPhone: "07701234567",
      clientRequestId: nextKey("DISP-M"),
    });
    await returnConsignment(cnMulti.consignmentId, {
      ...ownerActor,
      refundShiftId: 2,
      returnReason: "تعذر استلام الزبون",
      clientRequestId: nextKey("RET-CN-M"),
    });
    // Repeated refundHeldInvoiceFeeTx dedupe safety verified by checking receipts net = 0
    const multiFeeReceipts = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.referenceNumber, `DLV-FEE-INV-${saleMultiInv.invoiceId}`));
    const multiFeeNet = multiFeeReceipts.reduce(
      (sum, r) => (r.direction === "IN" ? sum + Number(r.amount) : sum - Number(r.amount)),
      0,
    );
    expect(multiFeeNet).toBe(0);

    // 4. workflow/preview & workflow/dispatch on switched pickup invoice and DELIVERED WO
    const wfSale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 2,
        deviceId: DEVICE_ID,
        sourceType: "POS",
        customerId: 1,
        clientRequestId: nextKey("WF-SALE"),
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "30000.00" },
      },
      retailActor,
    );
    await callerForUser({
      id: 3,
      role: "cashier",
      branchId: 1,
      name: "كاشير التجزئة",
      permissionsOverride: retailSpec.permissions,
    }).sales.switchDeliveryMethod({
      invoiceId: wfSale.invoiceId,
      hasDelivery: true,
      deliveryAddress: "الغزالية",
      deliveryPhone: "07701234567",
      deliveryFee: "5000.00",
      deliveryFeeCollection: "COURIER",
      clientRequestId: nextKey("WF-SW"),
    });
    const [wfInvRow] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, wfSale.invoiceId));
    const wfInvPreview = await previewWorkflowScan(
      { raw: wfInvRow!.invoiceNumber, station: "dispatch", branchId: 1 },
      ownerActor,
    );
    expect(
      wfInvPreview.actions.find((a) => a.action === "dispatch")?.allowed,
    ).toBe(true);
    const wfInvDispatched = await dispatchWorkflowBatch(
      {
        branchId: 1,
        partyId,
        assignedUserId: 6,
        sources: [
          {
            kind: wfInvPreview.source.kind,
            id: wfInvPreview.source.id,
            expectedVersion: wfInvPreview.source.version,
          },
        ],
        deliveryFee: "5000.00",
        feeCollection: "COURIER",
        recipientName: "زينب عبد الكريم",
        deliveryAddress: "الغزالية",
        recipientPhone: "07701234567",
        clientRequestId: nextKey("WF-DISP-INV"),
      },
      ownerActor,
    );
    expect(wfInvDispatched.consignmentId).toBeGreaterThan(0);

    // DELIVERED WO via workflow/preview & workflow/dispatch
    const woWf = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "بروشور تعريفي",
        salePrice: "30000.00",
        deposit: "30000.00",
        paymentMethod: "CASH",
        hasDelivery: false,
        shiftId: 1,
        clientRequestId: nextKey("WO-WF"),
      },
      receptionActor,
    );
    await startWorkOrder(woWf.workOrderId, receptionActor);
    await markWorkOrderReady(woWf.workOrderId, receptionActor);
    await deliverWorkOrder(
      { workOrderId: woWf.workOrderId, clientRequestId: nextKey("WO-WF-DEL") },
      receptionActor,
    );
    const [woWfRow] = await db().select().from(s.workOrders).where(eq(s.workOrders.id, woWf.workOrderId));
    const wfWoPreview = await previewWorkflowScan(
      { raw: woWfRow!.orderNumber, station: "dispatch", branchId: 1 },
      ownerActor,
    );
    expect(
      wfWoPreview.actions.find((a) => a.action === "dispatch")?.allowed,
    ).toBe(true);
    const wfWoDispatched = await dispatchWorkflowBatch(
      {
        branchId: 1,
        partyId,
        assignedUserId: 6,
        sources: [
          {
            kind: wfWoPreview.source.kind,
            id: wfWoPreview.source.id,
            expectedVersion: wfWoPreview.source.version,
          },
        ],
        deliveryFee: "5000.00",
        feeCollection: "COURIER",
        recipientName: "زينب عبد الكريم",
        deliveryAddress: "الدورة",
        recipientPhone: "07701234567",
        clientRequestId: nextKey("WF-DISP-WO"),
      },
      ownerActor,
    );
    expect(wfWoDispatched.consignmentId).toBeGreaterThan(0);
    const [woWfAfter] = await db().select().from(s.workOrders).where(eq(s.workOrders.id, woWf.workOrderId));
    expect(woWfAfter).toMatchObject({
      hasDelivery: true,
      status: "READY",
      deliveredAt: null,
    });
  });
});

describe("3. 2-Phase External Card Payment RBAC Parity Across 4 Roles & PrintPOS HeldOrdersDrawer", () => {
  it("supports 2-phase external CARD payment across reception_clerk, retail_cashier, print_cashier, and sales_rep without 403", async () => {
    const receptionCaller = callerForUser({
      id: 2,
      role: "cashier",
      branchId: 1,
      name: "موظف الاستقبال",
      permissionsOverride: receptionSpec.permissions,
    });
    const retailCaller = callerForUser({
      id: 3,
      role: "cashier",
      branchId: 1,
      name: "كاشير التجزئة",
      permissionsOverride: retailSpec.permissions,
    });
    const printCaller = callerForUser({
      id: 4,
      role: "cashier",
      branchId: 1,
      name: "كاشير الطباعة",
      permissionsOverride: printSpec.permissions,
    });
    const salesRepCaller = callerForUser({
      id: 5,
      role: "sales_rep",
      branchId: 1,
      name: "مندوب المبيعات",
      permissionsOverride: ROLE_TEMPLATES.sales_rep,
    });

    // 1. reception_clerk: reception.*, delivery.*, and sales.* with SALES_COLLECTION work; sales.* with POS rejects FORBIDDEN
    const recInit = await receptionCaller.sales.initiateExternalPayment({
      branchId: 1,
      method: "CARD",
      amount: "5000.00",
      reference: "REC-EXT-1",
      requestId: nextKey("REC-EXT"),
      deviceId: DEVICE_ID,
      channel: "SALES_COLLECTION",
    });
    await receptionCaller.sales.confirmExternalPayment({
      branchId: 1,
      attemptId: recInit.attemptId,
      deviceId: DEVICE_ID,
      channel: "SALES_COLLECTION",
    });
    await expect(
      receptionCaller.sales.initiateExternalPayment({
        branchId: 1,
        method: "CARD",
        amount: "5000.00",
        reference: "REC-POS-FAIL",
        requestId: nextKey("REC-POS-F"),
        deviceId: DEVICE_ID,
        channel: "POS",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2. retail_cashier: sales.* (POS & SALES_COLLECTION) and delivery.* succeed
    const retDelInit = await retailCaller.delivery.initiateExternalPayment({
      branchId: 1,
      method: "CARD",
      amount: "6000.00",
      reference: "RET-DEL-1",
      requestId: nextKey("RET-DEL"),
      deviceId: DEVICE_ID,
    });
    const retDelConf = await retailCaller.delivery.confirmExternalPayment({
      branchId: 1,
      attemptId: retDelInit.attemptId,
      deviceId: DEVICE_ID,
    });
    expect(retDelConf.state).toBe("CONFIRMED");

    // 3. sales_rep: sales.* with channel SALES_COLLECTION succeeds; channel POS rejects 403 FORBIDDEN; delivery.* succeeds
    const repSalesInit = await salesRepCaller.sales.initiateExternalPayment({
      branchId: 1,
      method: "CARD",
      amount: "10000.00",
      reference: "REP-QUOT-1",
      requestId: nextKey("REP-QUOT"),
      deviceId: DEVICE_ID,
      channel: "SALES_COLLECTION",
    });
    const repSalesConf = await salesRepCaller.sales.confirmExternalPayment({
      branchId: 1,
      attemptId: repSalesInit.attemptId,
      deviceId: DEVICE_ID,
      channel: "SALES_COLLECTION",
    });
    expect(repSalesConf.state).toBe("CONFIRMED");

    await expect(
      salesRepCaller.sales.initiateExternalPayment({
        branchId: 1,
        method: "CARD",
        amount: "10000.00",
        reference: "REP-POS-FORBID",
        requestId: nextKey("REP-POS-F"),
        deviceId: DEVICE_ID,
        channel: "POS",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const repDelInit = await salesRepCaller.delivery.initiateExternalPayment({
      branchId: 1,
      method: "CARD",
      amount: "5000.00",
      reference: "REP-DEL-1",
      requestId: nextKey("REP-DEL"),
      deviceId: DEVICE_ID,
    });
    await salesRepCaller.delivery.confirmExternalPayment({
      branchId: 1,
      attemptId: repDelInit.attemptId,
      deviceId: DEVICE_ID,
    });

    // 4. print_cashier + PrintPOS HeldOrdersDrawer: remaining === 0 && includeDeliveryFeeAmount > 0 via CARD & CASH
    const printSale = await createPrintSale(
      {
        branchId: 1,
        shiftId: 3,
        customerId: 1,
        isReservation: true,
        paymentMode: "COD",
        lines: [{ variantId: 2, productUnitId: 2, quantity: "1" }],
        payment: { amount: "15000.00", method: "CASH" },
        clientRequestId: nextKey("PRINT-HELD"),
      },
      printActor,
    );
    // Dispatch printSale to delivery with COURIER fee while goods remaining === 0, then PrintPOS collectHeldSale converts fee to COUNTER via CARD
    await printCaller.delivery.dispatchInvoice({
      invoiceId: printSale.invoiceId,
      partyId,
      assignedUserId: 6,
      deliveryFee: "5000.00",
      feeCollection: "COURIER",
      recipientName: "زينب عبد الكريم",
      recipientPhone: "07701234567",
      deliveryAddress: "المنصور",
      governorate: "baghdad",
      clientRequestId: nextKey("PRINT-DISP"),
    });

    // 2-phase external card payment as print_cashier -> collectHeldSale with remaining === 0 && includeDeliveryFeeAmount = 5000.00
    const printFeeInit = await printCaller.printPos.initiateExternalPayment({
      branchId: 1,
      channel: "SALES_COLLECTION",
      method: "CARD",
      amount: "5000.00",
      reference: "PRINT-FEE-CARD-1",
      requestId: nextKey("PRINT-FEE-REQ"),
      deviceId: DEVICE_ID,
    });
    await printCaller.printPos.confirmExternalPayment({
      branchId: 1,
      channel: "SALES_COLLECTION",
      attemptId: printFeeInit.attemptId,
      deviceId: DEVICE_ID,
    });

    const collected = await printCaller.printPos.collectHeldSale({
      invoiceId: printSale.invoiceId,
      amount: "0.00",
      method: "CARD",
      reference: "PRINT-FEE-CARD-1",
      externalPaymentAttemptId: printFeeInit.attemptId,
      externalPaymentDeviceId: DEVICE_ID,
      includeDeliveryFeeAmount: "5000.00",
      confirmDeliveryNow: true,
      clientRequestId: nextKey("COLLECT-FEE-ONLY"),
    });
    expect("feeConvertedToCounter" in collected && collected.feeConvertedToCounter).toBe(true);
    expect("feeHeldReceiptId" in collected ? collected.feeHeldReceiptId : 0).toBeGreaterThan(0);

    // Verify PrintPOS held list endpoint executes cleanly
    const heldList = await printCaller.printPos.listHeldSales({ branchId: 1 });
    expect(Array.isArray(heldList)).toBe(true);

    const printFeeReceipts = await db()
      .select()
      .from(s.receipts)
      .where(
        and(
          eq(s.receipts.invoiceId, printSale.invoiceId),
          eq(s.receipts.referenceNumber, `DLV-FEE-INV-${printSale.invoiceId}`),
        ),
      );
    expect(printFeeReceipts).toHaveLength(1);
    expect(printFeeReceipts[0]).toMatchObject({
      paymentMethod: "CARD",
      cashBucket: null,
      amount: "5000.00",
    });

    // Also verify print_cashier can initiateExternalPayment on deliveryRouter
    const printDelInit = await printCaller.delivery.initiateExternalPayment({
      branchId: 1,
      method: "CARD",
      amount: "5000.00",
      reference: "PRINT-DEL-1",
      requestId: nextKey("PRINT-DEL"),
      deviceId: DEVICE_ID,
    });
    const printDelConf = await printCaller.delivery.confirmExternalPayment({
      branchId: 1,
      attemptId: printDelInit.attemptId,
      deviceId: DEVICE_ID,
    });
    expect(printDelConf.state).toBe("CONFIRMED");

    // Verify print_cashier is strictly forbidden from sales.initiateExternalPayment with channel: "POS"
    await expect(
      printCaller.sales.initiateExternalPayment({
        branchId: 1,
        method: "CARD",
        amount: "5000.00",
        reference: "PRINT-POS-FORBID",
        requestId: nextKey("PRINT-POS-F"),
        deviceId: DEVICE_ID,
        channel: "POS",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 5. sales.invoiceFeeHeldPreflight: succeeds for sales:FULL + store:NONE on POS invoice, succeeds for reception_clerk on WORKORDER invoice, and rejects 403 for reception_clerk on non-reception retail POS invoice
    const salesFullNoStoreCaller = callerForUser({
      id: 8,
      role: "cashier",
      branchId: 1,
      name: "كاشير مبيعات بلا توصيل",
      permissionsOverride: { ...retailSpec.permissions, store: "NONE" },
    });
    const retailInvForPreflight = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 2,
        deviceId: DEVICE_ID,
        sourceType: "POS",
        customerId: 1,
        clientRequestId: nextKey("PRE-INV"),
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "30000.00" },
      },
      retailActor,
    );
    const salesOnlyPreflight = await salesFullNoStoreCaller.sales.invoiceFeeHeldPreflight({
      invoiceId: retailInvForPreflight.invoiceId,
    });
    expect(salesOnlyPreflight.branchId).toBe(1);

    const woForPreflight = await createWorkOrder(
      {
        branchId: 1,
        customerId: 1,
        title: "معاينة أمانة أمر شغل",
        salePrice: "20000.00",
        deposit: "20000.00",
        paymentMethod: "CASH",
        hasDelivery: false,
        shiftId: 1,
        clientRequestId: nextKey("WO-PRE-AUTH"),
      },
      receptionActor,
    );
    await startWorkOrder(woForPreflight.workOrderId, receptionActor);
    await markWorkOrderReady(woForPreflight.workOrderId, receptionActor);
    const delForPreflight = await deliverWorkOrder(
      { workOrderId: woForPreflight.workOrderId, clientRequestId: nextKey("DELIV-PRE-AUTH") },
      receptionActor,
    );
    const recWoPreflight = await receptionCaller.sales.invoiceFeeHeldPreflight({
      invoiceId: delForPreflight.invoiceId,
    });
    expect(recWoPreflight.branchId).toBe(1);

    const salesOnlyWoPreflight = await salesFullNoStoreCaller.sales.invoiceFeeHeldPreflight({
      invoiceId: delForPreflight.invoiceId,
    });
    expect(salesOnlyWoPreflight.branchId).toBe(1);

    await expect(
      receptionCaller.sales.invoiceFeeHeldPreflight({
        invoiceId: retailInvForPreflight.invoiceId,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("4. Codex PR #1818 Held-Fee & Refund Regression", () => {
  it("Codex P1 #1: approves CONSOLIDATION non-cash refund after reducing plannedDeliveryFee on a CARD-paid invoice and leaves net held fee at 3,000", async () => {
    const retailCaller = callerForUser({
      id: 3,
      role: "cashier",
      branchId: 1,
      name: "كاشير التجزئة",
      permissionsOverride: retailSpec.permissions,
    });
    const sale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 2,
        deviceId: DEVICE_ID,
        sourceType: "POS",
        customerId: 1,
        clientRequestId: nextKey("CDX-P1-1-SALE"),
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "30000.00" },
      },
      retailActor,
    );

    const cardAttempt = await confirmCardProof("5000.00", "SALES_COLLECTION", retailActor);
    await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: true,
      deliveryAddress: "بغداد — المنصور",
      deliveryPhone: "07701234567",
      deliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: {
        method: "CARD",
        reference: nextKey("CDX-P1-1-CARD"),
        externalPaymentAttemptId: cardAttempt,
        externalPaymentDeviceId: DEVICE_ID,
        channel: "SALES_COLLECTION",
      },
      clientRequestId: nextKey("CDX-P1-1-SW1"),
    });

    const reduced = await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: true,
      deliveryAddress: "بغداد — المنصور",
      deliveryPhone: "07701234567",
      deliveryFee: "3000.00",
      deliveryFeeCollection: "COUNTER",
      confirmFeeRefund: true,
      refundShiftId: 2,
      clientRequestId: nextKey("CDX-P1-1-RED"),
    });
    expect(reduced.pendingRefundReceiptId).toBeGreaterThan(0);

    await withTx((tx) =>
      reserveExternalRefundConfirmationTx(tx, {
        receiptId: reduced.pendingRefundReceiptId!,
        method: "CARD",
        reference: "CDX-P1-1-REF-2000",
      }),
    );
    const approved = await approveDeliveryPaymentRefund(
      {
        receiptId: reduced.pendingRefundReceiptId!,
        providerReference: "CDX-P1-1-REF-2000",
        clientRequestId: nextKey("CDX-P1-1-APR"),
      },
      ownerActor,
    );
    expect(approved.receiptId).toBe(reduced.pendingRefundReceiptId);

    const preflight = await retailCaller.sales.invoiceFeeHeldPreflight({
      invoiceId: sale.invoiceId,
    });
    expect(preflight.net).toBe("3000.00");
  });

  it("Codex P1 #2: second CARD fee + pickup revert creates a fresh PENDING OUT refund instead of reusing the prior COMPLETED receipt", async () => {
    const retailCaller = callerForUser({
      id: 3,
      role: "cashier",
      branchId: 1,
      name: "كاشير التجزئة",
      permissionsOverride: retailSpec.permissions,
    });
    const sale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 2,
        deviceId: DEVICE_ID,
        sourceType: "POS",
        customerId: 1,
        clientRequestId: nextKey("CDX-P1-2-SALE"),
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "30000.00" },
      },
      retailActor,
    );

    const card1 = await confirmCardProof("4000.00", "SALES_COLLECTION", retailActor);
    await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: true,
      deliveryAddress: "بغداد",
      deliveryPhone: "07701234567",
      deliveryFee: "4000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: {
        method: "CARD",
        reference: nextKey("CDX-P1-2-C1"),
        externalPaymentAttemptId: card1,
        externalPaymentDeviceId: DEVICE_ID,
        channel: "SALES_COLLECTION",
      },
      clientRequestId: nextKey("CDX-P1-2-SW1"),
    });

    const rev1 = await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: false,
      confirmFeeRefund: true,
      refundShiftId: 2,
      clientRequestId: nextKey("CDX-P1-2-REV1"),
    });
    expect(rev1.pendingRefundReceiptId).toBeGreaterThan(0);

    await withTx((tx) =>
      reserveExternalRefundConfirmationTx(tx, {
        receiptId: rev1.pendingRefundReceiptId!,
        method: "CARD",
        reference: "CDX-P1-2-REF1",
      }),
    );
    await approveDeliveryPaymentRefund(
      {
        receiptId: rev1.pendingRefundReceiptId!,
        providerReference: "CDX-P1-2-REF1",
        clientRequestId: nextKey("CDX-P1-2-APR1"),
      },
      ownerActor,
    );

    // Collect a second CARD fee (6,000) on the same invoice and revert to pickup again
    const card2 = await confirmCardProof("6000.00", "SALES_COLLECTION", retailActor);
    await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: true,
      deliveryAddress: "بغداد",
      deliveryPhone: "07701234567",
      deliveryFee: "6000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: {
        method: "CARD",
        reference: nextKey("CDX-P1-2-C2"),
        externalPaymentAttemptId: card2,
        externalPaymentDeviceId: DEVICE_ID,
        channel: "SALES_COLLECTION",
      },
      clientRequestId: nextKey("CDX-P1-2-SW2"),
    });

    const rev2 = await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: false,
      confirmFeeRefund: true,
      refundShiftId: 2,
      clientRequestId: nextKey("CDX-P1-2-REV2"),
    });
    expect(rev2.pendingRefundReceiptId).toBeGreaterThan(rev1.pendingRefundReceiptId!);

    const [newRefundRow] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, rev2.pendingRefundReceiptId!));
    expect(newRefundRow).toMatchObject({
      direction: "OUT",
      status: "PENDING",
      paymentMethod: "CARD",
      amount: "6000.00",
    });

    await withTx((tx) =>
      reserveExternalRefundConfirmationTx(tx, {
        receiptId: rev2.pendingRefundReceiptId!,
        method: "CARD",
        reference: "CDX-P1-2-REF2",
      }),
    );
    await approveDeliveryPaymentRefund(
      {
        receiptId: rev2.pendingRefundReceiptId!,
        providerReference: "CDX-P1-2-REF2",
        clientRequestId: nextKey("CDX-P1-2-APR2"),
      },
      ownerActor,
    );

    const preflightAfter = await retailCaller.sales.invoiceFeeHeldPreflight({
      invoiceId: sale.invoiceId,
    });
    expect(preflightAfter.net).toBe("0.00");
  });

  it("Codex P2 #3: mixed CASH (3,000) + CARD (2,000) requestExcessFeeRefund refunds CASH from drawer and creates PENDING non-cash refund cleanly", async () => {
    const retailCaller = callerForUser({
      id: 3,
      role: "cashier",
      branchId: 1,
      name: "كاشير التجزئة",
      permissionsOverride: retailSpec.permissions,
    });
    const sale = await createConfirmedPosSale(
      {
        branchId: 1,
        shiftId: 2,
        deviceId: DEVICE_ID,
        sourceType: "POS",
        customerId: 1,
        clientRequestId: nextKey("CDX-P2-3-SALE"),
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        payment: { method: "CASH", amount: "30000.00" },
      },
      retailActor,
    );

    await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: true,
      deliveryAddress: "بغداد — الكرادة",
      deliveryPhone: "07701234567",
      deliveryFee: "3000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: { method: "CASH", shiftId: 2 },
      clientRequestId: nextKey("CDX-P2-3-CASH"),
    });

    const cardTopup = await confirmCardProof("2000.00", "SALES_COLLECTION", retailActor);
    await retailCaller.sales.switchDeliveryMethod({
      invoiceId: sale.invoiceId,
      hasDelivery: true,
      deliveryAddress: "بغداد — الكرادة",
      deliveryPhone: "07701234567",
      deliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
      deliveryFeeTender: {
        method: "CARD",
        reference: nextKey("CDX-P2-3-CARD"),
        externalPaymentAttemptId: cardTopup,
        externalPaymentDeviceId: DEVICE_ID,
        channel: "SALES_COLLECTION",
      },
      clientRequestId: nextKey("CDX-P2-3-TOPUP"),
    });

    const [invRow] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, sale.invoiceId));
    const drawerBefore = await drawerNetForShift(2);

    const preview = await previewExcessFeeRefund(
      { documentNumber: invRow!.invoiceNumber },
      retailActor,
    );
    expect(preview.eligible).toBe(true);
    if (!preview.eligible) throw new Error("expected eligible mixed excess fee refund");
    expect(preview.amount).toBe("5000.00");

    await requestExcessFeeRefund(
      {
        sourceKind: "INVOICE",
        sourceId: sale.invoiceId,
        reason: "رد فائض أجرة مختلط نقد + بطاقة",
        clientRequestId: nextKey("CDX-P2-3-REQ"),
        expectedReceiptId: preview.receipt!.id,
        expectedAmount: preview.amount,
        refundShiftId: 2,
      },
      retailActor,
    );

    const drawerAfter = await drawerNetForShift(2);
    expect(money(drawerBefore).minus(money(drawerAfter)).toFixed(2)).toBe("3000.00");

    const outRefunds = await db()
      .select()
      .from(s.receipts)
      .where(
        and(
          eq(s.receipts.invoiceId, sale.invoiceId),
          eq(s.receipts.direction, "OUT"),
          like(s.receipts.referenceNumber, `DLV-FEE-INV-${sale.invoiceId}%`),
        ),
      );
    const cashRefund = outRefunds.find((r) => r.paymentMethod === "CASH");
    const cardRefund = outRefunds.find((r) => r.paymentMethod === "CARD");
    expect(cashRefund).toMatchObject({ status: "COMPLETED", shiftId: 2, amount: "3000.00" });
    expect(cardRefund).toMatchObject({ status: "PENDING", amount: "2000.00" });
  });
});
