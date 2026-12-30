import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { appRouter } from "../../routers";
import { cancelDeliveryAssignment } from "../delivery/cancellation";
import { dispatchInvoiceToDelivery } from "../delivery/dispatchInvoice";
import { loadVariantAvailability } from "../catalog/variantAvailability";
import { dispatchOnlineOrder } from "../storeAdmin/dispatchOnlineOrder";
import { returnByBarcode } from "../delivery/barcodeReturnService";
import { listConsignmentsForParty } from "../delivery/queries";
import { moduleAccessAllowed } from "@shared/permissions";
import { physicalHandoverConsignmentIdsTx } from "../delivery/handoverEvidence";
import { withTx } from "../tx";
import { staffHandoverConsignments } from "../delivery/staffTransition";
import { transitionConsignmentParcel } from "../delivery/courier";

const TABLES = [
  "productPrices",
  "shifts",
  "deliveryOutbox",
  "deliveryEvents",
  "deliveryDocumentPrints",
  "deliveryDocumentSnapshots",
  "deliveryLedgerEntries",
  "deliveryRemittanceLines",
  "deliveryRemittances",
  "deliveryConsignments",
  "deliveryPartyMembers",
  "deliveryParties",
  "idempotencyKeys",
  "auditLogs",
  "receipts",
  "invoiceItems",
  "invoices",
  "onlineOrderItems",
  "onlineOrders",
  "workOrders",
  "branchStock",
  "productUnits",
  "productVariants",
  "products",
  "customers",
  "users",
  "branches",
];

const MANAGER = { userId: 1, branchId: 1, role: "manager" };
const SALES = { userId: 2, branchId: 1, role: "sales_rep" };
const CASHIER = { userId: 6, branchId: 1, role: "cashier" };

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set for tests");
  return d;
}

async function reset() {
  const d = db();
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const table of TABLES)
    await d.execute(sql.raw(`TRUNCATE TABLE \`${table}\``));
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
}

async function seed() {
  const d = db();
  await d.insert(s.branches).values([
    { id: 1, name: "الرئيسي", code: "MAIN", type: "MAIN" },
    { id: 2, name: "الفرع الثاني", code: "B2", type: "SALES" },
  ]);
  await d.insert(s.users).values([
    {
      id: 1,
      openId: "manager-1",
      name: "مدير ١",
      email: "m1@test.local",
      role: "manager",
      loginMethod: "local",
      branchId: 1,
    },
    {
      id: 2,
      openId: "sales-1",
      name: "مبيعات",
      email: "sales@test.local",
      role: "sales_rep",
      loginMethod: "local",
      branchId: 1,
    },
    {
      id: 3,
      openId: "courier-1",
      name: "مندوب ١",
      email: "c1@test.local",
      role: "courier",
      loginMethod: "local",
      branchId: 1,
    },
    {
      id: 4,
      openId: "courier-2",
      name: "مندوب ٢",
      email: "c2@test.local",
      role: "courier",
      loginMethod: "local",
      branchId: 1,
    },
    {
      id: 5,
      openId: "manager-2",
      name: "مدير ٢",
      email: "m2@test.local",
      role: "manager",
      loginMethod: "local",
      branchId: 2,
    },
    {
      id: 6,
      openId: "cashier-1",
      name: "كاشير ١",
      email: "cashier1@test.local",
      role: "cashier",
      loginMethod: "local",
      branchId: 1,
    },
    {
      id: 7,
      openId: "accountant-1",
      name: "محاسب ١",
      email: "acc1@test.local",
      role: "accountant",
      loginMethod: "local",
      branchId: 1,
    },
  ]);
  await d
    .insert(s.customers)
    .values({
      id: 1,
      name: "عميل",
      currentBalance: "10000.00",
      creditLimit: "100000.00",
    });
  await d.insert(s.products).values({ id: 1, name: "منتج" });
  await d
    .insert(s.productVariants)
    .values({ id: 1, productId: 1, sku: "DEL-CANCEL", costPrice: "500.00" });
  await d
    .insert(s.productUnits)
    .values({
      id: 1,
      variantId: 1,
      unitName: "قطعة",
      conversionFactor: 1,
      isBaseUnit: true,
    });
  await d
    .insert(s.branchStock)
    .values({ branchId: 1, variantId: 1, quantity: 25 });
  await d.insert(s.deliveryParties).values([
    {
      id: 1,
      partyType: "INDIVIDUAL",
      name: "مندوب أول",
      branchId: 1,
      userId: 3,
      defaultFee: "0",
      currentBalance: "0",
    },
    {
      id: 2,
      partyType: "INDIVIDUAL",
      name: "مندوب ثان",
      branchId: 1,
      userId: 4,
      defaultFee: "0",
      currentBalance: "0",
    },
  ]);
}

async function seedInvoice(
  id = 100,
  status: typeof s.invoices.$inferInsert.status = "PENDING",
) {
  await db()
    .insert(s.invoices)
    .values({
      id,
      invoiceNumber: `INV-CANCEL-${id}`,
      sourceType: "POS",
      sourceId: `cancel-${id}`,
      branchId: 1,
      customerId: 1,
      priceTier: "RETAIL",
      subtotal: "10000.00",
      taxAmount: "0.00",
      discountAmount: "0.00",
      total: "10000.00",
      costTotal: "5000.00",
      paidAmount: "0.00",
      returnedTotal: "0.00",
      status,
      contactName: "الاسم القديم",
      contactPhone: "07800000000",
      createdBy: 2,
    });
}

async function dispatch(
  invoiceId = 100,
  partyId = 1,
  key = `dispatch-${invoiceId}-${partyId}`,
) {
  return dispatchInvoiceToDelivery(
    {
      assignedUserId: partyId === 2 ? 4 : 3,
      invoiceId,
      partyId,
      recipientName: "المستلم الأول",
      recipientPhone: "07800000000",
      deliveryAddress: "العنوان الأول",
      deliveryFee: "1000",
      clientRequestId: key,
    },
    SALES,
  );
}

function caller(
  role: string,
  permissionsOverride: Record<string, string> | null,
  id = 2,
  branchId = 1,
) {
  return appRouter.createCaller({
    req: { headers: {} },
    res: { cookie() {}, clearCookie() {} },
    user: { id, role, branchId, permissionsOverride },
  } as any);
}

beforeEach(async () => {
  await reset();
  await seed();
});

describe("cancelDeliveryAssignment — عقد الإلغاء التشغيلي", () => {
  it("canonical sale and independent dispatch grants execute together with store NONE", async () => {
    await db().insert(s.productPrices).values({ productUnitId: 1, priceTier: "RETAIL", price: "1000.00" });
    await db().insert(s.shifts).values({ branchId: 1, userId: 6, shiftType: "RETAIL", openingBalance: "0.00", shiftStatus: "OPEN" });
    const operationPolicy = { version: 1 as const, grants: { "operation.sales.create": true, "operation.delivery.dispatchInvoice": true } as Record<string, boolean> };
    await db().update(s.users).set({ operationPolicy, permissionsOverride: { store: "NONE" } }).where(eq(s.users.id, 6));
    const api = appRouter.createCaller({ req: { headers: {} }, res: {}, user: {
      id: 6, role: "cashier", branchId: 1, permissionsOverride: { store: "NONE" }, operationPolicyEnabled: true, resolvedOperationPolicy: operationPolicy,
    } } as never);
    const result = await api.sales.create({ branchId: 1, customerId: 1, lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
      delivery: { partyId: 1, assignedUserId: 3, fee: "0", recipientPhone: "07701234567" }, clientRequestId: "canonical-sale-dispatch-store-none" });
    const invoice = (await db().select().from(s.invoices).where(eq(s.invoices.id, result.invoiceId)))[0];
    expect(invoice?.status).toBe("PENDING");
    expect(invoice?.paymentMode).toBe("COD");
    expect(Number(invoice?.total)).toBe(1000);
    expect((await db().select().from(s.deliveryConsignments).where(eq(s.deliveryConsignments.invoiceId, result.invoiceId))).length).toBe(1);
    expect((await db().select().from(s.receipts).where(eq(s.receipts.invoiceId, result.invoiceId))).length).toBe(0);
    expect((await db().select().from(s.deliveryLedgerEntries)).filter((entry) => entry.entryType === "COD_ASSIGNED").map((entry) => Number(entry.amount))).toEqual([1000]);
    expect(Number((await db().select().from(s.branchStock).where(eq(s.branchStock.variantId, 1)))[0]?.quantity)).toBe(24);
    delete operationPolicy.grants["operation.delivery.dispatchInvoice"];
    await expect(api.sales.create({ branchId: 1, lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
      delivery: { partyId: 1, assignedUserId: 3, fee: "0" }, clientRequestId: "canonical-sale-dispatch-denied" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await db().select().from(s.invoices)).length).toBe(1);
  });
  it.each(["OUT_FOR_DELIVERY", "ACCEPTED", "FAILED"] as const)(
    "%s: يلغي الإسناد ويحرر COD بلا لمس الفاتورة أو المخزون أو الإيصالات",
    async (parcelStatus) => {
      await seedInvoice();
      await db().insert(s.receipts).values({
        invoiceId: 100,
        branchId: 1,
        direction: "IN",
        amount: "250.00",
        paymentMethod: "CARD",
        referenceNumber: "CONTROL-RECEIPT",
        createdBy: 2,
      });
      const created = await dispatch();
      if (parcelStatus !== "OUT_FOR_DELIVERY") {
        await db()
          .update(s.deliveryConsignments)
          .set({
            parcelStatus,
            ...(parcelStatus === "ACCEPTED"
              ? { acceptedAt: new Date() }
              : { failedAt: new Date(), failureReason: "تعذر" }),
          })
          .where(eq(s.deliveryConsignments.id, created.consignmentId));
      }

      const invoiceBefore = (
        await db().select().from(s.invoices).where(eq(s.invoices.id, 100))
      )[0];
      const stockBefore = (
        await db()
          .select()
          .from(s.branchStock)
          .where(
            and(eq(s.branchStock.branchId, 1), eq(s.branchStock.variantId, 1)),
          )
      )[0];
      const receiptsBefore = await db()
        .select()
        .from(s.receipts)
        .where(eq(s.receipts.invoiceId, 100));

      const result = await cancelDeliveryAssignment(
        {
          consignmentId: created.consignmentId,
          reason: "إلغاء طلب التوصيل بناءً على طلب العميل",
          clientRequestId: `cancel-${parcelStatus.toLowerCase()}-100`,
          physicalHeldConfirmed: true,
        },
        MANAGER,
      );

      expect(result.idempotentReplay).toBe(false);
      const cn = (
        await db()
          .select()
          .from(s.deliveryConsignments)
          .where(eq(s.deliveryConsignments.id, created.consignmentId))
      )[0];
      expect(cn).toMatchObject({
        status: "CANCELLED",
        parcelStatus: "CANCELLED",
        moneyStatus: "CANCELLED",
        assignedUserId: null,
        cancellationReason: "إلغاء طلب التوصيل بناءً على طلب العميل",
        cancelledBy: 1,
      });
      expect(cn.cancelledAt).not.toBeNull();
      expect(String(cn.collectedAmount)).toBe("0.00");
      expect(cn.remittanceId).toBeNull();

      const ledger = await db()
        .select()
        .from(s.deliveryLedgerEntries)
        .where(
          eq(s.deliveryLedgerEntries.consignmentId, created.consignmentId),
        );
      expect(ledger.map((row) => [row.entryType, String(row.amount)])).toEqual([
        ["COD_ASSIGNED", "10000.00"],
        ["COD_RELEASED", "10000.00"],
      ]);
      const cancelledEvent = (
        await db()
          .select()
          .from(s.deliveryEvents)
          .where(
            and(
              eq(s.deliveryEvents.consignmentId, created.consignmentId),
              eq(s.deliveryEvents.eventType, "ASSIGNMENT_CANCELLED"),
            ),
          )
      )[0];
      expect(cancelledEvent).toBeTruthy();
      expect((await listConsignmentsForParty(1, true)).rows).toHaveLength(0);

      expect(
        (await db().select().from(s.invoices).where(eq(s.invoices.id, 100)))[0],
      ).toEqual(invoiceBefore);
      expect(
        (
          await db()
            .select()
            .from(s.branchStock)
            .where(
              and(
                eq(s.branchStock.branchId, 1),
                eq(s.branchStock.variantId, 1),
              ),
            )
        )[0],
      ).toEqual(stockBefore);
      expect(
        await db()
          .select()
          .from(s.receipts)
          .where(eq(s.receipts.invoiceId, 100)),
      ).toEqual(receiptsBefore);
    },
  );

  it("يرفض الإلغاء بعد خروج فعلي مثبت ولا يحرر COD", async () => {
    await seedInvoice();
    const created = await dispatch();
    await db().insert(s.deliveryEvents).values({
      eventKey: `CN:${created.consignmentId}:STAFF_OUT:confirmed-after-assignment`,
      consignmentId: created.consignmentId,
      eventType: "OUT_FOR_DELIVERY",
      fromParcelStatus: "OUT_FOR_DELIVERY",
      toParcelStatus: "OUT_FOR_DELIVERY",
    });

    await expect(
      cancelDeliveryAssignment(
        {
          consignmentId: created.consignmentId,
          reason: "محاولة إلغاء بعد الخروج",
          clientRequestId: "cancel-after-real-handover-100",
          physicalHeldConfirmed: true,
        },
        MANAGER,
      ),
    ).rejects.toThrow(/ثبت استلام الناقل|أعلن الرجوع/);

    const released = await db()
      .select()
      .from(s.deliveryLedgerEntries)
      .where(
        and(
          eq(s.deliveryLedgerEntries.consignmentId, created.consignmentId),
          eq(s.deliveryLedgerEntries.entryType, "COD_RELEASED"),
        ),
      );
    expect(released).toHaveLength(0);
  });

  it("retains staff departure evidence through courier FAILED then ASSIGNED without releasing COD", async () => {
    await seedInvoice();
    const created = await dispatch();
    await db().update(s.deliveryConsignments).set({ parcelStatus: "ASSIGNED", outForDeliveryAt: null })
      .where(eq(s.deliveryConsignments.id, created.consignmentId));
    expect(await staffHandoverConsignments({ consignmentIds: [created.consignmentId], clientRequestId: "staff-before-retry" }, MANAGER))
      .toMatchObject({ moved: 1 });
    await transitionConsignmentParcel({ consignmentId: created.consignmentId, toStatus: "FAILED", reason: "العميل غير متوفر",
      clientRequestId: "courier-failed-after-staff-out" }, { userId: 3 });
    await transitionConsignmentParcel({ consignmentId: created.consignmentId, toStatus: "ASSIGNED",
      clientRequestId: "courier-retry-without-return" }, { userId: 3 });
    const [before] = await db().select().from(s.deliveryConsignments).where(eq(s.deliveryConsignments.id, created.consignmentId));
    expect(before.parcelStatus).toBe("ASSIGNED");
    expect(before.pickedUpAt).toBeNull();
    expect(before.outForDeliveryAt).not.toBeNull();
    const ledger = await db().select().from(s.deliveryLedgerEntries);
    const invoices = await db().select().from(s.invoices);
    const receipts = await db().select().from(s.receipts);
    const stock = await db().select().from(s.branchStock);
    const parties = await db().select().from(s.deliveryParties);
    await expect(cancelDeliveryAssignment({ consignmentId: created.consignmentId, reason: "محاولة إلغاء بعد إعادة المحاولة",
      clientRequestId: "cancel-after-courier-retry", physicalHeldConfirmed: true }, MANAGER))
      .rejects.toThrow(/أعلن الرجوع/);
    expect((await db().select().from(s.deliveryConsignments).where(eq(s.deliveryConsignments.id, created.consignmentId)))[0]).toEqual(before);
    expect(await db().select().from(s.deliveryLedgerEntries)).toEqual(ledger);
    expect(ledger.filter(row => row.entryType === "COD_RELEASED")).toHaveLength(0);
    expect(await db().select().from(s.invoices)).toEqual(invoices);
    expect(await db().select().from(s.receipts)).toEqual(receipts);
    expect(await db().select().from(s.branchStock)).toEqual(stock);
    expect(await db().select().from(s.deliveryParties)).toEqual(parties);
    expect(await withTx(tx => physicalHandoverConsignmentIdsTx(tx, [created.consignmentId])))
      .toEqual(new Set([created.consignmentId]));
  });

  it("يحصر دليل الخروج في محاولة الإسناد الحالية", async () => {
    await seedInvoice();
    const created = await dispatch();
    await db().insert(s.deliveryEvents).values([
      {
        eventKey: `CN:${created.consignmentId}:STAFF_OUT:old-attempt`,
        consignmentId: created.consignmentId,
        eventType: "OUT_FOR_DELIVERY",
        toParcelStatus: "OUT_FOR_DELIVERY",
      },
      {
        eventKey: `CN:${created.consignmentId}:ASSIGNMENT_REACTIVATED:test`,
        consignmentId: created.consignmentId,
        eventType: "ASSIGNMENT_REACTIVATED",
        toParcelStatus: "ASSIGNED",
      },
    ]);
    expect(
      await withTx((tx) =>
        physicalHandoverConsignmentIdsTx(tx, [created.consignmentId]),
      ),
    ).toEqual(new Set());

    await db().insert(s.deliveryEvents).values({
      eventKey: `CN:${created.consignmentId}:STAFF_OUT:new-attempt`,
      consignmentId: created.consignmentId,
      eventType: "OUT_FOR_DELIVERY",
      toParcelStatus: "OUT_FOR_DELIVERY",
    });
    expect(
      await withTx((tx) =>
        physicalHandoverConsignmentIdsTx(tx, [created.consignmentId]),
      ),
    ).toEqual(new Set([created.consignmentId]));
  });

  it.each([
    "PICKED_UP",
    "DELIVERED",
    "RETURNED",
    "CANCELLED",
  ] as const)("يرفض الحالة %s", async (parcelStatus) => {
    await seedInvoice();
    const created = await dispatch();
    await db()
      .update(s.deliveryConsignments)
      .set({ parcelStatus })
      .where(eq(s.deliveryConsignments.id, created.consignmentId));
    await expect(
      cancelDeliveryAssignment(
        {
          consignmentId: created.consignmentId,
          reason: "سبب صالح للإلغاء",
          clientRequestId: `cancel-reject-${parcelStatus.toLowerCase()}`,
          physicalHeldConfirmed: true,
        },
        MANAGER,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it.each(["COLLECTED", "REMITTED"] as const)(
    "يرفض الإرسالية ذات المال %s",
    async (mode) => {
      await seedInvoice();
      const created = await dispatch();
      if (mode === "COLLECTED") {
        await db()
          .update(s.deliveryConsignments)
          .set({ collectedAmount: "1.00" })
          .where(eq(s.deliveryConsignments.id, created.consignmentId));
      } else {
        await db().insert(s.deliveryRemittances).values({
          id: 77,
          remittanceNumber: "DR-CANCEL-77",
          branchId: 1,
          partyId: 1,
          collectedTotal: "0",
          feesTotal: "0",
          netRemitted: "0",
          shortfallTotal: "0",
          status: "BALANCED",
          receivedBy: 1,
        });
        await db()
          .update(s.deliveryConsignments)
          .set({ remittanceId: 77 })
          .where(eq(s.deliveryConsignments.id, created.consignmentId));
      }
      await expect(
        cancelDeliveryAssignment(
          {
            consignmentId: created.consignmentId,
            reason: "سبب صالح للإلغاء",
            clientRequestId: `cancel-money-${mode.toLowerCase()}`,
            physicalHeldConfirmed: true,
          },
          MANAGER,
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    },
  );

  it("idempotency: الإعادة لا تكرر التحرير، وتغيير السبب بنفس المفتاح CONFLICT", async () => {
    await seedInvoice();
    const created = await dispatch();
    const input = {
      consignmentId: created.consignmentId,
      reason: "إلغاء موثق",
      clientRequestId: "cancel-idempotent-100",
      physicalHeldConfirmed: true,
    };
    expect(
      (await cancelDeliveryAssignment(input, MANAGER)).idempotentReplay,
    ).toBe(false);
    expect(
      (await cancelDeliveryAssignment(input, MANAGER)).idempotentReplay,
    ).toBe(true);
    await expect(
      cancelDeliveryAssignment({ ...input, reason: "سبب مختلف" }, MANAGER),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const releases = await db()
      .select()
      .from(s.deliveryLedgerEntries)
      .where(
        and(
          eq(s.deliveryLedgerEntries.consignmentId, created.consignmentId),
          eq(s.deliveryLedgerEntries.entryType, "COD_RELEASED"),
        ),
      );
    expect(releases).toHaveLength(1);
    const events = await db()
      .select()
      .from(s.deliveryEvents)
      .where(
        and(
          eq(s.deliveryEvents.consignmentId, created.consignmentId),
          eq(s.deliveryEvents.eventType, "ASSIGNMENT_CANCELLED"),
        ),
      );
    expect(events).toHaveLength(1);
  });

  it("يفرض الكاشير أو المدير ونطاق الفرع حتى عند استدعاء الخدمة مباشرة", async () => {
    await seedInvoice();
    const created = await dispatch();
    const input = {
      consignmentId: created.consignmentId,
      reason: "سبب صالح",
      clientRequestId: "cancel-auth-100",
      physicalHeldConfirmed: true,
    };
    await expect(cancelDeliveryAssignment(input, SALES)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      cancelDeliveryAssignment(input, {
        userId: 5,
        branchId: 2,
        role: "manager",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // الكاشير في نفس الفرع مصرّح له بالإلغاء التشغيلي لطرد لم يخرج
    await seedInvoice(104);
    const createdForCashier = await dispatch(104, 1, "dispatch-cashier-104");
    const cancelledByCashier = await cancelDeliveryAssignment(
      {
        consignmentId: createdForCashier.consignmentId,
        reason: "إلغاء بواسطة كاشير",
        clientRequestId: "cancel-cashier-auth-104",
        physicalHeldConfirmed: true,
      },
      CASHIER,
    );
    expect(cancelledByCashier.consignmentId).toBe(createdForCashier.consignmentId);
  });
});

describe("dispatchInvoiceToDelivery — إعادة تنشيط السجل الملغى", () => {
  it("يعيد نفس الإرسالية لجهة جديدة، يسجل COD جديداً، ويحدّث تفاصيل التوصيل", async () => {
    await seedInvoice();
    const first = await dispatch();
    await cancelDeliveryAssignment(
      {
        consignmentId: first.consignmentId,
        reason: "تغيير جهة التوصيل",
        clientRequestId: "cancel-before-reactivation",
        physicalHeldConfirmed: true,
      },
      MANAGER,
    );

    const reactivateInput = {
      assignedUserId: 4,
      invoiceId: 100,
      partyId: 2,
      deliveryFee: "1750",
      feeCollection: "COURIER" as const,
      recipientName: "المستلم الجديد",
      recipientPhone: "07711111111",
      deliveryAddress: "العنوان الجديد",
      governorate: "بغداد",
      clientRequestId: "reactivate-invoice-100",
    };
    const reactivated = await dispatchInvoiceToDelivery(reactivateInput, SALES);
    expect(reactivated.consignmentId).toBe(first.consignmentId);
    expect(reactivated.consignmentNumber).toBe(first.consignmentNumber);
    expect(reactivated.reactivated).toBe(true);

    const replay = await dispatchInvoiceToDelivery(reactivateInput, SALES);
    expect(replay.consignmentId).toBe(first.consignmentId);
    expect(replay.idempotentReplay).toBe(true);

    const cn = (
      await db()
        .select()
        .from(s.deliveryConsignments)
        .where(eq(s.deliveryConsignments.id, first.consignmentId))
    )[0];
    expect(cn).toMatchObject({
      partyId: 2,
      assignedUserId: 4,
      status: "DISPATCHED",
      parcelStatus: "OUT_FOR_DELIVERY",
      moneyStatus: "UNSETTLED",
      recipientName: "المستلم الجديد",
      recipientPhone: "07711111111",
      deliveryAddress: "العنوان الجديد",
      governorate: "baghdad",
      cancellationReason: null,
      cancelledBy: null,
    });
    expect(cn.cancelledAt).toBeNull();
    expect(String(cn.deliveryFee)).toBe("1750.00");

    const ledger = await db()
      .select()
      .from(s.deliveryLedgerEntries)
      .where(eq(s.deliveryLedgerEntries.consignmentId, first.consignmentId));
    expect(
      ledger.map((row) => [
        Number(row.partyId),
        row.entryType,
        String(row.amount),
      ]),
    ).toEqual([
      [1, "COD_ASSIGNED", "10000.00"],
      [1, "COD_RELEASED", "10000.00"],
      [2, "COD_ASSIGNED", "10000.00"],
    ]);
    expect(
      await db()
        .select()
        .from(s.deliveryConsignments)
        .where(eq(s.deliveryConsignments.invoiceId, 100)),
    ).toHaveLength(1);
    expect(
      await db()
        .select()
        .from(s.deliveryEvents)
        .where(
          and(
            eq(s.deliveryEvents.consignmentId, first.consignmentId),
            eq(s.deliveryEvents.eventType, "ASSIGNMENT_REACTIVATED"),
          ),
        ),
    ).toHaveLength(1);
  });

  it("يمنع الفاتورة SUPERSEDED", async () => {
    await seedInvoice(101, "SUPERSEDED");
    await expect(dispatch(101, 1, "dispatch-superseded-101")).rejects.toThrow(
      /مستبدلة/,
    );
    expect(
      await db()
        .select()
        .from(s.deliveryConsignments)
        .where(eq(s.deliveryConsignments.invoiceId, 101)),
    ).toHaveLength(0);
  });

  it("بوابة الراوتر تمنع sales_rep من إسناد الفاتورة وتقصر الإسناد على الكاشير والمدير", async () => {
    await seedInvoice(102);
    // 1. مبيعات (sales_rep) مرفوض
    await expect(
      caller("sales_rep", null).delivery.dispatchInvoice({
        invoiceId: 102,
        partyId: 1,
        clientRequestId: "router-sales-denied-dispatch-102",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2. كاشير (cashier) مسموح
    const cashierAllowed = await caller("cashier", null, 6).delivery.dispatchInvoice({
      assignedUserId: 3,
      invoiceId: 102,
      partyId: 1,
      clientRequestId: "router-cashier-dispatch-102",
    });
    expect(cashierAllowed.invoiceId).toBe(102);

    // 3. كاشير مسحوب الصلاحية مرفوض
    await seedInvoice(103);
    await expect(
      caller("cashier", { store: "NONE", sales: "NONE" }, 6).delivery.dispatchInvoice({
        invoiceId: 103,
        partyId: 1,
        clientRequestId: "router-denied-dispatch-103",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 4. مدير (manager) مسموح
    const managerAllowed = await caller("manager", null, 1).delivery.dispatchInvoice({
      assignedUserId: 3,
      invoiceId: 103,
      partyId: 1,
      clientRequestId: "router-manager-dispatch-103",
    });
    expect(managerAllowed.invoiceId).toBe(103);
  });

  it("بوابة الراوتر تمنع sales_rep من الإسناد بالباركود وتسمح للكاشير والمدير", async () => {
    await seedInvoice(104);
    // sales_rep مرفوض
    await expect(
      caller("sales_rep", null).delivery.dispatchByBarcode({
        barcode: "INV-CANCEL-104",
        partyId: 1,
        clientRequestId: "router-sales-barcode-denied-104",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // cashier مسموح
    const cashierBarcode = await caller("cashier", null, 6).delivery.dispatchByBarcode({
      assignedUserId: 3,
      barcode: "INV-CANCEL-104",
      partyId: 1,
      clientRequestId: "router-cashier-barcode-104",
    });
    expect(cashierBarcode.sourceType).toBe("INVOICE");
  });

  it("بوابة الراوتر تسمح للكاشير بإلغاء الإسناد وتحترم السحب الصريح وتمنع sales_rep", async () => {
    await seedInvoice(105);
    const dispatched = await dispatch(105, 1, "dispatch-router-105");

    // sales_rep مرفوض
    await expect(
      caller("sales_rep", null).delivery.cancelAssignment({
        consignmentId: dispatched.consignmentId,
        reason: "محاولة إلغاء من مبيعات",
        clientRequestId: "router-sales-cancel-denied-105",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const cancelled = await caller("cashier", null, 6).delivery.cancelAssignment({
      consignmentId: dispatched.consignmentId,
      reason: "إلغاء كاشير عبر الراوتر",
      clientRequestId: "router-cashier-cancel-105",
      physicalHeldConfirmed: true,
    });
    expect(cancelled.consignmentId).toBe(dispatched.consignmentId);

    await seedInvoice(106);
    const dispatched2 = await dispatch(106, 1, "dispatch-router-106");
    await expect(
      caller("cashier", { store: "NONE", sales: "NONE" }, 6).delivery.cancelAssignment({
        consignmentId: dispatched2.consignmentId,
        reason: "محاولة كاشير مسحوبة صلاحيته",
        clientRequestId: "router-denied-cashier-cancel-106",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("بوابات الراوتر ترفض الصلاحيات الجزئية (store=READ) والأدوار غير المصرح بها لمسارات الإسناد والإلغاء", async () => {
    await seedInvoice(107);
    const dispatched = await dispatch(107, 1, "dispatch-router-107");

    // 1. كاشير بصلاحية جزئية store=READ مرفوض في الإسناد والإلغاء وإعادة الإسناد
    await expect(
      caller("cashier", { store: "READ" }, 6).delivery.dispatchInvoice({
        invoiceId: 107,
        partyId: 1,
        clientRequestId: "router-partial-cashier-dispatch-107",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      caller("cashier", { store: "READ" }, 6).delivery.dispatchByBarcode({
        barcode: "INV-CANCEL-107",
        partyId: 1,
        clientRequestId: "router-partial-cashier-barcode-107",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      caller("cashier", { store: "READ" }, 6).delivery.cancelAssignment({
        consignmentId: dispatched.consignmentId,
        reason: "إلغاء بكاشير صلاحيته جزئية",
        clientRequestId: "router-partial-cashier-cancel-107",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      caller("cashier", { store: "READ" }, 6).delivery.reassignConsignment({
        partyId: 2,
        consignmentId: dispatched.consignmentId,
        clientRequestId: "router-partial-cashier-reassign-107",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2. محاسب (accountant - قالبه store=READ) مرفوض في الإسناد والإلغاء
    await expect(
      caller("accountant", null, 7).delivery.dispatchInvoice({
        invoiceId: 107,
        partyId: 1,
        clientRequestId: "router-accountant-dispatch-107",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      caller("accountant", null, 7).delivery.cancelAssignment({
        consignmentId: dispatched.consignmentId,
        reason: "محاولة إلغاء من محاسب",
        clientRequestId: "router-accountant-cancel-107",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 3. موظف مبيعات باستثناء جزئي store=READ مرفوض أيضاً
    await expect(
      caller("sales_rep", { store: "READ" }, 2).delivery.dispatchInvoice({
        invoiceId: 107,
        partyId: 1,
        clientRequestId: "router-sales-partial-dispatch-107",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      caller("sales_rep", { store: "READ" }, 2).delivery.cancelAssignment({
        consignmentId: dispatched.consignmentId,
        reason: "محاولة إلغاء من مبيعات بـ store=READ",
        clientRequestId: "router-sales-partial-cancel-107",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 4. موظف استقبال مخصص (reception_clerk: baseRole=cashier مع تقييد sales=READ, pos=NONE و store=FULL) مسموح
    const clerkCancel = await caller("cashier", { sales: "READ", pos: "NONE" }, 6).delivery.cancelAssignment({
      consignmentId: dispatched.consignmentId,
      reason: "إلغاء بواسطة موظف استقبال مصرح",
      clientRequestId: "router-clerk-cancel-107",
      physicalHeldConfirmed: true,
    });
    expect(clerkCancel.consignmentId).toBe(dispatched.consignmentId);
  });

  it("بوابات الراوتر تمنع sales_rep من إعادة الإسناد ومن إنشاء بيع بتوصيل في sales.create", async () => {
    await seedInvoice(108);
    const dispatched = await dispatch(108, 1, "dispatch-router-108");

    // 1. reassignConsignment تمنع sales_rep
    await expect(
      caller("sales_rep", null).delivery.reassignConsignment({
        partyId: 2,
        consignmentId: dispatched.consignmentId,
        clientRequestId: "router-sales-reassign-denied-108",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // وتسمح للكاشير
    const reassigned = await caller("cashier", null, 6).delivery.reassignConsignment({
      partyId: 1,
      consignmentId: dispatched.consignmentId,
      clientRequestId: "router-cashier-reassign-108",
    });
    expect(reassigned.consignmentId).toBe(dispatched.consignmentId);

    // 2. sales.create مع حمولة delivery ترفض sales_rep فورياً
    await expect(
      caller("sales_rep", null).sales.create({
        branchId: 1,
        customerId: 1,
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        delivery: { partyId: 1, fee: "1500", recipientPhone: "07701234567" },
        clientRequestId: "sales-create-denied-rep-108",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("ذرية إسناد وإلغاء التوصيل في استعلامات المبيعات (Sales Queries Atomicity)", () => {
  it("تنقية كاملة لبيانات التوصيل من sales.get و sales.list و sales.listPage عند إلغاء الإسناد مع إتاحة إعادة التنشيط", async () => {
    await seedInvoice(100);
    const api = caller("manager", null);

    // 1. قبل الإسناد: الفاتورة بلا أي بيانات توصيل وتظهر في delivery === NONE
    const initialGet = await api.sales.get({ invoiceId: 100 });
    expect(initialGet.consignmentId).toBeNull();
    expect(initialGet.consignmentNumber).toBeNull();
    expect(initialGet.consignmentStatus).toBeNull();
    expect(initialGet.courierName).toBeNull();
    expect(initialGet.courierFee).toBeNull();
    expect(initialGet.deliveryPartyId).toBeNull();

    const initialListNone = await api.sales.list({ delivery: "NONE" });
    expect(initialListNone.some((inv: any) => inv.id === 100)).toBe(true);

    // 2. بعد الإسناد: تظهر بيانات التوصيل كاملة وتختفي من delivery === NONE
    const dispatched = await dispatch(100, 1, "dispatch-test-atomicity-100");
    const getAfterDispatch = await api.sales.get({ invoiceId: 100 });
    expect(getAfterDispatch.consignmentId).toBe(dispatched.consignmentId);
    expect(getAfterDispatch.consignmentNumber).toBe(dispatched.consignmentNumber);
    expect(getAfterDispatch.consignmentStatus).toBe("DISPATCHED");
    expect(getAfterDispatch.courierName).toBe("مندوب أول");
    expect(Number(getAfterDispatch.courierFee)).toBe(1000);
    expect(getAfterDispatch.deliveryPartyId).toBe(1);

    const listDispatched = await api.sales.list({ delivery: "OPEN" });
    expect(listDispatched.some((inv: any) => inv.id === 100)).toBe(true);

    const listNoneAfterDispatch = await api.sales.list({ delivery: "NONE" });
    expect(listNoneAfterDispatch.some((inv: any) => inv.id === 100)).toBe(false);

    // 3. عند إلغاء الإسناد: تعود الفاتورة ذرّياً نقية تماماً من أي تسريب لبيانات الإسناد الملغى
    await cancelDeliveryAssignment(
      {
        consignmentId: dispatched.consignmentId,
        reason: "إلغاء الإسناد للتجربة الذرية",
        clientRequestId: "cancel-atomicity-100",
        physicalHeldConfirmed: true,
      },
      MANAGER,
    );

    // 3.1 sales.get
    const getAfterCancel = await api.sales.get({ invoiceId: 100 });
    expect(getAfterCancel.consignmentId).toBeNull();
    expect(getAfterCancel.consignmentNumber).toBeNull();
    expect(getAfterCancel.consignmentStatus).toBeNull();
    expect(getAfterCancel.courierName).toBeNull();
    expect(getAfterCancel.courierFee).toBeNull();
    expect(getAfterCancel.courierFeeCollection).toBeNull();
    expect(getAfterCancel.deliveryPartyId).toBeNull();

    // 3.2 sales.list
    const listAfterCancelNone = await api.sales.list({ delivery: "NONE" });
    expect(listAfterCancelNone.some((inv: any) => inv.id === 100)).toBe(true);

    const listAfterCancelDispatched = await api.sales.list({ delivery: "OPEN" });
    expect(listAfterCancelDispatched.some((inv: any) => inv.id === 100)).toBe(false);

    // 3.3 sales.listPage
    const listPageAfterCancel = await api.sales.listPage({
      delivery: "NONE",
      page: 1,
      pageSize: 10,
    });
    const foundPageItem = listPageAfterCancel.rows.find((inv: any) => inv.id === 100);
    expect(foundPageItem).toBeDefined();
    expect(foundPageItem.consignmentId).toBeNull();
    expect(foundPageItem.consignmentStatus).toBeNull();
    expect(foundPageItem.deliveryPartyName).toBeNull();

    // 4. إعادة الإسناد لجهة أخرى: يتم التنشيط الذري وتعود البيانات بالجهة الجديدة
    await dispatchInvoiceToDelivery(
      {
        assignedUserId: 4,
        invoiceId: 100,
        partyId: 2,
        deliveryFee: "3000",
        feeCollection: "COURIER",
        recipientName: "المستلم",
        recipientPhone: "07700000000",
        deliveryAddress: "الكرادة",
        clientRequestId: "redispatch-atomicity-100",
      },
      SALES,
    );

    const getAfterReactivate = await api.sales.get({ invoiceId: 100 });
    expect(getAfterReactivate.consignmentId).toBe(dispatched.consignmentId);
    expect(getAfterReactivate.consignmentStatus).toBe("DISPATCHED");
    expect(getAfterReactivate.courierName).toBe("مندوب ثان");
    expect(Number(getAfterReactivate.courierFee)).toBe(3000);
    expect(getAfterReactivate.courierFeeCollection).toBe("COURIER");
    expect(getAfterReactivate.deliveryPartyId).toBe(2);
  });
});

describe("توافق بوابات الواجهة مع صلاحيات كاشير الاستقبال والإدارة للإسناد والإلغاء", () => {
  it("بوّابة الواجهة (moduleAccessAllowed مع store=FULL و [manager, cashier]) تعزل الأدوار غير المصرح بها وتسمح للكاشير والإدارة فقط", () => {
    // الأدوار المسموحة افتراضياً
    expect(moduleAccessAllowed("admin", null, "store", "FULL", ["manager", "cashier"])).toBe(true);
    expect(moduleAccessAllowed("manager", null, "store", "FULL", ["manager", "cashier"])).toBe(true);
    expect(moduleAccessAllowed("cashier", null, "store", "FULL", ["manager", "cashier"])).toBe(true);

    // مندوب المبيعات وسائر الأدوار غير الإدارية وغير كاشير مرفوضون افتراضياً
    expect(moduleAccessAllowed("sales_rep", null, "store", "FULL", ["manager", "cashier"])).toBe(false);
    expect(moduleAccessAllowed("accountant", null, "store", "FULL", ["manager", "cashier"])).toBe(false);
    expect(moduleAccessAllowed("warehouse", null, "store", "FULL", ["manager", "cashier"])).toBe(false);
    expect(moduleAccessAllowed("purchasing", null, "store", "FULL", ["manager", "cashier"])).toBe(false);
    expect(moduleAccessAllowed("print_operator", null, "store", "FULL", ["manager", "cashier"])).toBe(false);
    expect(moduleAccessAllowed("courier", null, "store", "FULL", ["manager", "cashier"])).toBe(false);
    expect(moduleAccessAllowed("user", null, "store", "FULL", ["manager", "cashier"])).toBe(false);

    // سحب صلاحية المتجر من الكاشير أو المدير يرفضهما
    expect(moduleAccessAllowed("cashier", { store: "NONE" }, "store", "FULL", ["manager", "cashier"])).toBe(false);
    expect(moduleAccessAllowed("cashier", { store: "READ" }, "store", "FULL", ["manager", "cashier"])).toBe(false);
    expect(moduleAccessAllowed("manager", { store: "NONE" }, "store", "FULL", ["manager", "cashier"])).toBe(false);

    // منح صريح صادر من الإدارة لـ store=FULL يفتح البوابة
    expect(moduleAccessAllowed("sales_rep", { store: "FULL" }, "store", "FULL", ["manager", "cashier"])).toBe(true);
  });
});

describe("إلغاء إسناد إرسالية مرتبطة بطلب متجر إلكتروني مضى على إنشائه أكثر من 24 ساعة (معالجة حارس حجز المخزون)", () => {
  it("ينجح في إلغاء الإسناد عندما يكون مصدر الإرسالية ONLINE_ORDER ومضى على إنشائه أكثر من 24 ساعة", async () => {
    const d = db();

    const now = Date.now();
    const orderDate = new Date(now - 36 * 3600 * 1000); // قبل 36 ساعة
    const expiredReservation = new Date(now - 12 * 3600 * 1000); // انتهت قبل 12 ساعة

    // فاتورة للطلب
    await seedInvoice(301);

    // طلب متجر إلكتروني تم شحنه سابقاً
    await d.insert(s.onlineOrders).values({
      id: 301,
      orderNumber: "ORD-100301",
      customerId: 1,
      branchId: 1,
      invoiceId: 301,
      orderDate,
      reservationExpiresAt: expiredReservation,
      subtotal: "25000.00",
      shippingCost: "5000.00",
      taxAmount: "0.00",
      total: "30000.00",
      status: "SHIPPED",
      deliveryPartyId: 1,
    });
    await d.insert(s.onlineOrderItems).values({ onlineOrderId: 301, variantId: 1, productUnitId: 1,
      quantity: "4", baseQuantity: 4, unitPrice: "6250.00", total: "25000.00" });
    expect((await loadVariantAvailability(d, 1, [1])).get(1)).toMatchObject({
      onHandBase: 25, reservedBase: 0, availableBase: 25,
    });

    // إرسالية توصيل مرتبطة بالطلب
    await d.insert(s.deliveryConsignments).values({
      id: 301,
      consignmentNumber: "CN-1-20261010-00301",
      branchId: 1,
      partyId: 1,
      invoiceId: 301,
      sourceType: "ONLINE_ORDER",
      sourceId: 301,
      codAmount: "30000.00",
      collectedAmount: "0.00",
      parcelStatus: "OUT_FOR_DELIVERY",
      status: "DISPATCHED",
      dispatchedBy: 6,
    });

    // إلغاء إسناد التوصيل بواسطة الكاشير
    const result = await cancelDeliveryAssignment(
      {
        consignmentId: 301,
        reason: "خطأ في الإسناد للمندوب",
        clientRequestId: "cancel-online-ord-301",
        physicalHeldConfirmed: true,
      },
      CASHIER,
    );

    expect(result.consignmentId).toBe(301);

    // التحقق من حالة الإرسالية
    const updatedCn = (
      await d.select().from(s.deliveryConsignments).where(eq(s.deliveryConsignments.id, 301)).limit(1)
    )[0];
    expect(updatedCn.status).toBe("CANCELLED");
    expect(updatedCn.parcelStatus).toBe("CANCELLED");
    expect(updatedCn.cancellationReason).toBe("خطأ في الإسناد للمندوب");

    // التحقق من عودة الطلب الإلكتروني لحالة PROCESSING وتجديد مهلة الحجز
    const updatedOrder = (
      await d.select().from(s.onlineOrders).where(eq(s.onlineOrders.id, 301)).limit(1)
    )[0];
    expect(updatedOrder.status).toBe("PROCESSING");
    expect(updatedOrder.deliveryPartyId).toBeNull();
    expect(updatedOrder.reservationExpiresAt).toBeDefined();
    expect(new Date(updatedOrder.reservationExpiresAt!).getTime()).toBeGreaterThan(now);
    expect((await loadVariantAvailability(d, 1, [1])).get(1)).toMatchObject({
      onHandBase: 25, reservedBase: 0, availableBase: 25,
    });

    const reassigned = await dispatchOnlineOrder({ onlineOrderId: 301, partyId: 2, assignedUserId: 4 }, MANAGER);
    expect(reassigned.invoiceId).toBe(301);
    expect((await loadVariantAvailability(d, 1, [1])).get(1)).toMatchObject({
      onHandBase: 25, reservedBase: 0, availableBase: 25,
    });
  });

  it("ينجح في إلغاء الإسناد عندما يكون مصدر الإرسالية INVOICE مرتبطة بطلب متجر إلكتروني منتهي الحجز", async () => {
    const d = db();

    const now = Date.now();
    const orderDate = new Date(now - 48 * 3600 * 1000);
    const expiredReservation = new Date(now - 24 * 3600 * 1000);

    await seedInvoice(302);

    await d.insert(s.onlineOrders).values({
      id: 302,
      orderNumber: "ORD-100302",
      customerId: 1,
      branchId: 1,
      invoiceId: 302,
      orderDate,
      reservationExpiresAt: expiredReservation,
      subtotal: "40000.00",
      shippingCost: "5000.00",
      taxAmount: "0.00",
      total: "45000.00",
      status: "SHIPPED",
      deliveryPartyId: 1,
    });

    await d.insert(s.deliveryConsignments).values({
      id: 302,
      consignmentNumber: "CN-1-20261010-00302",
      branchId: 1,
      partyId: 1,
      invoiceId: 302,
      sourceType: "INVOICE",
      sourceId: 302,
      codAmount: "45000.00",
      collectedAmount: "0.00",
      parcelStatus: "ASSIGNED",
      status: "DISPATCHED",
      dispatchedBy: 6,
    });

    const result = await cancelDeliveryAssignment(
      {
        consignmentId: 302,
        reason: "العميل يرغب بالاستلام من الفرع",
        clientRequestId: "cancel-online-ord-302",
        physicalHeldConfirmed: true,
      },
      CASHIER,
    );

    expect(result.consignmentId).toBe(302);

    const updatedOrder = (
      await d.select().from(s.onlineOrders).where(eq(s.onlineOrders.id, 302)).limit(1)
    )[0];
    expect(updatedOrder.status).toBe("PROCESSING");
    expect(updatedOrder.deliveryPartyId).toBeNull();
    expect(new Date(updatedOrder.reservationExpiresAt!).getTime()).toBeGreaterThan(now);
  });

  it("يحلّ البحث بالباركود للمعاملة الموحدة (100034 / ORD-100034 / CN-100034 / INV-100034) دون خطأ غموض عندما تشترك الفاتورة والإرسالية وطلب المتجر بالرقم الأساسي", async () => {
    const d = db();
    await d.insert(s.invoices).values({
      id: 303,
      invoiceNumber: "100034",
      sourceType: "ONLINE",
      sourceId: "online-dispatch:303",
      branchId: 1,
      customerId: 1,
      priceTier: "RETAIL",
      subtotal: "40000.00",
      taxAmount: "0.00",
      discountAmount: "0.00",
      total: "45000.00",
      costTotal: "20000.00",
      paidAmount: "0.00",
      returnedTotal: "0.00",
      status: "PENDING",
      createdBy: 6,
    });

    await d.insert(s.onlineOrders).values({
      id: 303,
      orderNumber: "ORD-100034",
      customerId: 1,
      branchId: 1,
      invoiceId: 303,
      subtotal: "40000.00",
      shippingCost: "5000.00",
      taxAmount: "0.00",
      total: "45000.00",
      status: "SHIPPED",
      deliveryPartyId: 1,
    });

    await d.insert(s.deliveryConsignments).values({
      id: 303,
      consignmentNumber: "100034",
      branchId: 1,
      partyId: 1,
      invoiceId: 303,
      sourceType: "ONLINE_ORDER",
      sourceId: 303,
      codAmount: "45000.00",
      collectedAmount: "0.00",
      parcelStatus: "ASSIGNED",
      status: "DISPATCHED",
      dispatchedBy: 6,
    });

    const api = caller("cashier", null, 6);

    const byBare = await api.workOrders.getByNumber({ orderNumber: "100034" });
    expect(byBare).toMatchObject({
      kind: "onlineOrder",
      id: 303,
      orderNumber: "ORD-100034",
      activeConsignment: expect.objectContaining({
        id: 303,
        consignmentNumber: "100034",
      }),
    });

    const byOrd = await api.workOrders.getByNumber({ orderNumber: "ORD-100034" });
    expect(byOrd).toMatchObject({
      kind: "onlineOrder",
      id: 303,
      orderNumber: "ORD-100034",
    });

    const byCn = await api.workOrders.getByNumber({ orderNumber: "CN-100034" });
    expect(byCn).toMatchObject({
      kind: "onlineOrder",
      id: 303,
      orderNumber: "ORD-100034",
      activeConsignment: expect.objectContaining({
        id: 303,
        consignmentNumber: "100034",
      }),
    });

    const byInv = await api.workOrders.getByNumber({ orderNumber: "INV-100034" });
    expect(byInv).toMatchObject({
      kind: "invoice",
      id: 303,
      orderNumber: "100034",
      activeConsignment: expect.objectContaining({
        id: 303,
        consignmentNumber: "100034",
      }),
    });
  });

  it("يتتبّع الفاتورة المستبدلة بالتصحيح (SUPERSEDED) ويطويها مع الإرسالية المعاد ربطها عند المسح بالرقم الأساسي أو INV-", async () => {
    const d = db();
    await d.insert(s.invoices).values({
      id: 304,
      invoiceNumber: "100040",
      sourceType: "POS",
      branchId: 1,
      customerId: 1,
      priceTier: "RETAIL",
      subtotal: "25000.00",
      taxAmount: "0.00",
      discountAmount: "0.00",
      total: "25000.00",
      costTotal: "10000.00",
      paidAmount: "0.00",
      returnedTotal: "0.00",
      status: "SUPERSEDED",
      createdBy: 6,
    });
    await d.insert(s.invoices).values({
      id: 305,
      invoiceNumber: "100040-1",
      sourceType: "POS",
      branchId: 1,
      customerId: 1,
      priceTier: "RETAIL",
      subtotal: "30000.00",
      taxAmount: "0.00",
      discountAmount: "0.00",
      total: "30000.00",
      costTotal: "12000.00",
      paidAmount: "0.00",
      returnedTotal: "0.00",
      status: "PENDING",
      correctionOfInvoiceId: 304,
      createdBy: 6,
    });
    await d
      .update(s.invoices)
      .set({ correctedByInvoiceId: 305 })
      .where(eq(s.invoices.id, 304));

    await d.insert(s.deliveryConsignments).values({
      id: 304,
      consignmentNumber: "100040",
      branchId: 1,
      partyId: 1,
      invoiceId: 305,
      sourceType: "INVOICE",
      sourceId: 305,
      codAmount: "30000.00",
      collectedAmount: "0.00",
      parcelStatus: "ASSIGNED",
      status: "DISPATCHED",
      dispatchedBy: 6,
    });

    const api = caller("cashier", null, 6);

    const byBare = await api.workOrders.getByNumber({ orderNumber: "100040" });
    expect(byBare).toMatchObject({
      kind: "invoice",
      id: 305,
      orderNumber: "100040-1",
      activeConsignment: expect.objectContaining({
        id: 304,
        consignmentNumber: "100040",
      }),
    });

    const byInv = await api.workOrders.getByNumber({ orderNumber: "INV-100040" });
    expect(byInv).toMatchObject({
      kind: "invoice",
      id: 305,
      orderNumber: "100040-1",
      activeConsignment: expect.objectContaining({
        id: 304,
        consignmentNumber: "100040",
      }),
    });
  });

  it("يفضّل الإرسالية النشطة (100041-1) على الإرسالية السابقة المنتهية (100041) عند استلام المرتجع بالباركود دون تضارب", async () => {
    const d = db();
    await d.insert(s.invoices).values([
      {
        id: 306,
        invoiceNumber: "100041",
        sourceType: "WORKORDER",
        sourceId: "WO-306",
        branchId: 1,
        customerId: 1,
        priceTier: "RETAIL",
        subtotal: "15000.00",
        taxAmount: "0.00",
        discountAmount: "0.00",
        total: "15000.00",
        costTotal: "8000.00",
        paidAmount: "0.00",
        returnedTotal: "15000.00",
        status: "RETURNED",
        createdBy: 6,
      },
      {
        id: 307,
        invoiceNumber: "100041-1",
        sourceType: "WORKORDER",
        sourceId: "WO-306:R1",
        branchId: 1,
        customerId: 1,
        priceTier: "RETAIL",
        subtotal: "15000.00",
        taxAmount: "0.00",
        discountAmount: "0.00",
        total: "15000.00",
        costTotal: "8000.00",
        paidAmount: "0.00",
        returnedTotal: "0.00",
        status: "PENDING",
        createdBy: 6,
      },
    ]);

    await d.insert(s.workOrders).values({
      id: 306,
      orderNumber: "100041",
      branchId: 1,
      customerId: 1,
      title: "مطبوعات تجارية",
      quantity: 1,
      salePrice: "15000.00",
      deposit: "0.00",
      status: "READY",
      invoiceId: 307,
      reopenSeq: 1,
      createdBy: 6,
    });

    await d.insert(s.deliveryConsignments).values([
      {
        id: 306,
        consignmentNumber: "100041",
        branchId: 1,
        partyId: 1,
        invoiceId: 306,
        workOrderId: 306,
        sourceType: "WORK_ORDER",
        sourceId: 306,
        codAmount: "15000.00",
        collectedAmount: "0.00",
        parcelStatus: "RETURNED",
        status: "RETURNED",
        dispatchedBy: 6,
      },
      {
        id: 307,
        consignmentNumber: "100041-1",
        branchId: 1,
        partyId: 2,
        invoiceId: 307,
        workOrderId: 306,
        sourceType: "WORK_ORDER",
        sourceId: 1000000306,
        codAmount: "15000.00",
        collectedAmount: "0.00",
        parcelStatus: "OUT_FOR_DELIVERY",
        status: "DISPATCHED",
        dispatchedBy: 6,
      },
    ]);

    await d.insert(s.deliveryLedgerEntries).values({
      consignmentId: 307,
      partyId: 2,
      branchId: 1,
      entryType: "COD_ASSIGNED",
      amount: "15000.00",
      eventKey: "CN:307:COD_ASSIGNED",
      actorUserId: 6,
    });
    await d
      .update(s.deliveryParties)
      .set({ currentBalance: "15000.00" })
      .where(eq(s.deliveryParties.id, 2));

    const returned = await returnByBarcode(
      { barcode: "100041", returnReason: "رفض الاستلام" },
      CASHIER,
    );
    expect(returned).toMatchObject({
      consignmentId: 307,
      consignmentNumber: "100041-1",
      invoiceId: 307,
    });
  });
});



