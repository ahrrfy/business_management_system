// كشوف الحساب بفترة + رصيد مُرحَّل (B1) — اختبارات تكاملية ضد قاعدة الاختبار:
//   ١) الرصيد المُرحَّل = قيد OPENING + نشاط ما قبل الفترة (فواتير − صافي دفعات).
//   ٢) الفترة تقصّ المستندات على تاريخها هي (دفعة حديثة على فاتورة قديمة تظهر).
//   ٣) السندات المستقلّة (بلا فاتورة) تظهر في الكشف وتؤثّر في المُرحَّل باتجاهها.
//   ٤) بلا from/to ⇒ السلوك القديم نفسه (توافق رجعي).
//   ٥) المورد بالمثل: orderDate للأوامر، entryDate لدفعات PAYMENT_OUT، وDRAFT لا يلتزم.
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { createPurchaseOrder } from "../purchaseService";
import { receivePurchase } from "./helpers/legacyReceiveFixture";
import { createSale, processPayment } from "../saleService";
import { returnSale } from "../returnService";
import { money } from "../money";
import { approveVoucher, createVoucher as createVoucherService } from "../voucherService";
import { getCustomerStatement, getSupplierStatement } from "../reportsService";
import {
  decidePurchaseOrderControl,
  submitPurchaseOrderForApproval,
} from "../purchase/controls";

const actor = { userId: 1, branchId: 1 };
const owner = { userId: 2, branchId: 1, role: "manager" as const };
let voucherRequestSeq = 0;

async function createVoucher(
  input: Parameters<typeof createVoucherService>[0],
  requestActor: Parameters<typeof createVoucherService>[1],
) {
  return createVoucherService(
    {
      ...input,
      clientRequestId: input.clientRequestId ?? `statement-period:${++voucherRequestSeq}`,
    },
    requestActor,
  );
}

const TABLES = [
  "purchaseOrderControlRequests",
  "purchaseOrderRequisitionAllocations",
  "purchaseOrderRevisionItems",
  "purchaseOrderRevisions",
  "accountingEntries",
  "receipts",
  "inventoryMovements",
  "invoiceItems",
  "invoices",
  "branchStock",
  "productPrices",
  "productUnits",
  "productVariants",
  "products",
  "purchaseOrderItems",
  "purchaseOrders",
  "shifts",
  "customers",
  "suppliers",
  "branches",
  "users",
];

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set for tests");
  return d;
}

async function reset() {
  const d = db();
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const t of TABLES) await d.execute(sql.raw(`TRUNCATE TABLE \`${t}\``));
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
}

async function seedBase() {
  const d = db();
  await d.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
    { id: 2, name: "فرع المبيعات", code: "SALES", type: "SALES" },
  ]);
  await d.insert(s.users).values([
    { id: 1, openId: "local_test", name: "admin", role: "admin", loginMethod: "local", branchId: 1 },
    { id: 2, openId: "statement_owner", name: "owner", role: "manager", loginMethod: "local", branchId: 1, isOwner: true },
  ]);
  await d.insert(s.products).values({ id: 1, name: "قلم" });
  await d.insert(s.productVariants).values({ id: 1, productId: 1, sku: "PEN-1", costPrice: "4.00" });
  await d.insert(s.productUnits).values([
    { id: 1, variantId: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true },
    { id: 2, variantId: 1, unitName: "درزن", conversionFactor: "12", isBaseUnit: false },
  ]);
  await d.insert(s.productPrices).values([
    { productUnitId: 1, priceTier: "RETAIL", price: "10.00" },
    { productUnitId: 2, priceTier: "RETAIL", price: "120.00" },
  ]);
  await d.insert(s.branchStock).values({ variantId: 1, branchId: 1, quantity: 1000 });
  // M5/M8: processPayment CASH يَلزم وردية مفتوحة (يُحلّ shiftId من وردية الموظّف).
  await d.insert(s.shifts).values({
    userId: 1, branchId: 1, status: 'OPEN',
    openedAt: new Date(),
    openGuard: '1:1', openingBalance: '0',
  });
  await d.insert(s.receipts).values({
    branchId: 1,
    cashBucket: "TREASURY",
    direction: "IN",
    amount: "1000000.00",
    paymentMethod: "CASH",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    referenceNumber: "TEST-STATEMENT-PERIOD-FUND",
    createdBy: 2,
  });
}

beforeEach(async () => {
  await reset();
  await seedBase();
});

/** تاريخ محلي YYYY-MM-DD قبل n يوماً — تواريخ نسبية كي لا تتعفّن الاختبارات مع الزمن. */
function ymdDaysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const OLD = ymdDaysAgo(100); // قبل بداية الفترة بكثير
const FROM = ymdDaysAgo(30); // بداية الفترة المختبَرة
const TODAY = ymdDaysAgo(0);

/** ترجيع فاتورة إلى الماضي (invoiceDate timestamp). */
async function backdateInvoice(invoiceId: number, ymd: string) {
  await db().update(s.invoices).set({ invoiceDate: new Date(`${ymd}T10:00:00`) }).where(eq(s.invoices.id, invoiceId));
}
/** ترجيع receipts فاتورة إلى الماضي (createdAt هو تاريخ الدفعة في الكشف). */
async function backdateInvoiceReceipts(invoiceId: number, ymd: string) {
  await db().update(s.receipts).set({ createdAt: new Date(`${ymd}T10:00:00`) }).where(eq(s.receipts.invoiceId, invoiceId));
}
/** ترجيع receipt واحد (سند مستقل) إلى الماضي. */
async function backdateReceipt(receiptId: number, ymd: string) {
  await db().update(s.receipts).set({ createdAt: new Date(`${ymd}T10:00:00`) }).where(eq(s.receipts.id, receiptId));
}

/** بيع آجل (ORDER) بعدد درازن — الدرزن 120.00. */
async function creditSale(customerId: number, dozens: string) {
  return createSale(
    { branchId: 1, customerId, sourceType: "ORDER", lines: [{ variantId: 1, productUnitId: 2, quantity: dozens }] },
    actor
  );
}

describe("كشف حساب العميل بفترة + رصيد مُرحَّل", () => {
  it.each(["50.00", "-50.00"])("كشف العميل بنهاية فقط يقص تصحيح الافتتاح اللاحق (%s) ويحفظ حدود اليوم وfrom والكشف الكامل", async (futureAdjustment) => {
    const liveOpening = money("125.00").plus(money(futureAdjustment));
    await db().insert(s.customers).values({ id: 1, name: "عميل حدود الافتتاح", defaultPriceTier: "RETAIL", creditLimit: "1000000.00", currentBalance: liveOpening.toFixed(2) });
    await db().insert(s.accountingEntries).values([
      { entryType: "OPENING", branchId: 1, customerId: 1, amount: "100.00", entryDate: new Date("2020-09-29T00:00:00Z"), dedupeKey: "OPENING:CUSTOMER:1:BEFORE" },
      { entryType: "OPENING", branchId: 1, customerId: 1, amount: "25.00", entryDate: new Date("2020-09-30T00:00:00Z"), dedupeKey: "OPENING:CUSTOMER:1:END" },
      { entryType: "OPENING", branchId: 1, customerId: 1, amount: futureAdjustment, entryDate: new Date("2020-10-01T00:00:00Z"), dedupeKey: "OPENING:CUSTOMER:1:NEXT" },
    ]);
    const sale = await creditSale(1, "1");
    await backdateInvoice(sale.invoiceId, "2020-09-30");

    const endOnly = (await getCustomerStatement(1, { to: "2020-09-30" }))!;
    expect(endOnly.summary.openingBalance).toBe("125.00");
    expect(endOnly.invoices.map((row) => row.id)).toEqual([sale.invoiceId]);
    expect(endOnly.payments).toHaveLength(0); // OPENING is seeded once, never duplicated as movement without from.
    expect(money(endOnly.summary.openingBalance).plus(money(endOnly.summary.totalSales)).toFixed(2)).toBe("245.00");
    expect(endOnly.summary.currentBalance).toBe(liveOpening.plus(money("120.00")).toFixed(2));

    const prior = (await getCustomerStatement(1, { to: "2020-09-29" }))!;
    expect(prior.summary.openingBalance).toBe("100.00");
    expect(prior.invoices).toHaveLength(0);
    const bounded = (await getCustomerStatement(1, { from: "2020-09-30", to: "2020-09-30" }))!;
    expect(bounded.summary.openingBalance).toBe("100.00");
    expect(bounded.payments.filter((row) => row.paymentMethod === "OPENING_ADJ")).toMatchObject([{ direction: "OUT", amount: "25.00" }]);
    const all = (await getCustomerStatement(1))!;
    expect(all.summary.openingBalance).toBe(liveOpening.toFixed(2));
    expect(all.summary.currentBalance).toBe(endOnly.summary.currentBalance);
    expect(all.payments).toHaveLength(0);
  });

  it("الرصيد المُرحَّل = قيد OPENING + فواتير سابقة − دفعات سابقة، والفترة تعرض فواتيرها فقط", async () => {
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });
    // قيد OPENING مستورد (import-integration): 1000 لصالحنا.
    await db().insert(s.accountingEntries).values({
      entryType: "OPENING", customerId: 1, amount: "1000.00",
      entryDate: new Date(`${OLD}T00:00:00`), dedupeKey: "OPENING:CUSTOMER:1",
    });
    // نشاط سابق للفترة: فاتورة 240 + دفعة 100.
    const saleA = await creditSale(1, "2"); // 240
    await processPayment({ invoiceId: saleA.invoiceId, amount: "100.00", method: "CASH" }, actor);
    await backdateInvoice(saleA.invoiceId, OLD);
    await backdateInvoiceReceipts(saleA.invoiceId, OLD);
    // نشاط داخل الفترة: فاتورة 120.
    await creditSale(1, "1"); // 120 الآن

    const stmt = await getCustomerStatement(1, { from: FROM });
    expect(stmt).not.toBeNull();
    // 1000 + 240 − 100 = 1140
    expect(stmt!.summary.openingBalance).toBe("1140.00");
    expect(stmt!.invoices).toHaveLength(1);
    expect(stmt!.invoices[0].total).toBe("120.00");
    expect(stmt!.summary.totalSales).toBe("120.00");
    expect(stmt!.payments).toHaveLength(0); // الدفعة قبل الفترة لا تُعرض ضمنها
  });

  it("الفترة تقصّ على تاريخ المستند نفسه: دفعة حديثة على فاتورة قديمة تظهر والفاتورة لا", async () => {
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });
    const saleA = await creditSale(1, "2"); // 240
    await backdateInvoice(saleA.invoiceId, OLD);
    // الدفعة الآن (داخل الفترة) على الفاتورة القديمة.
    await processPayment({ invoiceId: saleA.invoiceId, amount: "100.00", method: "CASH" }, actor);

    const stmt = await getCustomerStatement(1, { from: FROM, to: TODAY });
    expect(stmt!.invoices).toHaveLength(0);
    expect(stmt!.payments).toHaveLength(1);
    expect(stmt!.payments[0].amount).toBe("100.00");
    // الفاتورة قبل الفترة كاملة في المُرحَّل (الدفعة بعد from فلا تُخصم منه).
    expect(stmt!.summary.openingBalance).toBe("240.00");
  });

  it("السند المستقل يظهر في الكشف ويؤثّر في المُرحَّل باتجاهه (IN ينقص، OUT يزيد)", async () => {
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });
    const saleA = await creditSale(1, "2"); // 240
    await backdateInvoice(saleA.invoiceId, OLD);
    // سند قبض مستقل 50 (ينقص ذمته) + سند صرف مستقل 20 (يزيدها) — كلاهما قبل الفترة.
    const vIn = await createVoucher(
      { voucherType: "RECEIPT", branchId: 1, amount: "50.00", paymentMethod: "CASH", partyType: "CUSTOMER", partyId: 1, description: "دفعة على الحساب" },
      actor
    );
    const vOut = await createVoucher(
      { voucherType: "PAYMENT", branchId: 1, amount: "20.00", paymentMethod: "CASH", partyType: "CUSTOMER", partyId: 1, description: "صرف للعميل" },
      actor
    );
    await approveVoucher(vOut.receiptId, owner);

    // بلا فترة: السندان يظهران موسومَين مستقلَّين (إصلاح علّة غيابهما عن الكشف).
    const all = await getCustomerStatement(1);
    expect(all!.payments).toHaveLength(2);
    expect(all!.payments.every((p) => p.isStandalone)).toBe(true);
    expect(all!.payments.map((p) => p.voucherNumber).every((v) => v != null)).toBe(true);
    // بلا from: المُرحَّل = قيود OPENING فقط (لا قيود هنا).
    expect(all!.summary.openingBalance).toBe("0.00");

    // مع from وسندات قبل الفترة: 240 − 50 + 20 = 210.
    await backdateReceipt(vIn.receiptId, OLD);
    await backdateReceipt(vOut.receiptId, OLD);
    const stmt = await getCustomerStatement(1, { from: FROM });
    expect(stmt!.summary.openingBalance).toBe("210.00");
    expect(stmt!.payments).toHaveLength(0);
    expect(stmt!.invoices).toHaveLength(0);
  });

  it("بلا from/to: السلوك القديم نفسه (فواتير + دفعات + ملخّص) و openingBalance = OPENING فقط", async () => {
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });
    const sale = await creditSale(1, "2"); // 240
    await processPayment({ invoiceId: sale.invoiceId, amount: "100.00", method: "CASH" }, actor);

    const stmt = await getCustomerStatement(1);
    expect(stmt).not.toBeNull();
    expect(stmt!.invoices).toHaveLength(1);
    expect(stmt!.payments).toHaveLength(1);
    expect(stmt!.payments[0].direction).toBe("IN");
    expect(stmt!.payments[0].isStandalone).toBe(false);
    expect(stmt!.summary.totalSales).toBe("240.00");
    expect(stmt!.summary.totalPaid).toBe("100.00");
    expect(stmt!.summary.unpaid).toBe("140.00");
    expect(stmt!.summary.currentBalance).toBe("140.00");
    expect(stmt!.summary.openingBalance).toBe("0.00");
  });

  it("REP-06: الفاتورة المُرتجَعة جزئياً تكشف returnedTotal، والمتبقّي = total − paid − returned = 0 (لا متبقٍّ وهميّ)", async () => {
    await db().insert(s.customers).values({ id: 1, name: "عميل مرتجع", defaultPriceTier: "RETAIL", currentBalance: "0" });
    // بيع آجل درزنان = 240، ثم إرجاع درزن واحد (12 وحدة أساس = 120)، ثم سداد الصافي 120.
    const sale = await creditSale(1, "2"); // 240
    const item = (await db().select().from(s.invoiceItems).where(eq(s.invoiceItems.invoiceId, sale.invoiceId)))[0];
    await returnSale(
      { invoiceId: sale.invoiceId, lines: [{ invoiceItemId: Number(item.id), baseQuantity: 12 }], restock: true, refund: null },
      actor,
    );
    await processPayment({ invoiceId: sale.invoiceId, amount: "120.00", method: "CASH" }, actor);

    const stmt = await getCustomerStatement(1);
    expect(stmt).not.toBeNull();
    expect(stmt!.invoices).toHaveLength(1);
    const inv = stmt!.invoices[0];
    // الحقل الجديد مكشوف للواجهة.
    expect(inv.returnedTotal).toBe("120.00");
    expect(inv.total).toBe("240.00");
    expect(inv.paidAmount).toBe("120.00");
    // صيغة الواجهة الصحيحة: positiveDiff(total, paid + returned) = 240 − (120 + 120) = 0.
    const remaining = money(inv.total).sub(money(inv.paidAmount)).sub(money(inv.returnedTotal));
    expect((remaining.isNegative() ? money(0) : remaining).toFixed(2)).toBe("0.00");
    // الصيغة المعطوبة القديمة (total − paid وحدها) كانت تُظهر 120 وهميّاً — نوثّقها كحارس انحدار.
    expect(money(inv.total).sub(money(inv.paidAmount)).toFixed(2)).toBe("120.00");
    // الملخّص (REP-06) يستبعد المُرتجَع أصلاً — لا متبقّي ولا رصيد جارٍ.
    expect(stmt!.summary.unpaid).toBe("0.00");
    expect(stmt!.summary.currentBalance).toBe("0.00");
  });
});

describe("كشف حساب المورد بفترة + رصيد مُرحَّل", () => {
  it.each(["50.00", "-50.00"])("كشف المورد بنهاية فقط يقص تصحيح الافتتاح اللاحق (%s) ويحفظ حدود اليوم وfrom والكشف الكامل", async (futureAdjustment) => {
    const liveOpening = money("125.00").plus(money(futureAdjustment));
    const liveBalance = liveOpening.plus(money("120.00")).toFixed(2);
    await db().insert(s.suppliers).values({ id: 1, name: "مورد حدود الافتتاح", currentBalance: liveBalance });
    await db().insert(s.accountingEntries).values([
      { entryType: "OPENING", branchId: 1, supplierId: 1, amount: "100.00", entryDate: new Date("2020-09-29T00:00:00Z"), dedupeKey: "OPENING:SUPPLIER:1:BEFORE" },
      { entryType: "OPENING", branchId: 1, supplierId: 1, amount: "25.00", entryDate: new Date("2020-09-30T00:00:00Z"), dedupeKey: "OPENING:SUPPLIER:1:END" },
      { entryType: "OPENING", branchId: 1, supplierId: 1, amount: futureAdjustment, entryDate: new Date("2020-10-01T00:00:00Z"), dedupeKey: "OPENING:SUPPLIER:1:NEXT" },
      { entryType: "PURCHASE", branchId: 1, supplierId: 1, amount: "120.00", entryDate: new Date("2020-09-30T00:00:00Z"), dedupeKey: "STATEMENT:SUPPLIER:1:ORPHAN-PURCHASE" },
    ]);

    const endOnly = (await getSupplierStatement(1, { to: "2020-09-30" }))!;
    expect(endOnly.summary.openingBalance).toBe("125.00");
    expect(endOnly.payments).toMatchObject([{ entryType: "PURCHASE", amount: "120.00" }]);
    expect(endOnly.summary.unpaid).toBe("245.00");
    expect(endOnly.summary.currentBalance).toBe(liveBalance);
    const scoped = (await getSupplierStatement(1, { to: "2020-09-30", branchId: 1 }))!;
    expect(scoped.summary.openingBalance).toBe("125.00");
    expect(scoped.summary.currentBalance).toBe("245.00");

    const prior = (await getSupplierStatement(1, { to: "2020-09-29" }))!;
    expect(prior.summary.openingBalance).toBe("100.00");
    expect(prior.payments).toHaveLength(0);
    const bounded = (await getSupplierStatement(1, { from: "2020-09-30", to: "2020-09-30" }))!;
    expect(bounded.summary.openingBalance).toBe("100.00");
    expect(bounded.payments.filter((row) => row.entryType === "OPENING")).toMatchObject([{ amount: "25.00" }]);
    const all = (await getSupplierStatement(1))!;
    expect(all.summary.openingBalance).toBe(liveOpening.toFixed(2));
    expect(all.summary.currentBalance).toBe(liveBalance);
    expect(all.payments).toHaveLength(1);
  });

  async function approvePurchaseOrder(po: Awaited<ReturnType<typeof createPurchaseOrder>>) {
    const submitted = await submitPurchaseOrderForApproval({
      purchaseOrderId: po.purchaseOrderId,
      expectedVersion: po.version,
      reason: "إرسال أمر اختبار كشف المورد للمراجعة",
      requestKey: `statement-po-submit:${randomUUID()}`,
    }, actor);
    await decidePurchaseOrderControl({
      requestId: submitted.requestId,
      decisionKey: `statement-po-approve:${randomUUID()}`,
      approve: true,
      reason: "راجعت المورد والكميات والأسعار واعتمدت الأمر",
    }, owner, { legacyConfirmOnly: true });
  }

  /** أمر شراء مؤكَّد + استلام (+ دفعة اختيارية). الإجمالي = qty × unitPrice. */
  async function poReceived(supplierId: number, qty: number, unitPrice: string, pay?: string) {
    const po = await createPurchaseOrder(
      { supplierId, branchId: 1, taxRatePercent: "0", status: "DRAFT", items: [{ variantId: 1, productUnitId: 1, quantity: String(qty), unitPrice }] },
      actor
    );
    await approvePurchaseOrder(po);
    const item = (await db().select().from(s.purchaseOrderItems).where(eq(s.purchaseOrderItems.purchaseOrderId, po.purchaseOrderId)))[0];
    const received = await receivePurchase(
      {
        purchaseOrderId: po.purchaseOrderId,
        lines: [{ purchaseOrderItemId: Number(item.id), receivedBaseQuantity: qty }],
        payment: pay ? { amount: pay, method: "CASH" } : undefined,
      },
      actor
    );
    if (received.supplierPaymentRequestReceiptId != null) {
      await approveVoucher(Number(received.supplierPaymentRequestReceiptId), owner);
    }
    return po;
  }
  async function backdatePO(purchaseOrderId: number, ymd: string) {
    await db().update(s.purchaseOrders).set({ orderDate: new Date(`${ymd}T10:00:00`) }).where(eq(s.purchaseOrders.id, purchaseOrderId));
    // Supplier statements are ledger-sourced; the posting date, not only the
    // PO header date, determines whether the purchase belongs to opening AP.
    await db()
      .update(s.accountingEntries)
      .set({ entryDate: new Date(`${ymd}T00:00:00`) })
      .where(and(eq(s.accountingEntries.entryType, "PURCHASE"), eq(s.accountingEntries.purchaseOrderId, purchaseOrderId)));
  }
  async function backdateSupplierPayments(supplierId: number, ymd: string) {
    await db()
      .update(s.accountingEntries)
      .set({ entryDate: new Date(`${ymd}T00:00:00`) })
      .where(and(eq(s.accountingEntries.entryType, "PAYMENT_OUT"), eq(s.accountingEntries.supplierId, supplierId)));
  }

  it("المُرحَّل = OPENING + مشتريات ملتزمة − PAYMENT_OUT قبل from، والفترة تقصّ الأوامر والدفعات", async () => {
    await db().insert(s.suppliers).values({ id: 1, name: "مورد", currentBalance: "0" });
    await db().insert(s.accountingEntries).values({
      entryType: "OPENING", supplierId: 1, amount: "500.00",
      entryDate: new Date(`${OLD}T00:00:00`), dedupeKey: "OPENING:SUPPLIER:1",
    });
    // نشاط سابق: أمر 500 (استُلم) + دفعة 200 — يُرجَّعان قبل الفترة.
    const poA = await poReceived(1, 100, "5.00", "200.00");
    await backdatePO(poA.purchaseOrderId, OLD);
    await backdateSupplierPayments(1, OLD);
    // نشاط داخل الفترة: أمر 120 بلا دفعة.
    await poReceived(1, 12, "10.00");

    const stmt = await getSupplierStatement(1, { from: FROM, to: TODAY });
    expect(stmt).not.toBeNull();
    // 500 + 500 − 200 = 800
    expect(stmt!.summary.openingBalance).toBe("800.00");
    expect(stmt!.purchaseOrders).toHaveLength(1);
    expect(stmt!.purchaseOrders[0].total).toBe("120.00");
    expect(stmt!.payments).toHaveLength(0); // دفعة 200 قبل الفترة

    // بلا فترة: كل المستندات + المُرحَّل = OPENING فقط (السلوك القديم + الحقل الجديد).
    const all = await getSupplierStatement(1);
    expect(all!.purchaseOrders).toHaveLength(2);
    expect(all!.payments).toHaveLength(1);
    expect(all!.summary.totalPurchases).toBe("620.00");
    expect(all!.summary.totalPaid).toBe("200.00");
    expect(all!.summary.openingBalance).toBe("500.00");
  });

  it("الرصيد المُرحّل من GL لا يضاعف PURCHASE المرتبط ويحترم الفرع وتاريخ القيد", async () => {
    await db().insert(s.suppliers).values({ id: 1, name: "مورد", currentBalance: "0" });
    await db().insert(s.accountingEntries).values({
      entryType: "OPENING", branchId: 1, supplierId: 1, amount: "100.00",
      entryDate: new Date(`${OLD}T00:00:00`), dedupeKey: "OPENING:SUPPLIER:GL-SCOPE",
    });
    await db().insert(s.purchaseOrders).values([
      {
        id: 9101, poNumber: "PO-GL-B1", supplierId: 1, branchId: 1,
        orderDate: new Date(`${OLD}T10:00:00`), subtotal: "9999.00", total: "9999.00", status: "RECEIVED",
      },
      {
        id: 9102, poNumber: "PO-GL-B2", supplierId: 1, branchId: 2,
        orderDate: new Date(`${OLD}T10:00:00`), subtotal: "900.00", total: "900.00", status: "RECEIVED",
      },
      {
        id: 9103, poNumber: "PO-GL-POSTED-NOW", supplierId: 1, branchId: 1,
        orderDate: new Date(`${OLD}T10:00:00`), subtotal: "200.00", total: "200.00", status: "RECEIVED",
      },
    ]);
    await db().insert(s.accountingEntries).values([
      {
        entryType: "PURCHASE", branchId: 1, supplierId: 1, purchaseOrderId: 9101,
        amount: "500.00", entryDate: new Date(`${OLD}T00:00:00`), dedupeKey: "PURCHASE:GL-B1",
      },
      {
        entryType: "PAYMENT_OUT", branchId: 1, supplierId: 1, purchaseOrderId: 9101,
        amount: "50.00", entryDate: new Date(`${OLD}T00:00:00`), dedupeKey: "PAYMENT:GL-B1",
      },
      {
        entryType: "PURCHASE", branchId: 2, supplierId: 1, purchaseOrderId: 9102,
        amount: "900.00", entryDate: new Date(`${OLD}T00:00:00`), dedupeKey: "PURCHASE:GL-B2",
      },
      {
        entryType: "PURCHASE", branchId: 1, supplierId: 1, purchaseOrderId: 9103,
        amount: "200.00", entryDate: new Date(`${TODAY}T00:00:00`), dedupeKey: "PURCHASE:GL-NOW",
      },
    ]);

    const stmt = await getSupplierStatement(1, { from: FROM, branchId: 1 });
    // 100 OPENING + 500 PURCHASE − 50 PAYMENT_OUT؛ لا total=9999، لا فرع 2، ولا قيد اليوم.
    expect(stmt!.summary.openingBalance).toBe("550.00");
  });

  it("أمر DRAFT قبل from لا يدخل الرصيد المُرحَّل (غير ملتزم مالياً)", async () => {
    await db().insert(s.suppliers).values({ id: 1, name: "مورد", currentBalance: "0" });
    const draft = await createPurchaseOrder(
      { supplierId: 1, branchId: 1, taxRatePercent: "0", status: "DRAFT", items: [{ variantId: 1, productUnitId: 1, quantity: "10", unitPrice: "5.00" }] },
      actor
    );
    await backdatePO(draft.purchaseOrderId, OLD);

    const stmt = await getSupplierStatement(1, { from: FROM });
    expect(stmt!.summary.openingBalance).toBe("0.00");
  });

  it("أمر ملغى (CANCELLED) يُستبعَد من قائمة الكشف وإجمالي المشتريات (تدقيق ١٧/٧، خطر #10)", async () => {
    await db().insert(s.suppliers).values({ id: 1, name: "مورد", currentBalance: "0" });
    // أمر مؤكَّد مستلَم: إجمالي ١٠٠ (يظهر في الكشف).
    await poReceived(1, 10, "10.00");
    // أمر ثانٍ يُلغى — كان يُدرَج بكامل قيمته في totalPurchases فلا يتّزن الكشف مع currentBalance.
    const cancelled = await createPurchaseOrder(
      { supplierId: 1, branchId: 1, taxRatePercent: "0", status: "DRAFT", items: [{ variantId: 1, productUnitId: 1, quantity: "5", unitPrice: "10.00" }] },
      actor
    );
    await approvePurchaseOrder(cancelled);
    await db().update(s.purchaseOrders).set({ status: "CANCELLED" }).where(eq(s.purchaseOrders.id, cancelled.purchaseOrderId));

    const stmt = await getSupplierStatement(1);
    expect(stmt!.purchaseOrders).toHaveLength(1); // الملغى غائب
    expect(stmt!.summary.totalPurchases).toBe("100.00"); // ١٠٠ فقط لا ١٥٠
  });
});
