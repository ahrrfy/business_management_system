/**
 * إثبات تكاملي شامل من الطرف إلى الطرف على قاعدة MySQL الحقيقية لحادثة الإنتاج (#117921: بوستر فلكس — 72,000 د.ع):
 *
 * 1) المسار الحيّ الجديد (0439):
 *    مسوّدة استقبال (`promoteDraft` بخامات `materialsJson`) -> تثبيت (`commitDraft`) -> أمر شغل مخصّص (`baseVariantId = null`)
 *    -> `startWorkOrder` (خصم مخزون الفلكس بمتوسط التكلفة المرجح + قيد WIP) -> `markWorkOrderReady` -> `deliverWorkOrder`
 *    -> تحقّق صارم من: `invoiceItems` (بند واحد كامل بالاسم والمواصفات و`lineCost = materialsCost`)،
 *       `invoiceItemServiceMaterials`، قيد `SALE`، وعاء الصدقة على الربح الفعلي (`54,000` لا `72,000`)،
 *       `getSalesRegister`، `getProfitAndLoss` (`cogsBreakdown.workOrderMaterialsCogs`)، وحجب التكلفة/الربح/الصدقة عن الكاشير (`RBAC-10`).
 *
 * 2) مسار معالجة البيانات التاريخية المتضرّرة (Pre-0439):
 *    فاتورة أمر شغل تاريخية مسلّمة بصفر بنود (`0 invoiceItems`) وتكلفة `0.00` وصدقة متضخّمة (`3,600` على `72,000`)
 *    -> المرحلة ١: `reconcileWorkOrderInvoiceHistoryInTx` تجسّد بند الفاتورة فوراً وتوسمه `UNATTESTED_ZERO_COST` دون تخمين تكلفة.
 *    -> المرحلة ٢: `attestHistoricalWorkOrderMaterialsInTx` تثبت خامة الفلكس الفعليّة، ترحّل قيد `WO-RETRO-COGS`،
 *       وتصحّح `getProfitAndLoss` و`getSalesRegister` ووعاء الصدقة (`ATTESTED`، ربح `54,000` وصدقة `2,700` بدل `3,600`).
 */
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import type { TrpcContext } from "../../context";
import { getDb } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { appRouter } from "../../routers";
import { CHART_ACCOUNTS } from "../accounting/chartSeed";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { postEntry } from "../ledgerService";
import { money, toDateStr } from "../money";
import { commitDraft } from "../reception/commit";
import { promoteDraft } from "../reception/draft";
import { ensureFinancialPostingGate } from "../reports/monthCloseGate";
import { getProfitAndLoss } from "../reportsFinancialService";
import { getSalesRegister } from "../reportsSalesService";
import { openShift } from "../shiftService";
import { withTx, type Actor } from "../tx";
import { deliverWorkOrder } from "../workOrder/deliver";
import {
  attestHistoricalWorkOrderMaterialsInTx,
  reconcileWorkOrderInvoiceHistoryInTx,
} from "../workOrder/historicalAttestation";
import { markWorkOrderReady, startWorkOrder } from "../workOrder/lifecycle";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import {
  listSadaqahAllocations,
  upsertSadaqahRule,
} from "../zakatSadaqah/sadaqahService";
import { truncateAllTables } from "./__testUtils__";

function db() {
  const instance = getDb();
  if (!instance) throw new Error("DATABASE_URL not set for integration test");
  return instance;
}

const OWNER_ACTOR: Actor & { role: "admin"; isOwner: true } = {
  userId: 1,
  branchId: 1,
  role: "admin",
  isOwner: true,
};

const CASHIER_ACTOR: Actor & { role: "cashier" } = {
  userId: 2,
  branchId: 1,
  role: "cashier",
  isOwner: false,
};

function makeCaller(user: {
  id: number;
  role: "admin" | "cashier";
  branchId: number;
  isOwner: boolean;
}) {
  return appRouter.createCaller({
    req: { headers: {} },
    res: {},
    user: {
      id: user.id,
      role: user.role,
      branchId: user.branchId,
      isActive: true,
      isOwner: user.isOwner,
    },
  } as TrpcContext);
}

beforeEach(async () => {
  await truncateAllTables();
  const d = db();

  await d.insert(s.branches).values({
    id: 1,
    name: "الفرع الرئيسي",
    code: "MAIN",
    type: "MAIN",
  });

  await d.insert(s.users).values([
    {
      id: 1,
      openId: "owner-wo-catastrophe",
      name: "المالك",
      role: "admin",
      branchId: 1,
      isActive: true,
      isOwner: true,
      loginMethod: "local",
    },
    {
      id: 2,
      openId: "cashier-wo-catastrophe",
      name: "كاشير الاستقبال",
      role: "cashier",
      branchId: 1,
      isActive: true,
      isOwner: false,
      loginMethod: "local",
    },
  ]);

  await d.insert(s.accounts).values(CHART_ACCOUNTS);
  await ensureFinancialPostingGate(d);
  await d
    .insert(s.doubleEntrySettings)
    .values({ id: 1, mode: "OFF" })
    .onDuplicateKeyUpdate({ set: { mode: "OFF" } });

  await d.insert(s.customers).values({
    id: 1,
    name: "عبدالله عماد",
    phone: "+9647701179210",
    currentBalance: "0.00",
    creditLimit: null,
  });

  // خامة رول فلكس 510غ: 3,000 د.ع للمتر المربع الواحد، رصيد افتتاحي 100 م²
  await d.insert(s.products).values({
    id: 10,
    name: "رول فلكس 510غ",
    stockUsage: "MATERIAL_ONLY",
    isActive: true,
  });
  await d.insert(s.productVariants).values({
    id: 10,
    productId: 10,
    sku: "MAT-FLEX-510",
    costPrice: "3000.00",
    isActive: true,
  });
  await d.insert(s.productUnits).values({
    id: 10,
    variantId: 10,
    unitName: "متر مربع",
    conversionFactor: "1.0000",
    isBaseUnit: true,
    isActive: true,
  });
  await d.insert(s.branchStock).values({
    branchId: 1,
    variantId: 10,
    quantity: 100,
  });

  // قاعدة صدقة فعّالة بنسبة 5% من صافي الربح المحقّق (فوق 500 د.ع)
  await upsertSadaqahRule(
    {
      isActive: true,
      mode: "PROFIT_PERCENTAGE",
      minInvoiceAmount: "500.00",
      ratePercent: "5.00",
      fixedAmount: "0.00",
    },
    OWNER_ACTOR,
  );
});

describe("Work Order Invoice Catastrophe Remediation (#117921 — بوستر فلكس 72,000 IQD)", () => {
  it("end-to-end live custom Work Order materializes invoiceItems, serviceMaterials, WIP->COGS, accurate Sadaqah, SalesRegister, P&L, and RBAC redaction", async () => {
    const today = toDateStr();
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "0", shiftType: "RECEPTION" },
      { userId: CASHIER_ACTOR.userId, branchId: 1 },
    );

    // 1. مسوّدة استقبال ببند مخصّص بلا baseVariantId ومع خامة فلكس 6 م² (6 × 3,000 = 18,000 د.ع)
    const promoted = await promoteDraft(
      {
        branchId: 1,
        shiftId,
        clientRequestId: "draft-117921",
        header: {
          customerId: 1,
          channel: "WALK_IN",
          notes: "بوستر خارجي مقاوم للشمس",
        },
        lines: [
          {
            lineKind: "CUSTOM",
            variantId: null,
            productUnitId: null,
            quantity: "2",
            unitPrice: "36000.00",
            title: "بوستر فلكس",
            customizationText:
              "[المقاس: 300×200 سم] [الخامة: فلكس 510غ] كبس حلقات معدنية",
            materials: [
              {
                variantId: 10,
                baseQuantity: 6,
                source: "PRINT_CALCULATOR",
              },
            ],
          },
        ],
      },
      CASHIER_ACTOR,
    );

    const committed = await commitDraft(
      {
        draftId: promoted.draftId,
        version: promoted.version,
        expectedTotal: "72000.00",
        shiftId,
        collectNow: null,
      },
      CASHIER_ACTOR,
    );
    expect(committed.workOrders).toHaveLength(1);
    const workOrderId = committed.workOrders[0]!.workOrderId;

    // 2. بدء التنفيذ: يخصم 6 م² من المخزون (100 -> 94) ويرحّل WIP بقيمة 18,000.00 د.ع
    const started = await startWorkOrder(workOrderId, CASHIER_ACTOR, {
      requireMaterialsOrConfirmation: true,
      requireCostedMaterials: true,
    });
    expect(started.materialsCost).toBe("18000.00");

    const [stockAfterStart] = await db()
      .select()
      .from(s.branchStock)
      .where(and(eq(s.branchStock.branchId, 1), eq(s.branchStock.variantId, 10)));
    expect(Number(stockAfterStart!.quantity)).toBe(94);

    // 3. الجاهزية والتسليم النقدي الكامل (72,000 د.ع)
    await markWorkOrderReady(workOrderId, CASHIER_ACTOR);
    const delivered = await deliverWorkOrder(
      {
        workOrderId,
        payment: { amount: "72000.00", method: "CASH" },
        clientRequestId: "deliver-117921",
      },
      CASHIER_ACTOR,
    );

    const invoiceId = delivered.invoiceId;

    // 4. التحقّق من بند الفاتورة المجمّد ولقطة الخامات
    const items = await db()
      .select()
      .from(s.invoiceItems)
      .where(eq(s.invoiceItems.invoiceId, invoiceId));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      variantId: null,
      productUnitId: null,
      workOrderId,
      quantity: "2.000",
      baseQuantity: 2,
      unitPrice: "36000.00",
      unitCost: "9000.00",
      lineCost: "18000.00",
      total: "72000.00",
      serviceMaterialsSnapshotted: true,
    });
    expect(items[0]!.itemNameSnapshot).toContain("بوستر فلكس");
    expect(items[0]!.specSnapshotJson).toMatchObject({
      workOrderId,
      title: "بوستر فلكس",
      dimensionsLabel: "300×200 سم",
      mediaName: "فلكس 510غ",
    });

    const snapMaterials = await db()
      .select()
      .from(s.invoiceItemServiceMaterials)
      .where(eq(s.invoiceItemServiceMaterials.invoiceItemId, items[0]!.id));
    expect(snapMaterials).toHaveLength(1);
    expect(Number(snapMaterials[0]!.materialVariantId)).toBe(10);
    expect(Number(snapMaterials[0]!.baseQuantity)).toBe(6);
    expect(snapMaterials[0]!.unitCost).toBe("3000.00");
    expect(snapMaterials[0]!.lineCost).toBe("18000.00");

    // 5. التحقّق من وعاء الصدقة: الربح الفعلي 54,000 (لا 72,000) والصدقة 5% = 2,700.00 (لا 3,600.00)
    const allocations = await listSadaqahAllocations({ branchId: 1 });
    const invAlloc = allocations.find((a) => Number(a.invoiceId) === invoiceId);
    expect(invAlloc).toBeDefined();
    expect(invAlloc).toMatchObject({
      netSaleAmount: "72000.00",
      realizedProfit: "54000.00",
      allocatedAmount: "2700.00",
      invoiceCostTotal: "18000.00",
      materialsCost: "18000.00",
      historicalCostStatus: "ATTESTED",
    });

    // 6. تطابق سجلّ المبيعات التفصيلي وتقرير الأرباح والخسائر بالدينار الواحد
    const salesReg = await getSalesRegister({ from: today, to: today, branchId: 1 });
    expect(salesReg.rows).toHaveLength(1);
    expect(salesReg.rows[0]!.productName).toContain("بوستر فلكس");
    expect(salesReg.totals).toMatchObject({
      revenue: "72000.00",
      cost: "18000.00",
      profit: "54000.00",
    });

    const pnl = await getProfitAndLoss({ from: today, to: today, branchId: 1 });
    expect(pnl.current.revenue).toBe("72000.00");
    expect(pnl.current.cogs).toBe("18000.00");
    expect(pnl.current.grossProfit).toBe("54000.00");
    expect(pnl.current.cogsBreakdown).toMatchObject({
      merchandiseCogs: "0.00",
      workOrderMaterialsCogs: "18000.00",
    });

    // 7. التحقّق الصارم من حجب التكلفة والربح والصدقة عن الكاشير (RBAC-10)
    const ownerView = await makeCaller({
      id: 1,
      role: "admin",
      branchId: 1,
      isOwner: true,
    }).sales.get({ invoiceId });
    expect(ownerView?.costSummary).toMatchObject({
      netSale: "72000.00",
      materialsCost: "18000.00",
      costTotal: "18000.00",
      grossProfit: "54000.00",
    });
    expect(ownerView?.sadaqahAllocation?.allocatedAmount).toBe("2700.00");

    const cashierView = await makeCaller({
      id: 2,
      role: "cashier",
      branchId: 1,
      isOwner: false,
    }).sales.get({ invoiceId });
    expect(cashierView?.items).toHaveLength(1);
    expect(cashierView?.items[0]!.itemNameSnapshot).toContain("بوستر فلكس");
    expect(cashierView?.serviceMaterials).toHaveLength(1);
    expect(cashierView?.workOrder?.title).toBe("بوستر فلكس");
    expect("costTotal" in (cashierView ?? {})).toBe(false);
    expect("lineCost" in (cashierView?.items[0] ?? {})).toBe(false);
    expect("unitCost" in (cashierView?.serviceMaterials[0] ?? {})).toBe(false);
    expect("materialsCost" in (cashierView?.workOrder ?? {})).toBe(false);
    expect(cashierView?.costSummary).toBeNull();
    expect(cashierView?.sadaqahAllocation).toBeNull();
    expect(cashierView?.historicalCostStatus).toBeNull();
  });

  it("remediates a historical 0-item 72,000 IQD Work Order invoice via Layer 1 backfill + Layer 2 owner cost attestation and reverses over-accrued Sadaqah", async () => {
    const today = toDateStr();

    // محاكاة الفاتورة التاريخية المتضرّرة قبل 0439: أمر مسلّم بلا مواد، وفاتورة مدفوعة بصفر بنود وربح 72,000 كامل
    const { workOrderId, invoiceId } = await withTx(async (tx) => {
      const invRes = await tx.insert(s.invoices).values({
        invoiceNumber: "117921",
        sourceType: "WORKORDER",
        sourceId: "WO-HIST-117921",
        branchId: 1,
        customerId: 1,
        subtotal: "72000.00",
        taxAmount: "0.00",
        discountAmount: "0.00",
        total: "72000.00",
        costTotal: "0.00",
        paidAmount: "72000.00",
        paymentMethod: "CASH",
        status: "PAID",
        notes: "أمر شغل #117921: بوستر فلكس",
        createdBy: 2,
      });
      const invId = extractInsertId(invRes);

      const woRes = await tx.insert(s.workOrders).values({
        orderNumber: "117921",
        branchId: 1,
        customerId: 1,
        baseVariantId: null,
        title: "بوستر فلكس",
        customizationText: "[المقاس: 300×200 سم] [الخامة: فلكس 510غ]",
        quantity: 1,
        materialsCost: "0.00",
        laborCost: "0.00",
        salePrice: "72000.00",
        status: "DELIVERED",
        invoiceId: invId,
        deliveredAt: new Date(),
        createdBy: 2,
      });
      const woId = extractInsertId(woRes);

      const salePrice = money("72000.00");
      await postEntry(tx, {
        entryType: "SALE",
        dedupeKey: `SALE:${invId}`,
        branchId: 1,
        invoiceId: invId,
        customerId: 1,
        revenue: salePrice,
        cost: money(0),
        profit: salePrice,
        amount: salePrice,
        createdBy: 2,
        postingIntent: createPostingIntent(
          "SALE_SERVICE_FLEX",
          "SALE",
          [debitLine("AR", salePrice), creditLine("SALES_FLEX", salePrice)],
          {
            roleDebits: { AR: salePrice },
            roleCredits: { SALES_FLEX: salePrice },
          },
        ),
        postingSourceComponents: {
          roleDebits: { AR: salePrice },
          roleCredits: { SALES_FLEX: salePrice },
        },
      });

      await syncInvoiceSadaqahInTx(tx, invId, OWNER_ACTOR.userId);
      return { workOrderId: woId, invoiceId: invId };
    });

    // تأكيد الحالة الكارثية قبل المعالجة: 0 بنود، وصدقة متضخّمة = 3,600.00 (5% من 72,000)
    expect(
      await db()
        .select()
        .from(s.invoiceItems)
        .where(eq(s.invoiceItems.invoiceId, invoiceId)),
    ).toHaveLength(0);

    const beforeAlloc = (await listSadaqahAllocations({ branchId: 1 })).find(
      (a) => Number(a.invoiceId) === invoiceId,
    );
    expect(beforeAlloc).toMatchObject({
      realizedProfit: "72000.00",
      allocatedAmount: "3600.00",
      historicalCostStatus: "UNATTESTED_ZERO_COST",
    });

    // المرحلة ١: ردم البنود آلياً دون اختلاق حركات مخزون أو تخمين تكلفة
    await withTx((tx) => reconcileWorkOrderInvoiceHistoryInTx(tx, OWNER_ACTOR));

    const repairedItems = await db()
      .select()
      .from(s.invoiceItems)
      .where(eq(s.invoiceItems.invoiceId, invoiceId));
    expect(repairedItems).toHaveLength(1);
    expect(repairedItems[0]).toMatchObject({
      variantId: null,
      workOrderId,
      itemNameSnapshot: "أمر شغل #117921: بوستر فلكس",
      total: "72000.00",
      lineCost: "0.00",
      serviceMaterialsSnapshotted: false,
    });

    // المرحلة ٢: اعتماد تكلفة الخامة الفعليّة من المالك (6 م² فلكس = 18,000.00 د.ع)
    const attested = await withTx((tx) =>
      attestHistoricalWorkOrderMaterialsInTx(tx, OWNER_ACTOR, {
        workOrderId,
        mode: "STOCK_AND_COST",
        materials: [{ variantId: 10, baseQuantity: "6.0000" }],
        reason: "إثبات استهلاك 6 م² فلكس 510غ لأمر الشغل التاريخي #117921",
        clientRequestId: "attest-hist-117921",
      }),
    );

    expect(attested.newMaterialsCost).toBe("18000.00");
    expect(attested.deltaCost).toBe("18000.00");
    expect(attested.retroEntryDedupeKey).toContain(`WO-RETRO-COGS:${invoiceId}:`);

    // تصحيح سجل المبيعات وقائمة الدخل ووعاء الصدقة بالدينار الواحد (3,600 -> 2,700)
    const afterSalesReg = await getSalesRegister({
      from: today,
      to: today,
      branchId: 1,
    });
    expect(afterSalesReg.totals).toMatchObject({
      revenue: "72000.00",
      cost: "18000.00",
      profit: "54000.00",
    });

    const afterPnl = await getProfitAndLoss({
      from: today,
      to: today,
      branchId: 1,
    });
    expect(afterPnl.current.revenue).toBe("72000.00");
    expect(afterPnl.current.cogs).toBe("18000.00");
    expect(afterPnl.current.grossProfit).toBe("54000.00");
    expect(afterPnl.current.cogsBreakdown?.workOrderMaterialsCogs).toBe(
      "18000.00",
    );

    const afterAlloc = (await listSadaqahAllocations({ branchId: 1 })).find(
      (a) => Number(a.invoiceId) === invoiceId,
    );
    expect(afterAlloc).toMatchObject({
      netSaleAmount: "72000.00",
      realizedProfit: "54000.00",
      allocatedAmount: "2700.00",
      invoiceCostTotal: "18000.00",
      materialsCost: "18000.00",
      historicalCostStatus: "ATTESTED",
    });
  });
});
