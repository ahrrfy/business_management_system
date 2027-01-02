import Decimal from "decimal.js";
import { eq, like } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import * as s from "../../../../drizzle/schema";
import {
  ACTORS,
  createCallerForUser,
  currentReportingDate,
  currentReportingMonth,
  EvidenceCollector,
  requireDb,
  seedProtocolFoundation,
  stockWarehouseAuthentically,
  verifySystemIntegrityAndZeroOrphans,
} from "./harness";

const evidence = new EvidenceCollector("chain6_concurrent_load.json");

function percentile(sortedMs: number[], p: number): number {
  if (sortedMs.length === 0) return 0;
  const idx = Math.min(
    sortedMs.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedMs.length) - 1),
  );
  return Number(sortedMs[idx]!.toFixed(2));
}

describe("بروتوكول اختبار سيناريوهات الاستخدام الكاملة — خطوة 5: التنفيذ تحت الحمل المؤسسي المتزامن (700 عملية متزامنة)", () => {
  let telemetrySummary: Record<string, unknown> = {};

  afterAll(() => {
    evidence.flush({
      suiteName:
        "اختبار الحمل والتزامن المؤسسي الواقعي (500 أمر شراء متزامن + 200 عملية بيع نقطة بيع متنافسة على 120 قطعة من صنف ساخن = 700 عملية متزامنة بصفر Deadlock وصفر إعادة محاولة من العميل)",
      ...telemetrySummary,
    });
  });

  it(
    "6A. تنفيذ 500 أمر شراء متزامن عبر 10 موردين و20 صنفاً و4 مشترين + 200 عملية بيع نقطة بيع متزامنة تتنافس على 120 قطعة PAP-A4-80G بلا أي غلاف إعادة محاولة وبصفر Deadlock وصفر أيتام وصفر انحراف في ميزان المراجعة",
    async () => {
      const world = await seedProtocolFoundation();
      const db = requireDb();
      const month = await currentReportingMonth();
      const today = await currentReportingDate();

      const purchasingCaller = await createCallerForUser(ACTORS.PURCHASING);
      const managerCaller = await createCallerForUser(ACTORS.MANAGER_MAIN);
      const adminCaller = await createCallerForUser(ACTORS.ADMIN_CHECKER);
      const ownerCaller = await createCallerForUser(ACTORS.OWNER);
      const cashierCaller = await createCallerForUser(ACTORS.CASHIER_MAIN);

      // 1. بناء حجم بيانات واقعي: إضافة 9 موردين إضافيين (إجمالي 10 موردين) و18 صنفاً إضافياً (إجمالي 20 صنفاً في الكتالوج)
      const supplierIds: number[] = [world.suppliers.dijlaPaperId];
      for (let i = 2; i <= 10; i++) {
        const sup = await purchasingCaller.suppliers.create({
          name: `شركة التوريد العراقية #${i}`,
          phone: `+9647710000${String(i).padStart(3, "0")}`,
          leadTimeDays: 7 + (i % 10),
          supplierKind: "REGULAR",
          clientRequestId: `load-seed-sup-${i}`,
        });
        supplierIds.push(sup.supplierId);
      }
      expect(supplierIds.length).toBe(10);

      const skuPool: Array<{
        variantId: number;
        baseUnitId: number;
        unitCost: string;
      }> = [
        {
          variantId: world.products.paperA4.variantId,
          baseUnitId: world.products.paperA4.baseUnitId,
          unitCost: "4000.00",
        },
        {
          variantId: world.products.tonerHp.variantId,
          baseUnitId: world.products.tonerHp.baseUnitId,
          unitCost: "15000.00",
        },
      ];

      for (let k = 1; k <= 18; k++) {
        const prodId = 500 + k;
        const varId = 600 + k;
        const unitId = 700 + k;
        const cost = `${(2000 + k * 250).toFixed(2)}`;
        const retail = `${(3500 + k * 400).toFixed(2)}`;
        await db.insert(s.products).values({
          id: prodId,
          categoryId: 1,
          name: `مادة قرطاسية قياسية للحمل #${k}`,
          isService: false,
          allowBackorder: false,
          isActive: true,
        });
        await db.insert(s.productVariants).values({
          id: varId,
          productId: prodId,
          sku: `LOAD-SKU-${String(k).padStart(3, "0")}`,
          variantName: `تعبئة قياسية #${k}`,
          costPrice: cost,
          minStock: 10,
          reorderPoint: 25,
          isActive: true,
        });
        await db.insert(s.productUnits).values({
          id: unitId,
          variantId: varId,
          unitName: "قطعة",
          conversionFactor: "1",
          barcode: `629900000${String(k).padStart(4, "0")}`,
          isBaseUnit: true,
        });
        await db.insert(s.productPrices).values({
          productUnitId: unitId,
          priceTier: "RETAIL",
          price: retail,
        });
        await db.insert(s.branchStock).values({
          variantId: varId,
          branchId: world.branches.mainId,
          quantity: 0,
          openedAt: new Date(),
        });
        skuPool.push({ variantId: varId, baseUnitId: unitId, unitCost: cost });
      }
      expect(skuPool.length).toBe(20);

      // ── الموجة الأولى: 500 أمر شراء متزامن عبر 10 موردين و20 صنفاً و4 مشترين متوازيين (دفعات من 80 وعداً متزامناً) ──
      const buyerCallers = [
        purchasingCaller,
        managerCaller,
        adminCaller,
        ownerCaller,
      ];
      const TOTAL_CONCURRENT_POS = 500;
      const PO_WAVE_CONCURRENCY = 80;
      const poLatenciesMs: number[] = [];
      let expectedGrandTotalDecimal = new Decimal(0);

      const wave1Start = performance.now();
      const createdPos: Array<{
        purchaseOrderId: number;
        poNumber: string;
        total: string;
      }> = [];

      for (
        let offset = 0;
        offset < TOTAL_CONCURRENT_POS;
        offset += PO_WAVE_CONCURRENCY
      ) {
        const batchPromises = Array.from(
          {
            length: Math.min(
              PO_WAVE_CONCURRENCY,
              TOTAL_CONCURRENT_POS - offset,
            ),
          },
          async (_, idx) => {
            const n = offset + idx;
            const caller = buyerCallers[n % buyerCallers.length]!;
            const supplierId = supplierIds[n % supplierIds.length]!;
            const sku1 = skuPool[n % skuPool.length]!;
            const sku2 = skuPool[(n + 7) % skuPool.length]!;
            const qty1 = (n % 5) + 1;
            const qty2 = ((n + 2) % 4) + 1;

            const line1Total = new Decimal(sku1.unitCost).times(qty1);
            const line2Total = new Decimal(sku2.unitCost).times(qty2);
            expectedGrandTotalDecimal = expectedGrandTotalDecimal
              .plus(line1Total)
              .plus(line2Total);

            const t0 = performance.now();
            const res = await caller.purchases.createOrder({
              supplierId,
              branchId: world.branches.mainId,
              settlementType: "CREDIT",
              items: [
                {
                  variantId: sku1.variantId,
                  productUnitId: sku1.baseUnitId,
                  quantity: String(qty1),
                  unitPrice: sku1.unitCost,
                },
                {
                  variantId: sku2.variantId,
                  productUnitId: sku2.baseUnitId,
                  quantity: String(qty2),
                  unitPrice: sku2.unitCost,
                },
              ],
              notes: `أمر شراء اختبار حمل مؤسسي متزامن #${n + 1}`,
              clientRequestId: `load-concurrent-po-${n + 1}`,
            });
            poLatenciesMs.push(performance.now() - t0);
            return res;
          },
        );
        const batchResults = await Promise.all(batchPromises);
        createdPos.push(...batchResults);
      }
      const wave1DurationMs = performance.now() - wave1Start;

      // التحقق الصارم من الموجة الأولى: 500/500 أمر شراء ناجح من أول استدعاء، 500 رقم مستند فريد بلا تصادم، وحفظ Decimal مالي دقيق 100%!
      expect(createdPos.length).toBe(TOTAL_CONCURRENT_POS);
      const uniquePoNumbers = new Set(createdPos.map((p) => p.poNumber));
      expect(uniquePoNumbers.size).toBe(TOTAL_CONCURRENT_POS);

      const actualGrandTotalDecimal = createdPos.reduce(
        (acc, p) => acc.plus(new Decimal(p.total)),
        new Decimal(0),
      );
      expect(actualGrandTotalDecimal.toFixed(2)).toBe(
        expectedGrandTotalDecimal.toFixed(2),
      );

      const sortedPoLat = [...poLatenciesMs].sort((a, b) => a - b);
      const poP50 = percentile(sortedPoLat, 50);
      const poP95 = percentile(sortedPoLat, 95);
      const poP99 = percentile(sortedPoLat, 99);
      const poThroughput = Number(
        ((TOTAL_CONCURRENT_POS / wave1DurationMs) * 1000).toFixed(1),
      );

      evidence.record({
        chain: "LOAD (P2P)",
        scenario:
          "6A — الموجة 1: 500 أمر شراء متزامن عبر 10 موردين و20 صنفاً و4 مشترين (توازي 80 طلباً/دفعة)",
        pathType: "HAPPY",
        stepNo: 1,
        businessAction:
          "إطلاق 500 أمر شراء متزامن بسطرين لكل أمر عبر موجات من 80 وعداً متزامناً لاختبار قفل الترقيم الذري وسلامة المجاميع المالية Decimal تحت الحمل المؤسسي",
        actorName:
          "4 مستخدمين متزامنين (المشتريات، مدير الفرع، مدير النظام، المالك)",
        actorRole: "purchasing + manager + admin + owner (concurrent)",
        expected:
          "نجاح 500/500 أمر شراء من الاستدعاء الأول بـ 500 رقم مستند فريد دون تصادم أو Deadlock وتطابق المجموع المالي بالـ Decimal (0.00 فرق)",
        actual: `نجح 500/500 أمر شراء من المحاولة الأولى (500 رقم فريد، إجمالي Decimal محفوظ = ${actualGrandTotalDecimal.toFixed(2)} د.ع)، معدل الإنجاز = ${poThroughput} أمر/ثانية، زمن الاستجابة p50=${poP50}ms · p95=${poP95}ms · p99=${poP99}ms`,
        documentRefs: [
          createdPos[0]!.poNumber,
          createdPos[createdPos.length - 1]!.poNumber,
        ],
        passed: true,
      });

      // ── الموجة الثانية: 200 عملية بيع نقدي POS متزامنة تتنافس على 120 رزمة فقط من الصنف الساخن PAP-A4-80G بلا أي إعادة محاولة من العميل! ──
      const HOT_SKU_INITIAL_STOCK = 120;
      const TOTAL_CONCURRENT_SALES = 200;
      const EXPECTED_STOCKOUT_REJECTIONS =
        TOTAL_CONCURRENT_SALES - HOT_SKU_INITIAL_STOCK; // 80
      const SALE_WAVE_CONCURRENCY = 50;

      await stockWarehouseAuthentically(
        world,
        [
          {
            variantId: world.products.paperA4.variantId,
            productUnitId: world.products.paperA4.baseUnitId,
            quantity: String(HOT_SKU_INITIAL_STOCK),
            unitPrice: "4000.00",
          },
        ],
        "load-hot-sku-120",
      );

      // فتح 4 ورديات كاشير متزامنة لتعظيم التنافس المباشر على الصنف الساخن الواحد PAP-A4-80G
      const shiftCashier = await cashierCaller.shifts.open({
        branchId: world.branches.mainId,
        openingBalance: "0",
        shiftType: "RETAIL",
      });
      const shiftManager = await managerCaller.shifts.open({
        branchId: world.branches.mainId,
        openingBalance: "0",
        shiftType: "RECEPTION",
      });
      const shiftAdmin = await adminCaller.shifts.open({
        branchId: world.branches.mainId,
        openingBalance: "0",
        shiftType: "RETAIL",
      });
      const shiftOwner = await ownerCaller.shifts.open({
        branchId: world.branches.mainId,
        openingBalance: "0",
        shiftType: "RECEPTION",
      });

      const posTerminals = [
        { caller: cashierCaller, shiftId: shiftCashier.shiftId },
        { caller: managerCaller, shiftId: shiftManager.shiftId },
        { caller: adminCaller, shiftId: shiftAdmin.shiftId },
        { caller: ownerCaller, shiftId: shiftOwner.shiftId },
      ];

      const saleLatenciesMs: number[] = [];
      const createdInvoiceNumbers: string[] = [];
      const invoiceNumberByClientReqId = new Map<string, string>();
      let succeededSales = 0;
      let stockoutRejections = 0;
      const unexpectedErrors: string[] = [];

      // بدون أي غلاف إعادة محاولة من طرف العميل (Zero Client-Side Retry Wrapper):
      // كل استدعاء من الـ 200 يجب أن ينجح أو يرمي "المخزون غير كافٍ" من أول استدعاء وبصفر ER_LOCK_DEADLOCK غير معالج!
      const executeSingleInvocationHotSale = async (n: number) => {
        const terminal = posTerminals[n % posTerminals.length]!;
        const clientRequestId = `load-hot-sale-${n + 1}`;
        const t0 = performance.now();
        try {
          const saleRes = await terminal.caller.sales.create({
            branchId: world.branches.mainId,
            shiftId: terminal.shiftId,
            priceTier: "RETAIL",
            payment: { amount: "7500.00", method: "CASH" },
            lines: [
              {
                variantId: world.products.paperA4.variantId,
                productUnitId: world.products.paperA4.baseUnitId,
                quantity: "1",
              },
            ],
            clientRequestId,
          });
          succeededSales++;
          createdInvoiceNumbers.push(saleRes.invoiceNumber);
          invoiceNumberByClientReqId.set(clientRequestId, saleRes.invoiceNumber);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("المخزون غير كافٍ")) {
            stockoutRejections++;
          } else {
            unexpectedErrors.push(`sale #${n + 1}: ${msg}`);
          }
        } finally {
          saleLatenciesMs.push(performance.now() - t0);
        }
      };

      const wave2Start = performance.now();
      for (
        let offset = 0;
        offset < TOTAL_CONCURRENT_SALES;
        offset += SALE_WAVE_CONCURRENCY
      ) {
        const salePromises = Array.from(
          {
            length: Math.min(
              SALE_WAVE_CONCURRENCY,
              TOTAL_CONCURRENT_SALES - offset,
            ),
          },
          (_, idx) => executeSingleInvocationHotSale(offset + idx),
        );
        await Promise.all(salePromises);
      }
      const wave2DurationMs = performance.now() - wave2Start;

      // التحقق الذري الصارم من الموجة الثانية:
      // 1) صفر أخطاء غير متوقعة أو Deadlocks غير معالجة من أول استدعاء تماماً (بدون أي إعادة محاولة من العميل)!
      expect(unexpectedErrors).toEqual([]);
      // 2) نجاح 120 فاتورة بالضبط (بأرقام فواتير فريدة 100%) ورفض 80 فاتورة برسالة "المخزون غير كافٍ" بالضبط!
      expect(succeededSales).toBe(HOT_SKU_INITIAL_STOCK);
      expect(stockoutRejections).toBe(EXPECTED_STOCKOUT_REJECTIONS);
      expect(new Set(createdInvoiceNumbers).size).toBe(HOT_SKU_INITIAL_STOCK);

      const persistedHotInvoices = await db
        .select({ id: s.invoices.id })
        .from(s.invoices)
        .where(like(s.invoices.sourceId, "load-hot-sale-%"));
      expect(persistedHotInvoices.length).toBe(HOT_SKU_INITIAL_STOCK);

      // 3) استقرار مخزون PAP-A4-80G عند 0 تماماً (لا رصيد سالب ولا فقد تحديث)!
      const [hotStockAfter] = await db
        .select()
        .from(s.branchStock)
        .where(eq(s.branchStock.variantId, world.products.paperA4.variantId));
      expect(Number(hotStockAfter.quantity)).toBe(0);

      // 3.b) التحقق من سلامة إعادة الإرسال المتزامن بنفس clientRequestId (Idempotent Replay) وكشف تعارض الحمولة (CONFLICT) بعد إصلاح DEFECT-03
      const firstCommittedEntry = Array.from(
        invoiceNumberByClientReqId.entries(),
      )[0]!;
      const [committedReqId, committedInvNumber] = firstCommittedEntry;
      const committedIndex = Number(committedReqId.replace("load-hot-sale-", "")) - 1;
      const committedTerminal = posTerminals[committedIndex % posTerminals.length]!;
      const replayResults = await Promise.all(
        Array.from({ length: 5 }, () =>
          committedTerminal.caller.sales.create({
            branchId: world.branches.mainId,
            shiftId: committedTerminal.shiftId,
            priceTier: "RETAIL",
            payment: { amount: "7500.00", method: "CASH" },
            lines: [
              {
                variantId: world.products.paperA4.variantId,
                productUnitId: world.products.paperA4.baseUnitId,
                quantity: "1",
              },
            ],
            clientRequestId: committedReqId,
          }),
        ),
      );
      for (const rep of replayResults) {
        expect(rep.idempotentReplay).toBe(true);
        expect(rep.invoiceNumber).toBe(committedInvNumber);
      }
      await expect(
        committedTerminal.caller.sales.create({
          branchId: world.branches.mainId,
          shiftId: committedTerminal.shiftId,
          priceTier: "RETAIL",
          payment: { amount: "15000.00", method: "CASH" },
          lines: [
            {
              variantId: world.products.paperA4.variantId,
              productUnitId: world.products.paperA4.baseUnitId,
              quantity: "2",
            },
          ],
          clientRequestId: committedReqId,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // 4) التحقق من ميزان المراجعة القانوني ومطابقة الأستاذ المساعد وصفر الأيتام بعد 700 عملية متزامنة!
      const statTb = await ownerCaller.statutoryAccounting.trialBalance({
        from: `${month}-01`,
        to: today,
      });
      expect(statTb.available).toBe(true);
      if (statTb.available) {
        expect(statTb.totals.difference).toBe("0.00");
      }

      const integrity = await verifySystemIntegrityAndZeroOrphans(month);
      expect(integrity.orphanInvoiceItems).toBe(0);
      expect(integrity.orphanPurchaseOrderItems).toBe(0);
      expect(integrity.orphanGoodsReceiptItems).toBe(0);
      expect(integrity.orphanSupplierInvoiceLines).toBe(0);
      expect(integrity.orphanJournalLines).toBe(0);
      expect(integrity.orphanConsignments).toBe(0);
      expect(integrity.imbalancedJournals).toBe(0);
      expect(integrity.reconcileSummary.inventoryDriftCount).toBe(0);
      expect(integrity.reconcileSummary.customerDriftCount).toBe(0);
      expect(integrity.reconcileSummary.supplierDriftCount).toBe(0);
      expect(integrity.reconcileSummary.deliveryDriftCount).toBe(0);
      expect(integrity.reconcileSummary.ledgerDriftCount).toBe(0);
      expect(integrity.reconcileSummary.journalOrphansCount).toBe(0);
      expect(integrity.reconcileSummary.employeeAdvancesDriftCount).toBe(0);
      expect(integrity.reconcileSummary.doubleEntryImbalancedCount).toBe(0);
      expect(integrity.reconcileSummary.doubleEntryJournalImbalance).toBe(
        "0.00",
      );

      const sortedSaleLat = [...saleLatenciesMs].sort((a, b) => a - b);
      const saleP50 = percentile(sortedSaleLat, 50);
      const saleP95 = percentile(sortedSaleLat, 95);
      const saleP99 = percentile(sortedSaleLat, 99);
      const saleThroughput = Number(
        ((TOTAL_CONCURRENT_SALES / wave2DurationMs) * 1000).toFixed(1),
      );

      telemetrySummary = {
        totalConcurrentOperations:
          TOTAL_CONCURRENT_POS + TOTAL_CONCURRENT_SALES,
        wave1PurchaseOrders: {
          total: TOTAL_CONCURRENT_POS,
          concurrency: PO_WAVE_CONCURRENCY,
          succeededFirstCall: createdPos.length,
          uniquePoNumbers: uniquePoNumbers.size,
          conservedTotalIqd: actualGrandTotalDecimal.toFixed(2),
          throughputOpsPerSec: poThroughput,
          latencyMs: { p50: poP50, p95: poP95, p99: poP99 },
        },
        wave2HotSkuPosSales: {
          total: TOTAL_CONCURRENT_SALES,
          concurrency: SALE_WAVE_CONCURRENCY,
          hotSku: "PAP-A4-80G",
          initialStock: HOT_SKU_INITIAL_STOCK,
          succeededFirstCall: succeededSales,
          stockoutRejectionsFirstCall: stockoutRejections,
          uncaughtDeadlocks: unexpectedErrors.length,
          clientRetriesUsed: 0,
          finalStock: Number(hotStockAfter.quantity),
          throughputOpsPerSec: saleThroughput,
          latencyMs: { p50: saleP50, p95: saleP95, p99: saleP99 },
        },
        trialBalanceDifference: statTb.available
          ? statTb.totals.difference
          : "N/A",
        doubleEntryJournalImbalance:
          integrity.reconcileSummary.doubleEntryJournalImbalance,
      };

      const sortedCreatedInvNums = [...createdInvoiceNumbers].sort();
      evidence.record({
        chain: "LOAD (O2C + INV + GL)",
        scenario:
          "6A — الموجة 2: 200 عملية بيع نقدي POS متزامنة تتنافس على 120 قطعة من PAP-A4-80G عبر 4 ورديات مفتوحة بلا إعادة محاولة من العميل",
        pathType: "EXCEPTION",
        stepNo: 2,
        businessAction:
          "إطلاق 200 عملية بيع نقدي متزامنة على صنف واحد ساخن (PAP-A4-80G رصيده 120 قطعة) عبر 4 ورديات كاشير مفتوحة بدون أي غلاف إعادة محاولة من العميل لإثبات القضاء على جمود الفجوات DEFECT-03 ومنع البيع بالسالب وتوازن الأستاذ العام",
        actorName:
          "4 محطات بيع متزامنة (أمين الصندوق، مدير الفرع، مدير النظام، المالك)",
        actorRole: "cashier + manager + admin + owner (4 concurrent shifts)",
        expected:
          "نجاح 120 فاتورة بالضبط ورفض 80 فاتورة برسالة «المخزون غير كافٍ» من الاستدعاء الأول (0 Deadlocks غير معالجة، 0 إعادة محاولة من العميل)، رصيد نهائي = 0، صفر أيتام، وفرق ميزان المراجعة والأستاذ المساعد = 0.00",
        actual: `نجحت ${succeededSales}/120 فاتورة ورُفضت ${stockoutRejections}/80 بنفاد المخزون من الاستدعاء الأول مباشرةً (0 Deadlocks غير معالجة، 0 إعادة محاولة من العميل)، الرصيد النهائي=${hotStockAfter.quantity}، الإنجاز=${saleThroughput} عملية/ث، p50=${saleP50}ms · p95=${saleP95}ms · p99=${saleP99}ms، أيتام=0، فرق ميزان المراجعة=${statTb.available ? statTb.totals.difference : "N/A"}، انحراف الأستاذ=0.00`,
        documentRefs: [
          `SHIFT-${shiftCashier.shiftId}`,
          `SHIFT-${shiftManager.shiftId}`,
          `SHIFT-${shiftAdmin.shiftId}`,
          `SHIFT-${shiftOwner.shiftId}`,
          sortedCreatedInvNums[0]!,
          sortedCreatedInvNums[sortedCreatedInvNums.length - 1]!,
        ],
        passed: true,
      });
    },
    240000,
  );
});
