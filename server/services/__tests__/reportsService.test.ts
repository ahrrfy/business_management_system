import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { createPurchaseOrder } from "../purchaseService";
import { receivePurchase } from "./helpers/legacyReceiveFixture";
import {
  decidePurchaseOrderControl,
  submitPurchaseOrderForApproval,
} from "../purchase/controls";
import { createSale, processPayment } from "../saleService";
import { approveVoucher } from "../voucherService";
import {
  getAPAging,
  getARAging,
  getCustomerStatement,
  getProfitByCategory,
  getSlowMovers,
  getSupplierStatement,
  getTopProducts,
} from "../reportsService";
import { getFinancialPosition } from "../reportsFinancialService";
import { getArApAgingDetail } from "../reportsAgingDetailService";
import { getCreditExposure } from "../reportsCreditExposureService";
import { fulfillmentCharges } from "../../../drizzle/fulfillmentSchema";
import { money } from "../money";
import {
  createWorkOrder,
  deliverWorkOrder,
  markWorkOrderReady,
  startWorkOrder,
} from "../workOrderService";
import {
  approveWorkOrderControlRequest,
  requestWorkOrderControl,
} from "../workOrder/controlRequests";
import {
  decideWorkOrderDesignApproval,
  requestWorkOrderDesignApproval,
} from "./helpers/legacyDesignApprovalFixture";

const actor = { userId: 1, branchId: 1, role: "admin" as const };
const owner = { userId: 2, branchId: 1, role: "manager" as const };

const TABLES = [
  "idempotencyKeys",
  "purchaseOrderEvents",
  "purchaseOrderControlRequests",
  "purchaseOrderRequisitionAllocations",
  "purchaseOrderRevisionItems",
  "purchaseOrderRevisions",
  "workOrderEvents",
  "workOrderControlRequests",
  "workOrderDesignApprovals",
  "workOrderDesignRevisions",
  "serviceTypes",
  "accountingEntries",
  "receipts",
  "inventoryMovements",
  "workOrderMaterials",
  "workOrders",
  "invoiceItems",
  "invoices",
  "branchStock",
  "productPrices",
  "productUnits",
  "productVariants",
  "products",
  "categories",
  "purchaseOrderItems",
  "purchaseOrders",
  "shifts",
  "customers",
  "suppliers",
  "branches",
  "users",
  "auditLogs",
];

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set for tests");
  return d;
}
const insertId = (res: any): number => Number(res?.[0]?.insertId ?? res?.insertId);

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
    { id: 2, openId: "owner", name: "owner", role: "manager", loginMethod: "local", branchId: 1, isOwner: true, isActive: true },
  ]);
  await d.insert(s.serviceTypes).values({
    name: "موافقة تصميم",
    defaultKind: "SERVICE_REQUEST",
    defaultPriority: "HIGH",
    slaHours: 24,
    blocksExecution: true,
    isActive: true,
  });
  // M5/M8/M10: عمليات النقد (processPayment CASH هنا) تَستلزم وردية مفتوحة.
  await d.insert(s.shifts).values({
    userId: 1, branchId: 1, status: "OPEN",
    shiftType: "RECEPTION",
    openedAt: new Date(),
    openGuard: "1:1", openingBalance: "0",
  });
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
}
async function setStock(variantId: number, branchId: number, qty: number) {
  await db().insert(s.branchStock).values({ variantId, branchId, quantity: qty });
}

async function approveCurrentDesign(workOrderId: number) {
  const requested = await requestWorkOrderDesignApproval(
    {
      workOrderId,
      requestKey: `reports-design-request:${randomUUID()}`,
      note: "اعتماد التصميم قبل بدء التنفيذ",
    },
    actor,
  );
  await decideWorkOrderDesignApproval(
    {
      approvalId: Number(requested.approval.id),
      decisionKey: `reports-design-decision:${randomUUID()}`,
      decision: "APPROVED",
      reason: "وافق العميل على التصميم النهائي",
      evidence: {
        type: "WHATSAPP_MESSAGE",
        reference: `wamid.reports.${randomUUID()}`,
      },
    },
    owner,
  );
}

beforeEach(async () => {
  await reset();
  await seedBase();
});

describe("تقارير الذمم المدينة (AR)", () => {
  it("getARAging: يدرج العميل المدين فقط ويجمعه في شريحة 0-30، ويستثني المُسدَّد", async () => {
    await setStock(1, 1, 100);
    await db().insert(s.customers).values([
      { id: 1, name: "عميل مدين", defaultPriceTier: "RETAIL", currentBalance: "0" },
      { id: 2, name: "عميل مسدّد", defaultPriceTier: "RETAIL", currentBalance: "0" },
    ]);

    // عميل 1: بيع آجل 240 بلا دفع ⇒ مستحق
    await createSale({ branchId: 1, customerId: 1, sourceType: "ORDER", lines: [{ variantId: 1, productUnitId: 2, quantity: "2" }] }, actor);
    // عميل 2: بيع آجل ثم تسديد كامل ⇒ لا يظهر
    const paid = await createSale({ branchId: 1, customerId: 2, sourceType: "ORDER", lines: [{ variantId: 1, productUnitId: 2, quantity: "1" }] }, actor);
    await processPayment({ invoiceId: paid.invoiceId, amount: "120.00", method: "CASH" }, actor);

    const aging = await getARAging();
    expect(aging).toHaveLength(1);
    const row = aging[0];
    expect(Number(row.customerId)).toBe(1);
    expect(row.d0_30).toBe("240.00");
    expect(row.d31_60).toBe("0.00");
    expect(row.unpaidTotal).toBe("240.00");
    expect(row.currentBalance).toBe("240.00");
    expect(row.oldestInvoiceDate).not.toBeNull();
  });

  it("getCustomerStatement: فواتير + دفعات + ملخّص صحيح بعد دفعة جزئية", async () => {
    await setStock(1, 1, 100);
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });
    const sale = await createSale({ branchId: 1, customerId: 1, sourceType: "ORDER", lines: [{ variantId: 1, productUnitId: 2, quantity: "2" }] }, actor);
    await processPayment({ invoiceId: sale.invoiceId, amount: "100.00", method: "CASH" }, actor);

    const stmt = await getCustomerStatement(1);
    expect(stmt).not.toBeNull();
    expect(stmt!.invoices).toHaveLength(1);
    expect(stmt!.payments).toHaveLength(1);
    expect(stmt!.payments[0].direction).toBe("IN");
    expect(stmt!.payments[0].amount).toBe("100.00");
    expect(stmt!.summary.totalSales).toBe("240.00");
    expect(stmt!.summary.totalPaid).toBe("100.00");
    expect(stmt!.summary.unpaid).toBe("140.00");
    expect(stmt!.summary.currentBalance).toBe("140.00");
  });

  it("getCustomerStatement لعميل غير موجود = null", async () => {
    expect(await getCustomerStatement(999)).toBeNull();
  });
});

describe("تقارير الذمم الدائنة (AP)", () => {
  beforeEach(async () => {
    await db().insert(s.receipts).values({
      branchId: 1,
      cashBucket: "TREASURY",
      direction: "IN",
      amount: "1000000.00",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      referenceNumber: "TEST-AP-TREASURY-FUND",
      createdBy: 1,
    });
  });

  async function makePO(supplierId: number, qty: number, unitPrice: string, receive: boolean, pay?: string) {
    const po = await createPurchaseOrder(
      { supplierId, branchId: 1, taxRatePercent: "0", status: "DRAFT", items: [{ variantId: 1, productUnitId: 1, quantity: String(qty), unitPrice }] },
      actor
    );
    const submitted = await submitPurchaseOrderForApproval(
      {
        purchaseOrderId: po.purchaseOrderId,
        expectedVersion: po.version,
        reason: "إرسال أمر تقرير الذمم للمراجعة",
        requestKey: `reports-po-submit:${randomUUID()}`,
      },
      actor,
    );
    await decidePurchaseOrderControl(
      {
        requestId: submitted.requestId,
        decisionKey: `reports-po-approve:${randomUUID()}`,
        approve: true,
        reason: "راجعت المورد والكميات والأسعار واعتمدت الأمر",
      },
      owner,
      { legacyConfirmOnly: true },
    );
    if (receive) {
      const poItem = (await db().select().from(s.purchaseOrderItems).where(sql`purchaseOrderId = ${po.purchaseOrderId}`))[0];
      const received = await receivePurchase(
        {
          purchaseOrderId: po.purchaseOrderId,
          lines: [{ purchaseOrderItemId: Number(poItem.id), receivedBaseQuantity: qty }],
          payment: pay ? { amount: pay, method: "CASH" } : undefined,
        },
        actor
      );
      if (received.supplierPaymentRequestReceiptId != null) {
        await approveVoucher(Number(received.supplierPaymentRequestReceiptId), owner);
      }
    }
    return po;
  }

  it("getAPAging: يجمع المستحق للمورد في 0-30 ويستثني المسدّد كلياً", async () => {
    await setStock(1, 1, 0);
    await db().insert(s.suppliers).values([
      { id: 1, name: "مورد مستحق", currentBalance: "0" },
      { id: 2, name: "مورد مسدّد", currentBalance: "0" },
    ]);
    // مورد 1: شراء 500، دفع 200 ⇒ مستحق 300
    await makePO(1, 100, "5.00", true, "200.00");
    // مورد 2: شراء 120، دفع كامل ⇒ لا يظهر
    await makePO(2, 12, "10.00", true, "120.00");

    const aging = await getAPAging();
    expect(aging).toHaveLength(1);
    const row = aging[0];
    expect(Number(row.supplierId)).toBe(1);
    expect(row.d0_30).toBe("300.00");
    expect(row.unpaidTotal).toBe("300.00");
    expect(row.currentBalance).toBe("300.00");
    expect(row.oldestPoDate).not.toBeNull();
  });

  it("getSupplierStatement: أوامر الشراء + دفعات PAYMENT_OUT + ملخّص", async () => {
    await setStock(1, 1, 0);
    await db().insert(s.suppliers).values({ id: 1, name: "مورد", currentBalance: "0" });
    const po = await makePO(1, 100, "5.00", true, "200.00");

    const [storedPo] = await db().select().from(s.purchaseOrders).where(sql`id = ${po.purchaseOrderId}`);
    expect(storedPo.paidAmount).toBe("200.00");
    const linkedPayments = await db().select().from(s.accountingEntries)
      .where(sql`entryType = 'PAYMENT_OUT' AND purchaseOrderId = ${po.purchaseOrderId}`);
    expect(linkedPayments).toHaveLength(1);
    expect(linkedPayments[0].amount).toBe("200.00");

    const stmt = await getSupplierStatement(1);
    expect(stmt).not.toBeNull();
    expect(stmt!.purchaseOrders).toHaveLength(1);
    expect(Number(stmt!.purchaseOrders[0].id)).toBe(po.purchaseOrderId);
    expect(stmt!.purchaseOrders[0].total).toBe("500.00");
    expect(stmt!.purchaseOrders[0].paidAmount).toBe("200.00");

    expect(stmt!.payments).toHaveLength(1);
    expect(stmt!.payments[0].amount).toBe("200.00");
    expect(Number(stmt!.payments[0].purchaseOrderId)).toBe(po.purchaseOrderId);

    expect(stmt!.summary.totalPurchases).toBe("500.00");
    expect(stmt!.summary.totalPaid).toBe("200.00");
    expect(stmt!.summary.unpaid).toBe("300.00");
    expect(stmt!.summary.currentBalance).toBe("300.00");
  });

  it("getSupplierStatement لمورد غير موجود = null", async () => {
    expect(await getSupplierStatement(999)).toBeNull();
  });

  it("AP aging يستثني أوامر DRAFT غير الملتزمة", async () => {
    await setStock(1, 1, 0);
    await db().insert(s.suppliers).values({ id: 1, name: "مورد مسودّة", currentBalance: "0" });
    // أمر DRAFT — لا يلتزم مالياً (لا AP)
    const r = await createPurchaseOrder(
      { supplierId: 1, branchId: 1, taxRatePercent: "0", status: "DRAFT", items: [{ variantId: 1, productUnitId: 1, quantity: "10", unitPrice: "5.00" }] },
      actor
    );
    void r;
    const aging = await getAPAging();
    expect(aging).toHaveLength(0);
  });
});

/* ============================ التقارير التحليلية (top/slow/category) ============================ */

/** يضيف منتجاً ثانياً + متغيراً + وحدات + سعراً، في فئة مختلفة لاختبار التجميع بالفئة. */
async function seedSecondProduct(opts: { categoryId?: number } = {}) {
  const d = db();
  await d.insert(s.products).values({ id: 2, name: "كرّاسة", categoryId: opts.categoryId ?? null });
  await d.insert(s.productVariants).values({ id: 2, productId: 2, sku: "NB-1", costPrice: "2.00" });
  await d.insert(s.productUnits).values({ id: 3, variantId: 2, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true });
  await d.insert(s.productPrices).values({ productUnitId: 3, priceTier: "RETAIL", price: "5.00" });
}

/**
 * يزرع حقيقة تقريرية مباشرةً من دون تشغيل مسار المرتجع: التقرير قارئ فقط، وعقده هو عدّادات
 * invoiceItems التراكمية. بهذا تبقى الحالات مستقلة عن تغيّر عقود الدفع والاسترداد.
 */
async function seedAnalyticsInvoice(opts: {
  id: number;
  variantId?: number;
  quantity: number;
  returnedQuantity: number;
  returnedRestockedQuantity: number;
  unitPrice?: number;
  unitCost?: number;
  status?: "PAID" | "RETURNED" | "SUPERSEDED";
}) {
  const variantId = opts.variantId ?? 1;
  const unitPrice = opts.unitPrice ?? 10;
  const unitCost = opts.unitCost ?? 4;
  const total = opts.quantity * unitPrice;
  const returnedTotal = opts.quantity > 0 ? total * opts.returnedQuantity / opts.quantity : 0;
  await db().insert(s.invoices).values({
    id: opts.id, invoiceNumber: `AN-${opts.id}`, sourceType: "POS", sourceId: `analytics-${opts.id}`,
    branchId: 1, subtotal: total.toFixed(2), total: total.toFixed(2),
    costTotal: (opts.quantity * unitCost).toFixed(2), paidAmount: total.toFixed(2),
    returnedTotal: returnedTotal.toFixed(2), status: opts.status ?? "PAID", invoiceDate: new Date(),
  });
  await db().insert(s.invoiceItems).values({
    invoiceId: opts.id, variantId, quantity: String(opts.quantity), baseQuantity: opts.quantity,
    returnedBaseQuantity: opts.returnedQuantity,
    returnedRestockedBaseQuantity: opts.returnedRestockedQuantity,
    unitPrice: unitPrice.toFixed(2), unitCost: unitCost.toFixed(2),
    lineCost: (opts.quantity * unitCost).toFixed(2), total: total.toFixed(2),
  });
}

describe("تقارير المبيعات التحليلية", () => {
  it("getTopProducts: يرتّب بالإيراد افتراضياً ويحسب الربح والهامش بدقّة", async () => {
    await setStock(1, 1, 100);
    await seedSecondProduct();
    await setStock(2, 1, 100);
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });

    // قلم: درزن × 2 = 240 إيراد، تكلفة 4×12×2=96، ربح 144
    await createSale({ branchId: 1, customerId: 1, sourceType: "POS", lines: [{ variantId: 1, productUnitId: 2, quantity: "2" }] }, actor);
    // كرّاسة: 10 قطع = 50 إيراد، تكلفة 2×10=20، ربح 30
    await createSale({ branchId: 1, customerId: 1, sourceType: "POS", lines: [{ variantId: 2, productUnitId: 3, quantity: "10" }] }, actor);

    const top = await getTopProducts({ by: "revenue" });
    expect(top.length).toBe(2);
    expect(top[0].productId).toBe(1);
    expect(top[0].revenue).toBe("240.00");
    expect(top[0].cost).toBe("96.00");
    expect(top[0].profit).toBe("144.00");
    expect(top[0].marginPct).toBe("60.00");
    expect(top[0].invoicesCount).toBe(1);
    expect(top[1].productId).toBe(2);
    expect(top[1].revenue).toBe("50.00");
  });

  it("getTopProducts بترتيب الكمية: المنتج بكمية أعلى يأتي أولاً حتى لو إيراده أقل", async () => {
    await setStock(1, 1, 100);
    await seedSecondProduct();
    await setStock(2, 1, 100);
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });

    // قلم: درزن واحد = 12 قطعة، 120 إيراد
    await createSale({ branchId: 1, customerId: 1, sourceType: "POS", lines: [{ variantId: 1, productUnitId: 2, quantity: "1" }] }, actor);
    // كرّاسة: 30 قطعة = 150 إيراد لكن كمية أعلى
    await createSale({ branchId: 1, customerId: 1, sourceType: "POS", lines: [{ variantId: 2, productUnitId: 3, quantity: "30" }] }, actor);

    const top = await getTopProducts({ by: "qty" });
    expect(top[0].productId).toBe(2); // الكرّاسة أعلى كمية
    expect(top[0].qtySold).toBe("30");
    expect(top[1].productId).toBe(1);
    expect(top[1].qtySold).toBe("12");
  });

  it("getTopProducts يستبعد الفواتير الملغاة والمستبدلة فقط", async () => {
    await setStock(1, 1, 100);
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });

    const cancelled = await createSale({ branchId: 1, customerId: 1, sourceType: "POS", lines: [{ variantId: 1, productUnitId: 1, quantity: "5" }] }, actor);
    const superseded = await createSale({ branchId: 1, customerId: 1, sourceType: "POS", lines: [{ variantId: 1, productUnitId: 1, quantity: "5" }] }, actor);
    await db().update(s.invoices).set({ status: "CANCELLED" }).where(sql`id = ${cancelled.invoiceId}`);
    await db().update(s.invoices).set({ status: "SUPERSEDED" }).where(sql`id = ${superseded.invoiceId}`);

    const top = await getTopProducts();
    expect(top).toHaveLength(0);
  });

  it("RETURNED تالف بالكامل: الإيراد صفر وCOGS الأصلي باقٍ كخسارة في المنتج والفئة", async () => {
    await seedAnalyticsInvoice({ id: 201, quantity: 10, returnedQuantity: 10, returnedRestockedQuantity: 0, status: "RETURNED" });

    const top = await getTopProducts();
    expect(top).toHaveLength(1);
    expect(top[0]).toMatchObject({ productId: 1, qtySold: "0", revenue: "0.00", cost: "40.00", profit: "-40.00", marginPct: "0.00", invoicesCount: 1 });

    const categories = await getProfitByCategory();
    expect(categories).toHaveLength(1);
    expect(categories[0]).toMatchObject({ categoryName: "بلا فئة", revenue: "0.00", cost: "40.00", profit: "-40.00", marginPct: "0.00", itemsCount: 1 });
  });

  it("RETURNED معاد بالكامل للمخزون: يحيّد الإيراد والتكلفة والربح", async () => {
    await seedAnalyticsInvoice({ id: 202, quantity: 10, returnedQuantity: 10, returnedRestockedQuantity: 10, status: "RETURNED" });

    // صفّ صفري الأثر لا يزاحم المبيعات في ترتيب «الأكثر مبيعاً».
    expect(await getTopProducts()).toHaveLength(0);
    // لكنه يبقى حقيقةً ضمن تجميع الفئة، وبأثر مالي صفري لا باستبعاد RETURNED من WHERE.
    const categories = await getProfitByCategory();
    expect(categories).toHaveLength(1);
    expect(categories[0]).toMatchObject({ revenue: "0.00", cost: "0.00", profit: "0.00", marginPct: "0.00", itemsCount: 1 });
  });

  it("مرتجع جزئي مختلط: الإيراد يتبع الصافي وCOGS يطرح المعاد للمخزون وحده", async () => {
    // بيع 10×10، إرجاع 4 منها: 3 عادت للرف و1 تالفة.
    // الصافي: qty=6، revenue=60، cost=(10−3)×4=28، profit=32.
    await seedAnalyticsInvoice({ id: 203, quantity: 10, returnedQuantity: 4, returnedRestockedQuantity: 3 });

    const top = await getTopProducts();
    expect(top).toHaveLength(1);
    expect(top[0]).toMatchObject({ qtySold: "6", revenue: "60.00", cost: "28.00", profit: "32.00", marginPct: "53.33" });

    const categories = await getProfitByCategory();
    expect(categories[0]).toMatchObject({ revenue: "60.00", cost: "28.00", profit: "32.00", marginPct: "53.33" });
  });

  it("ترتيب Top Products بالإيراد يعتمد الصافي بعد المرتجع لا إجمالي السطر", async () => {
    await seedSecondProduct();
    // القلم: إجمالي 1000 لكن 9/10 مرتجع ⇒ صافي 100.
    await seedAnalyticsInvoice({ id: 204, quantity: 10, returnedQuantity: 9, returnedRestockedQuantity: 9, unitPrice: 100 });
    // الكرّاسة: إجمالي وصافي 200 ⇒ يجب أن تتصدر رغم أن إجمالي القلم الخام أكبر.
    await seedAnalyticsInvoice({ id: 205, variantId: 2, quantity: 2, returnedQuantity: 0, returnedRestockedQuantity: 0, unitPrice: 100, unitCost: 2 });

    const top = await getTopProducts({ by: "revenue" });
    expect(top.map((row) => row.productId)).toEqual([2, 1]);
    expect(top.map((row) => row.revenue)).toEqual(["200.00", "100.00"]);
  });

  it("getProfitByCategory: يجمّع على الفئة و«بلا فئة» للمنتجات بلا تصنيف", async () => {
    await setStock(1, 1, 100);
    await db().insert(s.categories).values({ id: 1, name: "قرطاسية" });
    await seedSecondProduct({ categoryId: 1 });
    await setStock(2, 1, 100);
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });

    // القلم بلا فئة: 5 قطع × 10 = 50 إيراد، تكلفة 5×4=20
    await createSale({ branchId: 1, customerId: 1, sourceType: "POS", lines: [{ variantId: 1, productUnitId: 1, quantity: "5" }] }, actor);
    // الكرّاسة في «قرطاسية»: 20 قطعة × 5 = 100 إيراد، تكلفة 20×2=40
    await createSale({ branchId: 1, customerId: 1, sourceType: "POS", lines: [{ variantId: 2, productUnitId: 3, quantity: "20" }] }, actor);

    const cats = await getProfitByCategory();
    expect(cats).toHaveLength(2);
    // الترتيب بالإيراد تنازلياً ⇒ قرطاسية أولاً
    expect(cats[0].categoryName).toBe("قرطاسية");
    expect(cats[0].revenue).toBe("100.00");
    expect(cats[0].cost).toBe("40.00");
    expect(cats[0].profit).toBe("60.00");
    expect(cats[0].marginPct).toBe("60.00");
    expect(cats[1].categoryName).toBe("بلا فئة");
    expect(cats[1].categoryId).toBeNull();
    expect(cats[1].revenue).toBe("50.00");
  });

  it("getSlowMovers: يظهر المنتج بمخزون موجب بلا بيع منذ النافذة، ويختفي بعد بيع حديث", async () => {
    await setStock(1, 1, 100);
    // بلا مبيعات إطلاقاً ⇒ يجب أن يظهر
    let slow = await getSlowMovers({ sinceDays: 30 });
    expect(slow).toHaveLength(1);
    expect(slow[0].productId).toBe(1);
    expect(slow[0].qtyInStock).toBe("100");
    expect(slow[0].lastSaleDate).toBeNull();
    expect(slow[0].daysSinceLastSale).toBeNull();

    // بعد بيع حديث ⇒ لا يجب أن يظهر
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });
    await createSale({ branchId: 1, customerId: 1, sourceType: "POS", lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }] }, actor);
    slow = await getSlowMovers({ sinceDays: 30 });
    expect(slow).toHaveLength(0);
  });

  it("getSlowMovers يستثني منتجاً بمخزون صفر حتى لو لم يُبَع", async () => {
    // مخزون صفر ⇒ لا اهتمام بالحركة (لا شيء للتخلّص منه)
    await setStock(1, 1, 0);
    const slow = await getSlowMovers({ sinceDays: 30 });
    expect(slow).toHaveLength(0);
  });

  it("REP-02: مبيعات تاريخية متعددة لا تُضاعِف المخزون المعروض (لا انفجار انضمام)", async () => {
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });
    await setStock(1, 1, 100);
    // بيعتان لنفس الصنف ⇒ صفّان في invoiceItems على المتغيّر نفسه (مصدر الانفجار في الاستعلام القديم).
    await createSale({ branchId: 1, customerId: 1, sourceType: "POS", lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }] }, actor);
    await createSale({ branchId: 1, customerId: 1, sourceType: "POS", lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }] }, actor);
    // أرجِع تاريخ الفواتير خارج النافذة ⇒ المنتج بطيء الحركة (يظهر) مع بقاء صفّي البيع.
    await db().execute(sql`UPDATE invoices SET invoiceDate = '2020-01-01'`);
    const slow = await getSlowMovers({ sinceDays: 30 });
    expect(slow).toHaveLength(1);
    // المخزون الحقيقي 98 (١٠٠ − بيعتان) لا 196 (98×صفّين) لو وقع انفجار الانضمام.
    expect(slow[0].qtyInStock).toBe("98");
    await db().update(s.branchStock).set({ quantity: 98.0001 }).where(
      sql`${s.branchStock.variantId} = 1 AND ${s.branchStock.branchId} = 1`,
    );
    const fractional = await getSlowMovers({ sinceDays: 30 });
    expect(fractional[0].qtyInStock).toBe("98.0001");
  });
});

/* ============================ FIN-05: المركز المالي + عرابين أوامر الشغل ============================ */

describe("FIN-05: عرابين أوامر الشغل غير المُسلَّمة التزامٌ يَخفض حقوق الملكية", () => {
  it("عربون على أمر شغل غير مُسلَّم يَظهر customerAdvances ويُحتسَب التزاماً (لا يتضخّم equity)", async () => {
    await setStock(1, 1, 100);
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });

    // المركز المالي قبل أي عربون: لا سُلف ولا أثر على حقوق الملكية.
    const before = await getFinancialPosition({ verify: false });
    expect(before.customerAdvances).toBe("0.00");

    // أمر شغل بسعر 500 وعربون نقدي 200 (وردية actor مفتوحة في seedBase) — يبقى RECEIVED (غير مُسلَّم).
    await createWorkOrder(
      { branchId: 1, baseVariantId: 1, title: "درع تكريم", salePrice: "500.00", deposit: "200.00", paymentMethod: "CASH", customerId: 1 },
      actor,
    );

    const after = await getFinancialPosition({ verify: false });
    // العربون المقبوض = التزام «سُلف عملاء».
    expect(after.customerAdvances).toBe("200.00");
    // النقد ارتفع بمقدار العربون (asset).
    expect(money(after.cash).sub(money(before.cash)).toString()).toBe("200");
    // إجمالي الخصوم ارتفع بمقدار العربون نفسه.
    expect(money(after.totalLiabilities).sub(money(before.totalLiabilities)).toString()).toBe("200");
    // ⭐ جوهر FIN-05: النقد الداخل يُقابَل بالتزام ⇒ حقوق الملكية لا تتغيّر (لا تضخّم).
    expect(after.equity).toBe(before.equity);
    // الميزانية متوازنة: equity = assets − liabilities.
    expect(money(after.totalAssets).sub(money(after.totalLiabilities)).toString()).toBe(money(after.equity).toString());
  });

  it("بعد التسليم: العربون يُعترَف إيراداً (لا يُحتسَب ضمن customerAdvances — لا ازدواج)", async () => {
    await setStock(1, 1, 100);
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });

    const wo = await createWorkOrder(
      { branchId: 1, baseVariantId: 1, title: "درع", salePrice: "300.00", deposit: "100.00", paymentMethod: "CASH", customerId: 1 },
      actor,
    );
    // قبل التسليم: العربون التزام.
    expect((await getFinancialPosition({ verify: false })).customerAdvances).toBe("100.00");

    // أكمل الدورة حتى التسليم ⇒ الأمر DELIVERED + invoiceId مُعيَّن ⇒ يخرج من نافذة الالتزام.
    await approveCurrentDesign(wo.workOrderId);
    await startWorkOrder(wo.workOrderId, actor);
    await markWorkOrderReady(wo.workOrderId, actor);
    await deliverWorkOrder({ workOrderId: wo.workOrderId, payment: { amount: "200.00", method: "CASH" } }, actor);

    const after = await getFinancialPosition({ verify: false });
    // العربون لم يَعُد التزام سُلف (صار إيراداً مُعترَفاً عبر قيد SALE + paidAmount).
    expect(after.customerAdvances).toBe("0.00");
  });

  it("أمر شغل ملغى لا يُحتسَب عربونه التزاماً (يُسترَدّ نقداً)", async () => {
    await setStock(1, 1, 100);
    await db().insert(s.customers).values({ id: 1, name: "عميل", defaultPriceTier: "RETAIL", currentBalance: "0" });

    const wo = await createWorkOrder(
      { branchId: 1, baseVariantId: 1, title: "درع ملغى", salePrice: "400.00", deposit: "150.00", paymentMethod: "CASH", customerId: 1 },
      actor,
    );
    expect((await getFinancialPosition({ verify: false })).customerAdvances).toBe("150.00");

    const [current] = await db()
      .select({ version: s.workOrders.version })
      .from(s.workOrders)
      .where(sql`${s.workOrders.id} = ${wo.workOrderId}`);
    const [shift] = await db()
      .select({ id: s.shifts.id })
      .from(s.shifts)
      .where(sql`${s.shifts.userId} = ${actor.userId} AND ${s.shifts.status} = 'OPEN'`);
    const request = await requestWorkOrderControl(
      {
        requestKey: `reports-wo-cancel:${randomUUID()}`,
        workOrderId: wo.workOrderId,
        requestType: "CANCEL",
        baseVersion: Number(current.version),
        reason: "إلغاء أمر الاختبار ورد العربون للعميل",
        payload: { refundShiftId: Number(shift.id), materials: null },
      },
      actor,
    );
    await approveWorkOrderControlRequest(
      Number(request.id),
      owner,
      "راجعت سبب الإلغاء ومسار رد العربون",
    );

    const after = await getFinancialPosition({ verify: false });
    // الأمر CANCELLED + العربون مُسترَدّ (receipt OUT) ⇒ لا التزام معلّق.
    expect(after.customerAdvances).toBe("0.00");
  });
});

describe("consistent aging documents and credit classification", () => {
  it("keeps a zero credit limit distinct from unlimited credit with existing debt", async () => {
    await db().insert(s.customers).values([
      { id: 5001, name: "نقدي عليه رصيد سابق", creditLimit: "0.00", currentBalance: "100.00" },
      { id: 5002, name: "بلا سقف", creditLimit: null, currentBalance: "100.00" },
    ]);
    const report = await getCreditExposure();
    expect(report.rows.find(row => row.customerId === 5001)).toMatchObject({ overLimit: true, overLimitAmount: "100.00", risk: "high" });
    expect(report.rows.find(row => row.customerId === 5002)).toMatchObject({ overLimit: false, creditLimit: null });
  });

  it("includes fulfillment claims in summary and detail without a synthetic invoice or receipt", async () => {
    await db().insert(s.customers).values({ id: 5003, name: "عميل أجور", currentBalance: "100.00" });
    await db().insert(fulfillmentCharges).values({ id: 5003, branchId: 1, customerId: 5003,
      category: "SERVICE", status: "APPROVED", description: "مطالبة تجهيز", amount: "100.00",
      clientRequestId: "AGING-CHARGE-5003", sourceHash: "c".repeat(64),
      approvedAt: new Date("2020-01-01T00:00:00Z"), createdBy: 1, approvedBy: 2 });
    await db().insert(s.accountingEntries).values({ entryType: "ADJUST", branchId: 1, customerId: 5003,
      amount: "100.00", dedupeKey: "FULFILLMENT_CHARGE_ACCRUAL:5003", entryDate: new Date("2020-01-01T00:00:00Z") });
    const before = { invoices: await db().select().from(s.invoices), receipts: await db().select().from(s.receipts) };
    const summary = await getARAging({ branchId: 1 });
    const detail = await getArApAgingDetail({ side: "AR", branchId: 1 });
    expect(detail.totals.unpaid).toBe("100.00");
    expect(detail.totals.unpaid).toBe(summary[0].unpaidTotal);
    expect(detail.rows).toMatchObject([{ id: 5003, documentType: "FULFILLMENT_CHARGE", unpaid: "100.00" }]);
    expect(await db().select().from(s.invoices)).toEqual(before.invoices);
    expect(await db().select().from(s.receipts)).toEqual(before.receipts);
  });

  it("لا يتحول الدين بعد سقف ملخص الواجهة إلى رصيد دائن وهمي في التفصيل", async () => {
    const count = 10_001;
    for (let start = 0; start < count; start += 1000) {
      const ids = Array.from({ length: Math.min(1000, count - start) }, (_, index) => 20_000 + start + index);
      await db().insert(s.customers).values(ids.map(id => ({ id, name: `عميل نطاق ${id}`, currentBalance: "100.00" })));
      await db().insert(s.invoices).values(ids.map(id => ({ invoiceNumber: `AGING-SCOPE-${id}`, sourceType: "POS" as const, branchId: 1, customerId: id, subtotal: "100.00", total: "100.00", paidAmount: "0.00", status: "PENDING" as const, createdBy: 1 })));
    }
    const detail = await getArApAgingDetail({ side: "AR", branchId: 1 });
    expect(detail.rows).toHaveLength(count);
    expect(detail.totals).toMatchObject({ unpaid: "1000100.00", documentUnpaid: "1000100.00", unallocatedCredit: "0.00" });
  }, 120_000);
});
