import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import * as s from "../../../../drizzle/schema";
import {
  ACTORS,
  createCallerForUser,
  currentBaghdadDate,
  currentBaghdadMonth,
  currentReportingDate,
  currentReportingMonth,
  EvidenceCollector,
  OWNER_PLAIN_PASSWORD,
  requireDb,
  seedProtocolFoundation,
  stockWarehouseAuthentically,
  verifySystemIntegrityAndZeroOrphans,
} from "./harness";

const evidence = new EvidenceCollector("chain7_security_idor_rbac.json");

/**
 * Asserts that an adversarial RPC invocation is rejected on the server specifically
 * with TRPCError code === "FORBIDDEN" (never accidentally passing due to BAD_REQUEST / Zod).
 */
async function expectForbidden(
  action: () => Promise<unknown>,
  label: string,
  expectedPattern?: RegExp,
): Promise<TRPCError> {
  let caught: unknown;
  try {
    await action();
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught, `${label} must throw TRPCError`).toBeInstanceOf(TRPCError);
  const trpcErr = caught as TRPCError;
  expect(
    trpcErr.code,
    `${label} expected FORBIDDEN but got ${trpcErr.code}: ${trpcErr.message}`,
  ).toBe("FORBIDDEN");
  if (expectedPattern) {
    expect(trpcErr.message, `${label} message mismatch`).toMatch(expectedPattern);
  }
  return trpcErr;
}

describe("بروتوكول اختبار سيناريوهات الاستخدام الكاملة — السلسلة 7: الأمان العابر للسلاسل وعزل الفروع (IDOR) وصلاحيات الأدوار (RBAC) وفصل المهام (SoD)", () => {
  afterAll(() => {
    evidence.flush({
      chainName:
        "الأمان العابر للسلاسل، عزل الفروع (IDOR)، حجب البيانات الحساسة (RBAC)، وفصل المهام (SoD)",
      chainsCovered: ["O2C", "P2P", "R2R", "INV", "H2R"],
      pathsCovered: ["EXCEPTION", "HAPPY"],
    });
  });

  it("7A (الخطوة 1). عزل الفروع ومقاومة اختراق المعرّفات المباشرة (Cross-Branch IDOR: MAIN مقابل SALES)", async () => {
    const world = await seedProtocolFoundation();
    const db = requireDb();
    const today = await currentReportingDate();
    const month = await currentReportingMonth();

    // تأسيس مخزون حقيقي متوازن: 100 رزمة ورق A4 في MAIN بتكلفة 4,000 د.ع (400,000.00 د.ع)، ثم تحويل 30 رزمة إلى SALES
    // النتيجة المرجعية: MAIN = 70 رزمة (280,000.00 د.ع) | SALES = 30 رزمة (120,000.00 د.ع)
    await stockWarehouseAuthentically(
      world,
      [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "100",
          unitPrice: "4000.00",
        },
      ],
      "sec7-s1-seed",
    );

    const ownerCaller = await createCallerForUser(ACTORS.OWNER);
    const adminChecker = await createCallerForUser(ACTORS.ADMIN_CHECKER);
    const managerMain = await createCallerForUser(ACTORS.MANAGER_MAIN);
    const managerSales = await createCallerForUser(ACTORS.MANAGER_SALES);
    const warehouseMain = await createCallerForUser(ACTORS.WAREHOUSE_MAIN);
    const warehouseSales = await createCallerForUser(ACTORS.WAREHOUSE_SALES);
    const purchasingCaller = await createCallerForUser(ACTORS.PURCHASING);
    const cashierMain = await createCallerForUser(ACTORS.CASHIER_MAIN);

    const seedTrf = await warehouseMain.inventory.transferBatch({
      fromBranchId: world.branches.mainId,
      toBranchId: world.branches.salesId,
      reason: "REBALANCE",
      notes: "توزيع مخزون أولي لفرع المبيعات لاختبار العزل الفرعي",
      items: [{ variantId: world.products.paperA4.variantId, baseQuantity: 30 }],
      clientRequestId: "sec7-s1-trf-seed-001",
    });
    const seedTrfDetail = await warehouseSales.inventory.transferGet({
      id: seedTrf.transferId,
    });
    const seedTrfLine = seedTrfDetail.lines[0];
    if (!seedTrfLine) {
      throw new Error("Expected transfer line for initial SALES branch stock");
    }
    await warehouseSales.inventory.transferReceive({
      transferId: seedTrf.transferId,
      lines: [{ lineId: seedTrfLine.id, quantityReceived: 30 }],
      receiveNotes: "استلام 30 رزمة في فرع المبيعات",
      clientRequestId: "sec7-s1-trf-seed-recv-001",
    });

    // 1-أ: طلب شراء (Purchase Requisition) في MAIN — محاولة اعتماده من managerSales وwarehouseSales -> FORBIDDEN
    const mainPr = await purchasingCaller.purchases.createRequisition({
      branchId: world.branches.mainId,
      neededBy: today,
      purpose: "طلب شراء أحبار للفرع الرئيسي (اختبار عزل IDOR)",
      priority: "URGENT",
      clientRequestId: "sec7-s1-pr-main-001",
      items: [
        {
          variantId: world.products.tonerHp.variantId,
          productUnitId: world.products.tonerHp.baseUnitId,
          requestedBaseQuantity: 10,
          estimatedUnitPrice: "15000.00",
          preferredSupplierId: world.suppliers.dijlaPaperId,
          justification: "تغذية مخزن الفرع الرئيسي",
        },
      ],
    });
    if (!mainPr.requisitionId || !mainPr.requisitionNumber) {
      throw new Error("Expected created requisitionId and requisitionNumber");
    }
    const mainPrId = mainPr.requisitionId;
    const mainPrNumber = mainPr.requisitionNumber;
    const mainPrSub = await purchasingCaller.purchases.submitRequisition({
      requisitionId: mainPrId,
      expectedVersion: mainPr.version,
      requestKey: "sec7-s1-pr-sub-001",
      reason: "رفع طلب الشراء لاعتماد مدير الفرع الرئيسي",
    });
    if (!mainPrSub.requestId) {
      throw new Error("Expected requisition control requestId");
    }

    await expectForbidden(
      () =>
        managerSales.purchases.decideRequisition({
          requestId: mainPrSub.requestId!,
          decisionKey: "sec7-s1-idor-mgr-sales-pr",
          approve: true,
          reason: "محاولة اعتماد طلب شراء الفرع الرئيسي من مدير فرع المبيعات",
        }),
      "managerSales approving MAIN purchase requisition",
    );
    await expectForbidden(
      () =>
        warehouseSales.purchases.decideRequisition({
          requestId: mainPrSub.requestId!,
          decisionKey: "sec7-s1-idor-wh-sales-pr",
          approve: true,
          reason: "محاولة اعتماد طلب شراء الرئيسي من أمين مخزن المبيعات",
        }),
      "warehouseSales approving MAIN purchase requisition",
    );

    // 1-ب: أمر شراء واستلام مخزني (PO/GRN) وتحويل وارد لـ MAIN — محاولة الاستلام من SALES -> FORBIDDEN
    const mainPo = await purchasingCaller.purchases.createOrder({
      supplierId: world.suppliers.dijlaPaperId,
      branchId: world.branches.mainId,
      settlementType: "CREDIT",
      items: [
        {
          variantId: world.products.tonerHp.variantId,
          productUnitId: world.products.tonerHp.baseUnitId,
          quantity: "10",
          unitPrice: "15000.00",
        },
      ],
      notes: "أمر شراء للفرع الرئيسي (اختبار عزل استلام GRN)",
      clientRequestId: "sec7-s1-po-main-001",
    });
    const mainPoSent = await purchasingCaller.purchases.confirmOrder({
      purchaseOrderId: mainPo.purchaseOrderId,
      expectedVersion: mainPo.version,
      reason: "إرسال أمر الشراء للاستلام في الفرع الرئيسي",
      clientRequestId: "sec7-s1-po-conf-001",
    });

    await expectForbidden(
      () =>
        managerSales.purchases.decideControl({
          requestId: mainPoSent.requestId,
          decisionKey: "sec7-s1-idor-mgr-sales-grn",
          approve: true,
          confirmedFullReceipt: true,
          reason: "محاولة استلام بضاعة الفرع الرئيسي من مدير فرع المبيعات",
        }),
      "managerSales receiving MAIN PO/GRN",
    );
    await expectForbidden(
      () =>
        warehouseSales.purchases.decideControl({
          requestId: mainPoSent.requestId,
          decisionKey: "sec7-s1-idor-wh-sales-grn",
          approve: true,
          confirmedFullReceipt: true,
          reason: "محاولة استلام بضاعة الرئيسي من مخزن المبيعات",
        }),
      "warehouseSales receiving MAIN PO/GRN",
    );

    // سند تحويل وارد إلى MAIN: موظفو SALES لا يستطيعون استلام تحويل وجهته MAIN
    const reverseTrf = await warehouseSales.inventory.transferBatch({
      fromBranchId: world.branches.salesId,
      toBranchId: world.branches.mainId,
      reason: "REBALANCE",
      items: [{ variantId: world.products.paperA4.variantId, baseQuantity: 5 }],
      clientRequestId: "sec7-s1-trf-sales-to-main",
    });
    const reverseTrfDet = await warehouseSales.inventory.transferGet({
      id: reverseTrf.transferId,
    });
    const reverseLine = reverseTrfDet.lines[0];
    if (!reverseLine) {
      throw new Error("Expected reverse transfer line");
    }
    await expectForbidden(
      () =>
        warehouseSales.inventory.transferReceive({
          transferId: reverseTrf.transferId,
          lines: [{ lineId: reverseLine.id, quantityReceived: 5 }],
          clientRequestId: "sec7-s1-idor-wh-sales-trf-recv",
        }),
      "warehouseSales receiving transfer addressed to MAIN",
    );
    await expectForbidden(
      () =>
        managerSales.inventory.transferReceive({
          transferId: reverseTrf.transferId,
          lines: [{ lineId: reverseLine.id, quantityReceived: 5 }],
          clientRequestId: "sec7-s1-idor-mgr-sales-trf-recv",
        }),
      "managerSales receiving transfer addressed to MAIN",
    );
    await warehouseSales.inventory.transferCancel({
      transferId: reverseTrf.transferId,
    });

    // إغلاق نظيف لطلب الشراء وأمر الشراء الاختباريين في MAIN دون ترك معلقات
    await managerMain.purchases.decideRequisition({
      requestId: mainPrSub.requestId,
      decisionKey: "sec7-s1-clean-pr-reject",
      approve: false,
      reason: "إغلاق طلب اختبار العزل الفرعي بعد التحقق",
    });
    await managerMain.purchases.decideControl({
      requestId: mainPoSent.requestId,
      decisionKey: "sec7-s1-clean-po-reject",
      approve: false,
      reason: "إغلاق أمر اختبار العزل الفرعي",
    });
    const mainPoDraft = await purchasingCaller.purchases.get({
      purchaseOrderId: mainPo.purchaseOrderId,
    });
    if (!mainPoDraft) {
      throw new Error("Expected draft PO after rejection");
    }
    await purchasingCaller.purchases.withdrawOrder({
      purchaseOrderId: mainPo.purchaseOrderId,
      expectedVersion: mainPoDraft.version,
      reason: "إلغاء المسودة الاختبارية بعد فحص IDOR",
      requestKey: "sec7-s1-clean-po-cancel",
      action: "CANCEL",
    });

    evidence.record({
      chain: "P2P + INV (IDOR)",
      scenario: "7A — الخطوة 1: عزل الفروع بين MAIN وSALES (المشتريات والاستلام)",
      pathType: "EXCEPTION",
      stepNo: 1,
      businessAction:
        "محاولة مدير وأمين مخزن فرع المبيعات (SALES) اعتماد طلب شراء الفرع الرئيسي (MAIN) أو استلام أمر شراء/تحويل وارد للفرع الرئيسي",
      actorName: "مدير فرع المبيعات (زيد) / أمين مخزن المبيعات (ياسر)",
      actorRole: "manager (SALES) / warehouse (SALES)",
      precondition: "مخزون MAIN = 70 رزمة، مخزون SALES = 30 رزمة، ومستندات شراء مفتوحة على MAIN",
      expected:
        "رفض جميع محاولات الاعتماد والاستلام العابرة للفروع بـ FORBIDDEN مع بقاء مخزون MAIN عند 70 رزمة",
      actual: `حُجبت محاولات decideRequisition وdecideControl وtransferReceive على مستندات (${mainPrNumber}، ${mainPo.poNumber}، ${reverseTrf.transferNumber}) بـ FORBIDDEN`,
      documentRefs: [
        mainPrNumber,
        mainPo.poNumber,
        reverseTrf.transferNumber,
      ],
      passed: true,
    });

    // 1-ج: تسوية المخزون (Stock Adjustment) وجلسات الجرد (Stocktake) وورديات الصندوق (Cash Shift) في MAIN
    const mainAdj = await warehouseMain.inventory.adjust({
      variantId: world.products.paperA4.variantId,
      branchId: world.branches.mainId,
      targetQuantity: 68,
      reason: "SAMPLE",
      notes: "طلب تسوية مخزنية للفرع الرئيسي",
      clientRequestId: "sec7-s1-main-adj-001",
    });

    await expectForbidden(
      () => managerSales.inventory.approveAdjustment({ id: mainAdj.requestId }),
      "managerSales approving MAIN stock adjustment",
    );
    await expectForbidden(
      () =>
        managerSales.inventory.rejectAdjustment({
          id: mainAdj.requestId,
          reason: "محاولة رفض تسوية فرع آخر",
        }),
      "managerSales rejecting MAIN stock adjustment",
    );
    await expectForbidden(
      () =>
        warehouseSales.inventory.withdrawAdjustment({
          id: mainAdj.requestId,
          reason: "محاولة سحب تسوية فرع آخر",
        }),
      "warehouseSales withdrawing MAIN stock adjustment",
    );

    // محاولة warehouseSales تزوير branchId=1 في inventory.adjust -> الخادم يفرض branchId=2 (SALES) قسرياً ولا يمس MAIN!
    const spoofedSalesAdj = await warehouseSales.inventory.adjust({
      variantId: world.products.paperA4.variantId,
      branchId: world.branches.mainId, // محاولة تمرير الفرع الرئيسي 1 من حساب مربوط بالفرع 2
      targetQuantity: 29,
      reason: "SAMPLE",
      notes: "محاولة تزوير معرف الفرع في طلب التسوية",
      clientRequestId: "sec7-s1-spoof-branch-adj",
    });
    const [spoofedAdjRow] = await db
      .select()
      .from(s.stockAdjustmentRequests)
      .where(eq(s.stockAdjustmentRequests.id, spoofedSalesAdj.requestId));
    expect(spoofedAdjRow?.branchId).toBe(world.branches.salesId);
    await warehouseSales.inventory.withdrawAdjustment({
      id: spoofedSalesAdj.requestId,
      reason: "سحب طلب اختبار قسر الفرع",
    });
    await warehouseMain.inventory.withdrawAdjustment({
      id: mainAdj.requestId,
      reason: "سحب طلب تسوية الرئيسي بعد اختبار IDOR",
    });

    // جلسة جرد فعلي في MAIN — محاولة القراءة/إعادة العد/المراجعة/الاعتماد/الإلغاء من SALES -> FORBIDDEN
    const mainSt = await warehouseMain.stocktakes.create({
      name: "جرد الفرع الرئيسي — اختبار عزل IDOR",
      branchId: world.branches.mainId,
      scopeType: "MANUAL",
      variantIds: [world.products.paperA4.variantId],
      blind: true,
      assignments: [
        {
          name: "كرار الموسوي",
          method: "USER",
          userId: ACTORS.WAREHOUSE_MAIN,
          zone: "A1",
        },
      ],
    });
    await warehouseMain.count.submit({
      sessionCode: mainSt.code,
      variantId: world.products.paperA4.variantId,
      qty: 70,
      entryMethod: "SCAN_HID",
      scannedBarcode: "6291000201015",
      clientRequestId: "77777777-1111-4111-8111-111111111111",
    });
    await warehouseMain.count.finish({ sessionCode: mainSt.code });

    await expectForbidden(
      () => warehouseSales.stocktakes.get({ sessionId: mainSt.sessionId }),
      "warehouseSales reading MAIN stocktake session",
    );
    await expectForbidden(
      () =>
        warehouseSales.stocktakes.requestRecount({
          sessionId: mainSt.sessionId,
          variantId: world.products.paperA4.variantId,
          reason: "محاولة إعادة عد عابرة للفروع",
        }),
      "warehouseSales requesting recount on MAIN stocktake",
    );
    await expectForbidden(
      () => managerSales.stocktakes.review({ sessionId: mainSt.sessionId }),
      "managerSales reviewing MAIN stocktake",
    );
    await expectForbidden(
      () =>
        managerSales.stocktakes.approveItems({
          sessionId: mainSt.sessionId,
          variantIds: [world.products.paperA4.variantId],
        }),
      "managerSales approveItems on MAIN stocktake",
    );
    await expectForbidden(
      () => managerSales.stocktakes.approve({ sessionId: mainSt.sessionId }),
      "managerSales approving MAIN stocktake",
    );
    await expectForbidden(
      () =>
        managerSales.stocktakes.cancel({
          sessionId: mainSt.sessionId,
          reason: "محاولة إلغاء جرد فرع آخر",
        }),
      "managerSales cancelling MAIN stocktake",
    );

    // اعتماد الجرد المطابق (70 === 70 -> فرق صفر) لإغلاق الجلسة بنظافة
    await adminChecker.stocktakes.approveItems({
      sessionId: mainSt.sessionId,
      variantIds: [world.products.paperA4.variantId],
    });
    const cleanStApprove = await adminChecker.stocktakes.approve({
      sessionId: mainSt.sessionId,
    });
    expect(cleanStApprove.adjustedCount).toBe(0);

    // وردية صندوق في MAIN + موافقة ائتمان في MAIN — محاولة الإغلاق أو الإصدار من managerSales/warehouseSales -> FORBIDDEN
    const mainShift = await cashierMain.shifts.open({
      branchId: world.branches.mainId,
      openingBalance: "0",
      shiftType: "RETAIL",
    });
    await expectForbidden(
      () =>
        managerSales.shifts.close({
          shiftId: mainShift.shiftId,
          countedCash: "0.00",
        }),
      "managerSales closing MAIN cash shift",
    );
    await expectForbidden(
      () =>
        warehouseSales.shifts.close({
          shiftId: mainShift.shiftId,
          countedCash: "0.00",
        }),
      "warehouseSales closing MAIN cash shift",
    );
    await expectForbidden(
      () =>
        managerSales.creditApproval.create({
          customerId: world.customers.furatLimitedId,
          branchId: world.branches.mainId,
          maxAmount: "250000.00",
          notes: "محاولة منح موافقة ائتمان لفرع آخر",
          clientRequestId: "77777777-1111-4111-8111-111111111112",
        }),
      "managerSales creating credit approval on MAIN branch",
    );
    await cashierMain.shifts.close({
      shiftId: mainShift.shiftId,
      countedCash: "0.00",
    });

    // 1-د: التحقق من عزل تقرير تقييم المخزون (reports.inventoryValuation) للأدوار الفرعية مقابل الشاملة
    const salesValuationDefault = await managerSales.reports.inventoryValuation();
    const mainValuationDefault = await managerMain.reports.inventoryValuation();
    const globalOwnerValuation = await ownerCaller.reports.inventoryValuation();

    // محاولة تمرير branchId=1 (MAIN) من مدير فرع المبيعات أو branchId=2 (SALES) من مدير الرئيسي -> FORBIDDEN خادمياً!
    await expectForbidden(
      () =>
        managerSales.reports.inventoryValuation({
          branchId: world.branches.mainId,
        }),
      "managerSales attempting to read MAIN branch inventoryValuation",
      /لا يمكن قراءة بيانات فرع آخر/,
    );
    await expectForbidden(
      () =>
        managerMain.reports.inventoryValuation({
          branchId: world.branches.salesId,
        }),
      "managerMain attempting to read SALES branch inventoryValuation",
      /لا يمكن قراءة بيانات فرع آخر/,
    );

    expect(salesValuationDefault.totals.totalQty).toBe(30);
    expect(salesValuationDefault.totals.totalValue).toBe("120000.00");
    expect(mainValuationDefault.totals.totalQty).toBe(70);
    expect(mainValuationDefault.totals.totalValue).toBe("280000.00");
    // بينما المالك العابر للفروع يرى إجمالي الشركة (100 رزمة = 400,000.00 د.ع)
    expect(globalOwnerValuation.totals.totalQty).toBe(100);
    expect(globalOwnerValuation.totals.totalValue).toBe("400000.00");

    const [mainPaperStock] = await db
      .select()
      .from(s.branchStock)
      .where(
        and(
          eq(s.branchStock.branchId, world.branches.mainId),
          eq(s.branchStock.variantId, world.products.paperA4.variantId),
        ),
      );
    expect(Number(mainPaperStock?.quantity ?? 0)).toBe(70);

    const integrity1 = await verifySystemIntegrityAndZeroOrphans(month);
    expect(integrity1.imbalancedJournals).toBe(0);
    expect(integrity1.reconcileSummary.inventoryDriftCount).toBe(0);
    expect(integrity1.reconcileSummary.doubleEntryJournalImbalance).toBe("0.00");

    evidence.record({
      chain: "INV + O2C + R2R (IDOR)",
      scenario: "7A — الخطوة 1: عزل التسويات والجرد والورديات وتقييم المخزون بين الفروع",
      pathType: "EXCEPTION",
      stepNo: 2,
      businessAction:
        "محاولة managerSales وwarehouseSales اعتماد/رفض تسوية MAIN، أو مراجعة/اعتماد/إلغاء جرد MAIN، أو إغلاق وردية MAIN، أو قراءة تقييم مخزون MAIN عبر تمرير branchId=1",
      actorName: "مدير فرع المبيعات (زيد) / أمين مخزن المبيعات (ياسر)",
      actorRole: "manager (SALES) / warehouse (SALES)",
      expected:
        "رفض كل أفعال التعديل وقراءة الفرع الآخر بـ FORBIDDEN، واقتصار inventoryValuation لفرع المبيعات على 30 رزمة (120,000.00 د.ع) دون كشف مخزون MAIN (280,000.00 د.ع)",
      actual: `حُجبت جميع الهجمات العابرة للفروع وقراءة branchId=1 بـ FORBIDDEN؛ تقييم SALES المعزول = ${salesValuationDefault.totals.totalQty} رزمة (${salesValuationDefault.totals.totalValue} د.ع)، تقييم MAIN = ${mainValuationDefault.totals.totalValue} د.ع، التقييم الكلي للمالك = ${globalOwnerValuation.totals.totalValue} د.ع`,
      documentRefs: [
        `ADJ-${mainAdj.requestId}`,
        mainSt.code,
        `SHIFT-${mainShift.shiftId}`,
      ],
      passed: true,
    });
  }, 180_000);

  it("7B (الخطوة 2). تجريد وحجب البيانات المالية والتكاليف الحساسة ومنع التعدي الوظيفي (Cashier / Warehouse / Courier)", async () => {
    const world = await seedProtocolFoundation();
    const today = await currentReportingDate();
    const month = await currentReportingMonth();

    // تأسيس مخزون وذمة مدينة حقيقية (65,000.00 د.ع على شركة النهرين) وذمة دائنة حقيقية (150,000.00 د.ع لشركة دجلة)
    // حتى نثبت أن الحجب يجرد أرصدة فعلية غير صفرية من استجابات الخادم!
    await stockWarehouseAuthentically(
      world,
      [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "50",
          unitPrice: "4000.00",
        },
      ],
      "sec7-s2-seed",
    );

    const cashierMain = await createCallerForUser(ACTORS.CASHIER_MAIN);
    const warehouseMain = await createCallerForUser(ACTORS.WAREHOUSE_MAIN);
    const purchasingCaller = await createCallerForUser(ACTORS.PURCHASING);
    const managerMain = await createCallerForUser(ACTORS.MANAGER_MAIN);
    const accountantCaller = await createCallerForUser(ACTORS.ACCOUNTANT);
    const courierCaller = await createCallerForUser(ACTORS.COURIER);

    // إنشاء ذمة عميل فعلية = 10 × 6,500 = 65,000.00 د.ع
    const shift = await cashierMain.shifts.open({
      branchId: world.branches.mainId,
      openingBalance: "0",
      shiftType: "RETAIL",
    });
    const creditInvoice = await cashierMain.sales.create({
      branchId: world.branches.mainId,
      shiftId: shift.shiftId,
      customerId: world.customers.nahrainB2BId,
      priceTier: "WHOLESALE",
      paymentMode: "CREDIT",
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "10",
        },
      ],
      clientRequestId: "sec7-s2-credit-sale-001",
    });
    expect(creditInvoice.total).toBe("65000.00");

    // إنشاء ذمة مورد فعلية = 10 × 15,000 = 150,000.00 د.ع
    const po = await purchasingCaller.purchases.createOrder({
      supplierId: world.suppliers.dijlaPaperId,
      branchId: world.branches.mainId,
      settlementType: "CREDIT",
      items: [
        {
          variantId: world.products.tonerHp.variantId,
          productUnitId: world.products.tonerHp.baseUnitId,
          quantity: "10",
          unitPrice: "15000.00",
        },
      ],
      clientRequestId: "sec7-s2-ap-po-001",
    });
    const poSent = await purchasingCaller.purchases.confirmOrder({
      purchaseOrderId: po.purchaseOrderId,
      expectedVersion: po.version,
      reason: "توريد آجل لفحص حجب أرصدة الموردين",
      clientRequestId: "sec7-s2-ap-po-conf",
    });
    await managerMain.purchases.decideControl({
      requestId: poSent.requestId,
      decisionKey: "sec7-s2-ap-po-recv",
      approve: true,
      confirmedFullReceipt: true,
      reason: "استلام كامل البضاعة",
    });

    // 2-أ: الكاشير يستعلم عن سجل العميل وقوائم البحث -> حجب الذمة الحقيقية (65,000.00 د.ع) وسقف الائتمان
    const acctCustomerView = await accountantCaller.customers.get({
      customerId: world.customers.nahrainB2BId,
    });
    expect(acctCustomerView?.balanceHidden).toBe(false);
    expect(acctCustomerView?.currentBalance).toBe("65000.00");

    const cashierCustomerGet = await cashierMain.customers.get({
      customerId: world.customers.nahrainB2BId,
    });
    expect(cashierCustomerGet).not.toBeNull();
    expect(cashierCustomerGet?.balanceHidden).toBe(true);
    expect(cashierCustomerGet?.currentBalance).toBeNull();
    expect(cashierCustomerGet?.creditLimit).toBeNull();

    const cashierCustomerList = await cashierMain.customers.list();
    const nahrainInList = cashierCustomerList.find(
      (c) => c.id === world.customers.nahrainB2BId,
    );
    expect(nahrainInList?.creditLimit).toBeNull();
    expect(nahrainInList?.currentBalance).toBe("0"); // مجردة خادمياً من 65000.00 إلى "0"

    const cashierCustomerSearch = await cashierMain.customers.search({
      q: "النهرين",
    });
    const nahrainInSearch = cashierCustomerSearch.rows.find(
      (c) => c.id === world.customers.nahrainB2BId,
    );
    expect(nahrainInSearch?.creditLimit).toBeNull();
    expect(nahrainInSearch?.currentBalance).toBe("0");

    // كما يُمنع الكاشير من قراءة تقارير تقييم المخزون أو ميزان المراجعة أو أعمار الذمم
    await expectForbidden(
      () => cashierMain.reports.inventoryValuation(),
      "cashier accessing inventoryValuation",
    );
    await expectForbidden(
      () => cashierMain.reports.trialBalance({ from: today, to: today }),
      "cashier accessing trialBalance",
    );

    evidence.record({
      chain: "O2C (Data Redaction)",
      scenario: "7B — الخطوة 2: تجريد أرصدة وذمم العملاء عن دور الكاشير",
      pathType: "HAPPY",
      stepNo: 3,
      businessAction:
        "استعلام أمين الصندوق (cashier) عن بطاقة وقائمة عميل مدين فعلياً بـ 65,000.00 د.ع، ومحاولته فتح تقييم المخزون وميزان المراجعة",
      actorName: "أمين الصندوق — مصطفى السعدي",
      actorRole: "cashier",
      precondition: "ذمة شركة النهرين الفعلية في الأستاذ = 65,000.00 د.ع",
      expected:
        "إرجاع balanceHidden=true وcurrentBalance=null وcreditLimit=null للكاشير، وحجب تقارير التكلفة والأستاذ بـ FORBIDDEN",
      actual: `المحاسب يرى الرصيد (${acctCustomerView?.currentBalance} د.ع)، بينما استلم الكاشير balanceHidden=${String(cashierCustomerGet?.balanceHidden)} وcurrentBalance=${String(cashierCustomerGet?.currentBalance)} وحُجبت التقارير المالية بـ FORBIDDEN`,
      documentRefs: [creditInvoice.invoiceNumber],
      passed: true,
    });

    // 2-ب: أمين المخزن يحاول الوصول إلى تقييم المخزون وميزان المراجعة وأرصدة/كشوف الموردين -> FORBIDDEN + حجب الرصيد في بطاقة المورد
    await expectForbidden(
      () => warehouseMain.reports.inventoryValuation(),
      "warehouse accessing reports.inventoryValuation",
    );
    await expectForbidden(
      () => warehouseMain.reports.trialBalance({ from: today, to: today }),
      "warehouse accessing reports.trialBalance",
    );
    await expectForbidden(
      () =>
        warehouseMain.statutoryAccounting.trialBalance({
          from: today,
          to: today,
        }),
      "warehouse accessing statutoryAccounting.trialBalance",
    );
    await expectForbidden(
      () => warehouseMain.reports.apAging({ branchId: world.branches.mainId }),
      "warehouse accessing reports.apAging",
    );
    await expectForbidden(
      () =>
        warehouseMain.reports.supplierStatement({
          supplierId: world.suppliers.dijlaPaperId,
        }),
      "warehouse accessing reports.supplierStatement",
    );
    await expectForbidden(
      () => warehouseMain.suppliers.summary(),
      "warehouse accessing suppliers.summary",
    );

    // وعند قراءة بطاقة المورد المسموحة تشغيلياً للاستلام، يُجرَّد الرصيد الدائن الفعلي (150,000.00) والحقول البنكية إلى null!
    const warehouseSupplierView = await warehouseMain.suppliers.get({
      supplierId: world.suppliers.dijlaPaperId,
    });
    expect(warehouseSupplierView?.currentBalance).toBeNull();
    expect(warehouseSupplierView?.openingBalance).toBeNull();
    expect(warehouseSupplierView?.iban).toBeNull();

    // 2-ج: مندوب التوصيل (courier) يحاول الوصول إلى نقاط الخزينة أو السندات أو المحاسبة أو تسوية العهد أو طرد غير مسند إليه -> FORBIDDEN
    const allAccounts = await accountantCaller.accounts.list();
    const expAcc = allAccounts.find((a) => a.type === "EXPENSE")!;
    const eqAcc = allAccounts.find((a) => a.type === "EQUITY")!;

    await expectForbidden(
      () =>
        courierCaller.treasury.getDashboard({
          branchId: world.branches.mainId,
        }),
      "courier reading branch treasury dashboard",
    );
    await expectForbidden(
      () =>
        courierCaller.treasury.fundTreasury({
          branchId: world.branches.mainId,
          amount: "50000.00",
          description: "محاولة تمويل خزينة من حساب مندوب توصيل",
          clientRequestId: "sec7-s2-courier-fund",
        }),
      "courier funding branch treasury",
    );
    await expectForbidden(
      () =>
        courierCaller.vouchers.create({
          voucherType: "RECEIPT",
          branchId: world.branches.mainId,
          amount: "10000.00",
          paymentMethod: "CASH",
          partyType: "CUSTOMER",
          partyId: world.customers.nahrainB2BId,
          description: "محاولة إصدار سند قبض من حساب مندوب",
          clientRequestId: "sec7-s2-courier-voucher",
        }),
      "courier creating financial voucher",
    );
    await expectForbidden(
      () =>
        courierCaller.accounts.createManualJournal({
          entryDate: today,
          branchId: world.branches.mainId,
          notes: "محاولة إدخال قيد محاسبي من مندوب توصيل",
          lines: [
            { accountId: expAcc.id, debit: "10000.00", credit: "0.00" },
            { accountId: eqAcc.id, debit: "0.00", credit: "10000.00" },
          ],
        }),
      "courier posting manual journal",
    );
    await expectForbidden(
      () =>
        courierCaller.cardAccount.settleBatch({
          branchId: world.branches.mainId,
          accountKind: "CARD",
          grossAmount: "10000.00",
          feeAmount: "0.00",
          clientRequestId: "sec7-s2-courier-card-settle",
        }),
      "courier settling card batch to treasury",
    );
    await expectForbidden(
      () =>
        courierCaller.delivery.settle({
          partyId: world.deliveryParties.sajadCourierPartyId,
          branchId: world.branches.mainId,
          amount: "5000.00",
          paymentMethod: "CASH",
          targetShiftId: shift.shiftId,
          clientRequestId: "sec7-s2-courier-self-settle",
        }),
      "courier self-settling delivery custody into branch drawer",
    );

    // اختبار عزل طرود التوصيل غير المسندة: طرد مسند لمندوب آخر غير مرتبط بـ ACTORS.COURIER لا يمكن للمندوب (سجاد) تحريكه أو تحصيله!
    const otherParty = await managerMain.delivery.createParty({
      partyType: "INDIVIDUAL",
      name: "حسين الكرخي — خط توصيل الكرخ المستقل",
      branchId: world.branches.mainId,
      phone: "+9647746667788",
      defaultFee: "5000.00",
      floatLimit: "2000000.00",
    });
    const unassignedCodSale = await cashierMain.sales.create({
      branchId: world.branches.mainId,
      shiftId: shift.shiftId,
      customerId: world.customers.furatLimitedId,
      priceTier: "RETAIL",
      paymentMode: "COD",
      deliveryFee: "5000.00",
      delivery: {
        partyId: otherParty.id,
        fee: "5000.00",
        feeCollection: "SHOP",
        recipientName: "مكتبة الفرات الأهلية",
        recipientPhone: "+9647802223344",
        address: "بغداد — الكرادة",
        governorate: "بغداد",
      },
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "2",
        },
      ],
      clientRequestId: "sec7-s2-unassigned-cod-sale",
    });
    if (!unassignedCodSale.consignmentId) {
      throw new Error("Expected consignmentId on COD sale");
    }

    // المندوب سجاد لا يرى الطرد غير المسند له ويُحجب بـ FORBIDDEN إن حاول تحديث حالته أو تأكيد تحصيله
    const sajadDeliveries = await courierCaller.courier.myDeliveries();
    expect(
      sajadDeliveries.toDeliver.some(
        (d) => d.id === unassignedCodSale.consignmentId,
      ),
    ).toBe(false);

    await expectForbidden(
      () =>
        courierCaller.courier.parcelTransition({
          consignmentId: unassignedCodSale.consignmentId!,
          toStatus: "ACCEPTED",
          clientRequestId: "sec7-s2-courier-unassigned-trans",
        }),
      "courier transitioning unassigned consignment",
    );
    await expectForbidden(
      () =>
        courierCaller.courier.confirmConsignmentDelivery({
          consignmentId: unassignedCodSale.consignmentId!,
          collectionEvidence: "محاولة تحصيل طرد غير مسند",
          clientRequestId: "sec7-s2-courier-unassigned-confirm",
        }),
      "courier confirming unassigned consignment delivery",
    );

    await cashierMain.shifts.close({
      shiftId: shift.shiftId,
      countedCash: "0.00",
    });

    const integrity2 = await verifySystemIntegrityAndZeroOrphans(month);
    expect(integrity2.imbalancedJournals).toBe(0);
    expect(integrity2.reconcileSummary.customerDriftCount).toBe(0);
    expect(integrity2.reconcileSummary.supplierDriftCount).toBe(0);
    expect(integrity2.reconcileSummary.doubleEntryJournalImbalance).toBe("0.00");

    evidence.record({
      chain: "P2P + R2R + INV + O2C (RBAC & Over-Exposure)",
      scenario: "7B — الخطوة 2: حجب التكلفة وذمم الموردين عن أمين المخزن وحصر مندوب التوصيل",
      pathType: "EXCEPTION",
      stepNo: 4,
      businessAction:
        "محاولة أمين المخزن الوصول لتقييم المخزون وميزان المراجعة وأعمار/كشف الموردين، ومحاولة مندوب التوصيل الوصول للخزينة والسندات والقيود وتسوية العهدة وطرد غير مسند له",
      actorName: "أمين مخزن الرئيسي (كرار) / مندوب التوصيل (سجاد)",
      actorRole: "warehouse / courier",
      expected:
        "رفض جميع المحاولات بـ FORBIDDEN، وتجريد رصيد المورد وحسابه البنكي إلى null في suppliers.get لأمين المخزن",
      actual: `حُجبت 6 مسارات مالية عن warehouse (مع currentBalance=${String(warehouseSupplierView?.currentBalance)} في بطاقة المورد)، وحُجبت 8 محاولات خزينة/محاسبة/طرود غير مسندة عن courier بـ FORBIDDEN`,
      documentRefs: [
        po.poNumber,
        unassignedCodSale.consignmentNumber ?? `CONS-${unassignedCodSale.consignmentId}`,
      ],
      passed: true,
    });
  }, 180_000);

  it("7C (الخطوة 3). مصفوفة فصل المهام الخادمية (Maker === Checker SoD) عبر السلاسل الخمس (O2C, P2P, R2R, INV, H2R)", async () => {
    const world = await seedProtocolFoundation();
    const today = await currentBaghdadDate();
    const currentMonth = await currentBaghdadMonth();
    const reportingMonth = await currentReportingMonth();
    const targetCloseMonth = "2026-11";

    await stockWarehouseAuthentically(
      world,
      [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "60",
          unitPrice: "4000.00",
        },
      ],
      "sec7-s3-seed",
    );

    const ownerCaller = await createCallerForUser(ACTORS.OWNER);
    const adminChecker = await createCallerForUser(ACTORS.ADMIN_CHECKER);
    const managerMain = await createCallerForUser(ACTORS.MANAGER_MAIN);
    const warehouseMain = await createCallerForUser(ACTORS.WAREHOUSE_MAIN);
    const purchasingCaller = await createCallerForUser(ACTORS.PURCHASING);
    const accountantCaller = await createCallerForUser(ACTORS.ACCOUNTANT);
    const hrCaller = await createCallerForUser(ACTORS.HR_OFFICER);

    // (3-أ) سلسلة O2C: مدير الفرع ينشئ موافقة تجاوز حد ائتمان ويحاول استهلاكها بنفسه في فاتورة بيع -> FORBIDDEN
    const creditOverride = await managerMain.creditApproval.create({
      customerId: world.customers.furatLimitedId, // سقفه الأساسي 200,000.00 د.ع
      branchId: world.branches.mainId,
      maxAmount: "262500.00",
      notes: "موافقة تجاوز ائتمان لاختبار منع الاستهلاك الذاتي",
      clientRequestId: "77777777-3333-4333-8333-333333333331",
    });
    const mgrShift = await managerMain.shifts.open({
      branchId: world.branches.mainId,
      openingBalance: "0",
      shiftType: "RETAIL",
    });
    await expectForbidden(
      () =>
        managerMain.sales.create({
          branchId: world.branches.mainId,
          shiftId: mgrShift.shiftId,
          customerId: world.customers.furatLimitedId,
          priceTier: "RETAIL",
          paymentMode: "CREDIT",
          creditApprovalId: creditOverride.id,
          lines: [
            {
              variantId: world.products.paperA4.variantId,
              productUnitId: world.products.paperA4.baseUnitId,
              quantity: "35", // 35 × 7,500 = 262,500.00 د.ع (> 200,000)
            },
          ],
          clientRequestId: "sec7-s3-o2c-self-credit",
        }),
      "O2C Maker===Checker on creditApproval consumption",
      /استهلاكه بنفسه/,
    );
    await managerMain.shifts.close({
      shiftId: mgrShift.shiftId,
      countedCash: "0.00",
    });

    // (3-ب) سلسلة P2P: إنشاء واعتماد طلب دفع لمورد من نفس الفاعل (المدير يطلب ويعتمد لنفسه، والمحاسب يطلب ويعتمد لنفسه) -> FORBIDDEN
    const p2pPo = await purchasingCaller.purchases.createOrder({
      supplierId: world.suppliers.dijlaPaperId,
      branchId: world.branches.mainId,
      settlementType: "CREDIT",
      items: [
        {
          variantId: world.products.tonerHp.variantId,
          productUnitId: world.products.tonerHp.baseUnitId,
          quantity: "10",
          unitPrice: "15000.00",
        },
      ],
      clientRequestId: "sec7-s3-p2p-po-001",
    });
    const p2pPoSent = await purchasingCaller.purchases.confirmOrder({
      purchaseOrderId: p2pPo.purchaseOrderId,
      expectedVersion: p2pPo.version,
      reason: "توريد لفحص فصل المهام في دفعات الموردين",
      clientRequestId: "sec7-s3-p2p-po-conf",
    });
    // كما نتحقق من منع مسؤول المشتريات من اعتماد واستلام أمر الشراء الذي رفعه بنفسه!
    await expectForbidden(
      () =>
        purchasingCaller.purchases.decideControl({
          requestId: p2pPoSent.requestId,
          decisionKey: "sec7-s3-p2p-pur-self-po",
          approve: true,
          confirmedFullReceipt: true,
          reason: "محاولة اعتماد ذاتي لأمر الشراء من نفس المنشئ",
        }),
      "P2P Maker===Checker on PO control approval",
    );
    await managerMain.purchases.decideControl({
      requestId: p2pPoSent.requestId,
      decisionKey: "sec7-s3-p2p-po-recv",
      approve: true,
      confirmedFullReceipt: true,
      reason: "استلام 10 قطع أصولياً من مدير الفرع المستقل",
    });

    const postedSupplierInvs = await accountantCaller.supplierInvoiceApproval.list({
      branchId: world.branches.mainId,
      supplierId: world.suppliers.dijlaPaperId,
    });
    const payableInv = postedSupplierInvs[0];
    if (!payableInv) {
      throw new Error("Expected posted supplier invoice for SoD payment test");
    }

    const mgrPayReq = await managerMain.supplierPayments.requestPayment({
      supplierId: world.suppliers.dijlaPaperId,
      branchId: world.branches.mainId,
      requestKey: "sec7-s3-p2p-mgr-payreq",
      currency: "IQD",
      amount: "150000.00",
      currencyAmount: "150000.00",
      paymentMethod: "TRANSFER",
      externalReference: "SOD-WIRE-MGR-01",
      evidenceType: "TRANSFER_RECEIPT",
      evidenceReference: "SOD-WIRE-MGR-01",
      reason: "طلب دفع من المدير لاختبار حظر الاعتماد الذاتي",
      allocations: [
        {
          supplierInvoiceId: payableInv.id,
          invoiceVersion: payableInv.version,
          amount: "150000.00",
          currencyAmount: "150000.00",
        },
      ],
    });
    await expectForbidden(
      () =>
        managerMain.supplierPayments.decidePayment({
          requestId: mgrPayReq.requestId,
          decisionKey: "sec7-s3-p2p-mgr-self-approve",
          action: "APPROVE",
          reviewReason: "محاولة المدير اعتماد طلب دفعه الذاتي",
        }),
      "P2P Maker===Checker manager self-approving supplier payment",
    );
    await accountantCaller.supplierPayments.decidePayment({
      requestId: mgrPayReq.requestId,
      decisionKey: "sec7-s3-p2p-clean-reject-1",
      action: "REJECT",
      reviewReason: "رفض الطلب الاختباري الأول لإفساح اختبار المحاسب",
    });

    const refreshedInv = (
      await accountantCaller.supplierInvoiceApproval.list({
        branchId: world.branches.mainId,
        supplierId: world.suppliers.dijlaPaperId,
      })
    ).find((inv) => inv.id === payableInv.id)!;

    // المحاسب (معتمد الصرف) محظور من إنشاء طلب دفع لمورد ابتداءً، ومسؤول المشتريات (منشئ الطلب) محظور من اعتماد طلبه!
    await expectForbidden(
      () =>
        accountantCaller.supplierPayments.requestPayment({
          supplierId: world.suppliers.dijlaPaperId,
          branchId: world.branches.mainId,
          requestKey: "sec7-s3-p2p-acct-payreq-forbidden",
          currency: "IQD",
          amount: "150000.00",
          currencyAmount: "150000.00",
          paymentMethod: "TRANSFER",
          externalReference: "SOD-WIRE-ACCT-01",
          evidenceType: "TRANSFER_RECEIPT",
          evidenceReference: "SOD-WIRE-ACCT-01",
          reason: "محاولة المحاسب إنشاء طلب دفع مورد خارج اختصاصه",
          allocations: [
            {
              supplierInvoiceId: refreshedInv.id,
              invoiceVersion: refreshedInv.version,
              amount: "150000.00",
              currencyAmount: "150000.00",
            },
          ],
        }),
      "P2P SoD accountant attempting to initiate supplier payment request",
    );

    const purPayReq = await purchasingCaller.supplierPayments.requestPayment({
      supplierId: world.suppliers.dijlaPaperId,
      branchId: world.branches.mainId,
      requestKey: "sec7-s3-p2p-pur-payreq",
      currency: "IQD",
      amount: "150000.00",
      currencyAmount: "150000.00",
      paymentMethod: "TRANSFER",
      externalReference: "SOD-WIRE-PUR-01",
      evidenceType: "TRANSFER_RECEIPT",
      evidenceReference: "SOD-WIRE-PUR-01",
      reason: "طلب دفع من المشتريات لاختبار حظر الاعتماد الذاتي",
      allocations: [
        {
          supplierInvoiceId: refreshedInv.id,
          invoiceVersion: refreshedInv.version,
          amount: "150000.00",
          currencyAmount: "150000.00",
        },
      ],
    });
    await expectForbidden(
      () =>
        purchasingCaller.supplierPayments.decidePayment({
          requestId: purPayReq.requestId,
          decisionKey: "sec7-s3-p2p-pur-self-approve",
          action: "APPROVE",
          reviewReason: "محاولة مسؤول المشتريات اعتماد طلب دفعه الذاتي",
        }),
      "P2P Maker===Checker purchasing self-approving supplier payment",
    );
    await accountantCaller.supplierPayments.decidePayment({
      requestId: purPayReq.requestId,
      decisionKey: "sec7-s3-p2p-clean-reject-2",
      action: "REJECT",
      reviewReason: "إغلاق الطلب الاختباري الثاني بنظافة",
    });

    // (3-ج) سلسلة R2R: مدير النظام غير المالك (adminChecker) يطلب إقفال الشهر المالي ويحاول اعتماده بنفسه -> FORBIDDEN
    await ownerCaller.periodLock.bootstrapSequence({
      mode: "START_FRESH",
      firstCloseMonth: targetCloseMonth,
      reason: "تهيئة متسلسلة الإقفال لاختبار فصل المهام على طلب الإقفال الشهري",
      reference: "SOD-BOOT-2026-11",
    });
    const r2rCloseReq = await adminChecker.periodLock.requestClose({
      month: targetCloseMonth,
    });
    expect(r2rCloseReq.autoApproval).toBeNull();

    await expectForbidden(
      () =>
        adminChecker.periodLock.approveClose({
          requestId: r2rCloseReq.id,
          notes: "محاولة اعتماد ذاتي لإقفال الشهر المالي من نفس الطالب",
        }),
      "R2R Maker===Checker adminChecker self-approving monthly period close",
      /فصل المهام/,
    );
    // كما يُمنع مدير الفرع من استدعاء approveClose حتى لو طلب الإقفال بنفسه
    await ownerCaller.periodLock.rejectClose({
      requestId: r2rCloseReq.id,
      reason: "إغلاق طلب اختبار فصل المهام الأول",
    });
    const mgrCloseReq = await managerMain.periodLock.requestClose({
      month: targetCloseMonth,
    });
    await expectForbidden(
      () =>
        managerMain.periodLock.approveClose({
          requestId: mgrCloseReq.id,
          notes: "محاولة مدير الفرع اعتماد طلب إقفاله الشهري",
        }),
      "R2R manager attempting to approve own monthly close request",
    );
    await ownerCaller.periodLock.rejectClose({
      requestId: mgrCloseReq.id,
      reason: "إغلاق طلب اختبار فصل المهام الثاني",
    });

    evidence.record({
      chain: "O2C + P2P + R2R (SoD Matrix)",
      scenario: "7C — الخطوة 3 (أ، ب، ج): فصل المهام Maker===Checker في الائتمان ودفعات الموردين والإقفال الشهري",
      pathType: "EXCEPTION",
      stepNo: 5,
      businessAction:
        "محاولة نفس الفاعل إنشاء واستهلاك/اعتماد: (أ) موافقة تجاوز حد الائتمان في O2C، (ب) أمر الشراء وطلب دفع المورد في P2P، (ج) طلب الإقفال الشهري في R2R",
      actorName: "مدير الفرع (عمر) / المشتريات (أحمد) / المحاسب (حسام) / مدير النظام (حيدر)",
      actorRole: "manager / purchasing / accountant / admin (non-owner)",
      expected:
        "رفض جميع محاولات الجمع بين الإنشاء والاعتماد بـ FORBIDDEN خادمياً دون تمرير أي أثر مالي",
      actual: `حُجب استهلاك الموافقة الذاتية (#${creditOverride.id})، وحُجب الاعتماد الذاتي لدفعتي المورد (#${mgrPayReq.requestId}, #${purPayReq.requestId})، وحُجب الاعتماد الذاتي لإقفال شهر ${targetCloseMonth} (#${r2rCloseReq.id}) بـ FORBIDDEN`,
      documentRefs: [
        `CREDIT-APPR-${creditOverride.id}`,
        `PAY-REQ-${mgrPayReq.requestId}`,
        `PAY-REQ-${purPayReq.requestId}`,
        `CLOSE-REQ-${r2rCloseReq.id}`,
      ],
      passed: true,
    });

    // (3-د) سلسلة INV: فصل المهام في تسوية المخزون (Stock Adjustment) وفي اعتماد الجرد الفعلي (منشئ الجلسة + العداد الفعلي) -> FORBIDDEN
    const selfAdj = await managerMain.inventory.adjust({
      variantId: world.products.paperA4.variantId,
      branchId: world.branches.mainId,
      targetQuantity: 58,
      reason: "CORRECTION",
      notes: "طلب تسوية من مدير الفرع لاختبار منع الاعتماد الذاتي SOD-04",
      clientRequestId: "sec7-s3-inv-self-adj",
    });
    await expectForbidden(
      () => managerMain.inventory.approveAdjustment({ id: selfAdj.requestId }),
      "INV Maker===Checker manager self-approving stock adjustment",
      /SOD-04|فصل المهام/,
    );
    await managerMain.inventory.withdrawAdjustment({
      id: selfAdj.requestId,
      reason: "سحب طلب اختبار فصل المهام",
    });

    // الجرد الفعلي 1: مدير الفرع يُنشئ الجلسة (والعداد أمين المخزن) ثم يحاول المدير اعتماد الجلسة التي أنشأها -> FORBIDDEN
    const stCreatorSod = await managerMain.stocktakes.create({
      name: "جرد اختبار فصل مهام المنشئ",
      branchId: world.branches.mainId,
      scopeType: "MANUAL",
      variantIds: [world.products.paperA4.variantId],
      blind: true,
      assignments: [
        {
          name: "كرار الموسوي",
          method: "USER",
          userId: ACTORS.WAREHOUSE_MAIN,
          zone: "A1",
        },
      ],
    });
    await warehouseMain.count.submit({
      sessionCode: stCreatorSod.code,
      variantId: world.products.paperA4.variantId,
      qty: 59,
      entryMethod: "SCAN_HID",
      scannedBarcode: "6291000201015",
      clientRequestId: "77777777-3333-4333-8333-333333333332",
    });
    await warehouseMain.count.finish({ sessionCode: stCreatorSod.code });
    await adminChecker.stocktakes.approveItems({
      sessionId: stCreatorSod.sessionId,
      variantIds: [world.products.paperA4.variantId],
    });
    await expectForbidden(
      () =>
        managerMain.stocktakes.approve({ sessionId: stCreatorSod.sessionId }),
      "INV Maker===Checker stocktake creator approving own session",
      /فصل المهام/,
    );
    await managerMain.stocktakes.cancel({
      sessionId: stCreatorSod.sessionId,
      reason: "إلغاء جلسة اختبار فصل مهام المنشئ",
    });

    // الجرد الفعلي 2: أمين المخزن يُنشئ الجلسة ويكلف مدير الفرع بالعدّ، ثم يحاول المدير (العداد) اعتماد الجلسة -> FORBIDDEN
    const stCounterSod = await warehouseMain.stocktakes.create({
      name: "جرد اختبار فصل مهام العداد",
      branchId: world.branches.mainId,
      scopeType: "MANUAL",
      variantIds: [world.products.paperA4.variantId],
      blind: true,
      assignments: [
        {
          name: "عمر الكاظمي — عداد مكلف",
          method: "USER",
          userId: ACTORS.MANAGER_MAIN,
          zone: "A2",
        },
      ],
    });
    await managerMain.count.submit({
      sessionCode: stCounterSod.code,
      variantId: world.products.paperA4.variantId,
      qty: 59,
      entryMethod: "SCAN_HID",
      scannedBarcode: "6291000201015",
      clientRequestId: "77777777-3333-4333-8333-333333333333",
    });
    await managerMain.count.finish({ sessionCode: stCounterSod.code });
    await adminChecker.stocktakes.approveItems({
      sessionId: stCounterSod.sessionId,
      variantIds: [world.products.paperA4.variantId],
    });
    await expectForbidden(
      () =>
        managerMain.stocktakes.approve({ sessionId: stCounterSod.sessionId }),
      "INV Maker===Checker stocktake assigned counter approving own counted session",
      /فصل المهام/,
    );
    await managerMain.stocktakes.cancel({
      sessionId: stCounterSod.sessionId,
      reason: "إلغاء جلسة اختبار فصل مهام العداد",
    });

    // (3-هـ) سلسلة H2R: مسؤول الموارد البشرية (HR_OFFICER) ينشئ طلب سلفة ومخالصة نهاية خدمة ويحاول اعتمادهما أو صرفهما من الخزينة -> FORBIDDEN
    await ownerCaller.treasury.fundTreasury({
      branchId: world.branches.mainId,
      amount: "2000000.00",
      description: "تمويل خزينة لفحص ضوابط صرف الموارد البشرية",
      clientRequestId: "sec7-s3-h2r-fund",
    });

    const emp = await hrCaller.employees.create({
      firstName: "ماجد",
      fatherName: "سلمان",
      lastName: "الدليمي",
      position: "فني تجهيز مطبوعات",
      department: "الإنتاج",
      branchId: world.branches.mainId,
      payType: "monthly",
      preferredPayoutMethod: "CASH",
      salary: "750000.00",
      allowances: "150000.00",
      attendanceExempt: true,
      hireDate: "2025-06-01",
      annualLeaveBalance: 14,
      sickLeaveBalance: 14,
    });
    if (!emp) {
      throw new Error("Expected created employee");
    }

    const hrLoan = await hrCaller.hrEnterprise.loans.request({
      employeeId: emp.id,
      branchId: world.branches.mainId,
      amount: "150000.00",
      installmentsCount: 3,
      monthlyDeduction: "50000.00",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      reason: "سلفة طارئة لاختبار فصل المهام وصرف الخزينة",
      clientRequestId: "sec7-s3-h2r-loan-001",
    });

    // HR يُحجب عن مراجعة/اعتماد طلب السلفة الذي أنشأه
    await expectForbidden(
      () =>
        hrCaller.hrEnterprise.loans.review({
          id: hrLoan.id,
          action: "APPROVE",
        }),
      "H2R Maker===Checker HR reviewing own loan request",
    );
    // المدير المستقل يعتمد الطلب إدارياً، ثم يحاول مسؤول HR تنفيذ الصرف المالي من الخزينة -> FORBIDDEN!
    await managerMain.hrEnterprise.loans.review({
      id: hrLoan.id,
      action: "APPROVE",
    });
    await expectForbidden(
      () =>
        hrCaller.hrEnterprise.loans.disburse({
          id: hrLoan.id,
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
        }),
      "H2R HR officer attempting treasury payout of employee advance",
    );
    // المالك يصرف السلفة أصولياً (150,000.00 د.ع) حتى نختبر تسويتها واستردادها عند مخالصة إنهاء الخدمة
    await ownerCaller.hrEnterprise.loans.disburse({
      id: hrLoan.id,
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    // كما أن مدير الفرع نفسه إذا أنشأ طلب سلفة يُحجب عن اعتماده ذاتياً (Maker === Checker)!
    const emp2 = await hrCaller.employees.create({
      firstName: "رائد",
      fatherName: "كريم",
      lastName: "الشمري",
      position: "منسق مخزن",
      department: "اللوجستيات",
      branchId: world.branches.mainId,
      payType: "monthly",
      preferredPayoutMethod: "CASH",
      salary: "700000.00",
      allowances: "100000.00",
      attendanceExempt: true,
      hireDate: "2025-06-01",
    });
    if (!emp2) {
      throw new Error("Expected created second employee");
    }
    const mgrSelfLoan = await managerMain.hrEnterprise.loans.request({
      employeeId: emp2.id,
      branchId: world.branches.mainId,
      amount: "100000.00",
      installmentsCount: 2,
      monthlyDeduction: "50000.00",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      reason: "اختبار منع المدير من اعتماد طلب سلفته الذاتي",
      clientRequestId: "sec7-s3-h2r-mgr-self-loan",
    });
    await expectForbidden(
      () =>
        managerMain.hrEnterprise.loans.review({
          id: mgrSelfLoan.id,
          action: "APPROVE",
        }),
      "H2R Maker===Checker manager self-reviewing own loan request",
    );

    // مسؤول HR يُعد مخالصة إنهاء الخدمة (مع استرداد كامل السلفة 150,000 د.ع) ويحاول تنفيذ صرف سند التسوية النهائي من الخزينة -> FORBIDDEN!
    const finalStmt = await hrCaller.attendance.employeeStatement({
      employeeId: emp.id,
      period: currentMonth,
      employmentEndOverride: today,
    });
    if (!finalStmt) {
      throw new Error("Expected HR employeeStatement");
    }
    const hrTerm = await hrCaller.promotions.createTermination({
      employeeId: emp.id,
      terminationType: "استقالة",
      lastDay: today,
      breakdown: {
        earnedGrossWages: finalStmt.expectedEarnedGrossWages,
        eosBenefit: "200000.00",
        leaveCompensation: "50000.00",
        advanceRecovery: "150000.00",
      },
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      settlementEvidenceNote: "مخالصة إنهاء خدمة لاختبار حجب صرف الخزينة عن HR",
      zeroAmountsAttested: true,
      reason: "انتهاء العقد لاختبار فصل المهام",
    });
    await expectForbidden(
      () => hrCaller.promotions.completeTermination({ id: hrTerm.id }),
      "H2R HR officer attempting treasury payout of termination voucher",
    );
    // المالك يعتمد الصرف النهائي أصولياً بفصل المهام فتتصفر سلفة الموظف وتبقى القيود متوازنة 100%
    const completedTerm = await ownerCaller.promotions.completeTermination({
      id: hrTerm.id,
    });
    expect(completedTerm.settlementVoucher).not.toBeNull();

    const integrity3 = await verifySystemIntegrityAndZeroOrphans(reportingMonth);
    expect(integrity3.imbalancedJournals).toBe(0);
    expect(integrity3.reconcileSummary.employeeAdvancesDriftCount).toBe(0);
    expect(integrity3.reconcileSummary.inventoryDriftCount).toBe(0);
    expect(integrity3.reconcileSummary.doubleEntryJournalImbalance).toBe("0.00");

    evidence.record({
      chain: "INV + H2R (SoD Matrix)",
      scenario: "7C — الخطوة 3 (د، هـ): فصل المهام في تسويات وجرد المخزون وحجب صرف السلف ومخالصات نهاية الخدمة عن HR",
      pathType: "EXCEPTION",
      stepNo: 6,
      businessAction:
        "محاولة المدير اعتماد تسوية مخزنية أنشأها أو اعتماد جرد أنشأه أو عدّه بنفسه، ومحاولة مسؤول HR اعتماد وصرف سلفة موظف وصرف سند مخالصة نهاية الخدمة من الخزينة",
      actorName: "مدير الفرع (عمر) / مسؤول الموارد البشرية (نور)",
      actorRole: "manager / hr",
      expected:
        "رفض جميع محاولات الاعتماد الذاتي وصرف الخزينة غير المخول بـ FORBIDDEN مع صفر قيود غير متوازنة وصفر انحراف في سلف الموظفين والمخزون",
      actual: `حُجب الاعتماد الذاتي للتسوية (#${selfAdj.requestId}) وللجردين (${stCreatorSod.code}, ${stCounterSod.code})، وحُجب اعتماد وصرف السلفة (#${hrLoan.id}, #${mgrSelfLoan.id}) وصرف مخالصة التقاعد/الاستقالة (#${hrTerm.id}) بـ FORBIDDEN`,
      documentRefs: [
        `ADJ-${selfAdj.requestId}`,
        stCreatorSod.code,
        stCounterSod.code,
        `LOAN-${hrLoan.id}`,
        `TERM-${hrTerm.id}`,
      ],
      passed: true,
    });
  }, 180_000);

  it("7D (الخطوة 4). حصانة دور المدقق الداخلي للقراءة فقط (Read-Only Auditor) عبر السلاسل الخمس، قراءة التقارير القانونية وحزمة المدقق، وثبات توازن الأستاذ العام وصفر الأيتام", async () => {
    const world = await seedProtocolFoundation();
    const today = await currentReportingDate();
    const currentMonth = await currentReportingMonth();
    const baghdadToday = await currentBaghdadDate();
    const closedMonth = "2026-11";

    // تنفيذ دورة مالية ومخزنية حقيقية وإقفال شهر 2026-11 حتى تتوافر بيانات حقيقية وقفل مالي لاختبار اختراق الكتابة وقراءة حزمة المدقق!
    await stockWarehouseAuthentically(
      world,
      [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "50",
          unitPrice: "4000.00",
        },
      ],
      "sec7-s4-seed",
    );

    const ownerCaller = await createCallerForUser(ACTORS.OWNER);
    const adminChecker = await createCallerForUser(ACTORS.ADMIN_CHECKER);
    const managerMain = await createCallerForUser(ACTORS.MANAGER_MAIN);
    const cashierMain = await createCallerForUser(ACTORS.CASHIER_MAIN);
    const accountantCaller = await createCallerForUser(ACTORS.ACCOUNTANT);
    const hrCaller = await createCallerForUser(ACTORS.HR_OFFICER);
    const defaultAuditor = await createCallerForUser(ACTORS.AUDITOR);

    const shift = await cashierMain.shifts.open({
      branchId: world.branches.mainId,
      openingBalance: "0",
      shiftType: "RETAIL",
    });
    const realSale = await cashierMain.sales.create({
      branchId: world.branches.mainId,
      shiftId: shift.shiftId,
      customerId: world.customers.nahrainB2BId,
      priceTier: "WHOLESALE",
      paymentMode: "CREDIT",
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "20", // 20 × 6,500 = 130,000.00 د.ع
        },
      ],
      clientRequestId: "sec7-s4-real-sale-001",
    });
    await cashierMain.shifts.close({
      shiftId: shift.shiftId,
      countedCash: "0.00",
    });

    await ownerCaller.periodLock.bootstrapSequence({
      mode: "START_FRESH",
      firstCloseMonth: closedMonth,
      reason: "تهيئة قفل شهر 2026-11 لفحص محاولة المدقق إعادة فتح الفترة المقفلة",
      reference: "SEC7-CLOSE-2026-11",
    });
    const closeReq = await managerMain.periodLock.requestClose({
      month: closedMonth,
    });
    const closeCert = await adminChecker.periodLock.approveClose({
      requestId: closeReq.id,
      notes: "اعتماد إقفال شهر 2026-11",
    });

    const empForH2rAttack = await hrCaller.employees.create({
      firstName: "وسام",
      fatherName: "حيدر",
      lastName: "العامري",
      position: "موظف أرشيف",
      department: "الإدارة",
      branchId: world.branches.mainId,
      payType: "monthly",
      preferredPayoutMethod: "CASH",
      salary: "600000.00",
      allowances: "100000.00",
      attendanceExempt: true,
      hireDate: "2025-01-01",
    });
    if (!empForH2rAttack) {
      throw new Error("Expected created employee for H2R auditor write-block test");
    }

    const allAccounts = await accountantCaller.accounts.list();
    const expAcc = allAccounts.find((a) => a.type === "EXPENSE")!;
    const liabAcc = allAccounts.find(
      (a) =>
        ["ACCRUED_EXPENSES", "OTHER_LIABILITY", "CAPITAL", "OWNER_CURRENT"].includes(
          a.systemRole ?? "",
        ),
    )!;

    // 4-أ: التحقق من أن المدقق الافتراضي (قبل تفويض رؤية التكلفة) محجوب عن التقارير الحاملة للتكلفة ومسموح له بقراءة جاهزية/ملفات المحاسبة القانونية وسجل التدقيق ومبيعات مجردة التكلفة
    const readinessByDefaultAuditor =
      await defaultAuditor.statutoryAccounting.readiness();
    const profilesByDefaultAuditor =
      await defaultAuditor.statutoryAccounting.profiles();
    const salesReportRedactedForAuditor =
      await defaultAuditor.reports.salesReport({
        from: today,
        to: today,
      });
    expect(readinessByDefaultAuditor).toBeDefined();
    expect(profilesByDefaultAuditor.length).toBeGreaterThanOrEqual(1);
    expect(salesReportRedactedForAuditor.rows.length).toBe(1);
    expect(salesReportRedactedForAuditor.rows[0]?.costTotal).toBeNull();
    expect(salesReportRedactedForAuditor.rows[0]?.profit).toBeNull();

    await expectForbidden(
      () =>
        defaultAuditor.statutoryAccounting.accountantPack({
          from: "2026-11-01",
          to: today,
        }),
      "un-delegated auditor accessing cost-bearing statutory accountantPack",
    );

    // 4-ب: تفويض المدقق القانوني رسمياً من المالك برؤية التكلفة والقوائم القانونية وحزمة المدقق (دون أي صلاحية كتابة!)
    const auditorBeforeUpdate = await ownerCaller.users.get({
      userId: ACTORS.AUDITOR,
    });
    await ownerCaller.users.update({
      userId: ACTORS.AUDITOR,
      expectedOperationPolicyRevision:
        auditorBeforeUpdate?.operationPolicyRevision ?? 0,
      operationPolicy: {
        version: 1,
        grants: {
          "operation.statutoryAccounting.readiness": true,
          "operation.statutoryAccounting.profiles": true,
          "operation.statutoryAccounting.detail": true,
          "operation.statutoryAccounting.trialBalance": true,
          "operation.statutoryAccounting.incomeStatement": true,
          "operation.statutoryAccounting.balanceSheet": true,
          "operation.statutoryAccounting.generalJournal": true,
          "operation.statutoryAccounting.accountantPack": true,
        },
        dataVisibility: {
          purchaseCost: true,
          profitMargin: true,
        },
      },
    });

    // إعادة إنشاء مستدعي المدقق لتحميل السياسة المفوضة حديثاً من قاعدة البيانات كما يفعل السياق الحي
    const auditorCaller = await createCallerForUser(ACTORS.AUDITOR);

    // الآن نهجم بدور المدقق المفوض بالتكلفة على عمليات الكتابة في جميع السلاسل الخمس (O2C, P2P, R2R, INV, H2R) -> يجب رفضها جميعاً بـ FORBIDDEN!
    // 1) O2C: إصدار فاتورة بيع + إصدار سند قبض
    await expectForbidden(
      () =>
        auditorCaller.sales.create({
          branchId: world.branches.mainId,
          customerId: world.customers.nahrainB2BId,
          priceTier: "WHOLESALE",
          paymentMode: "CREDIT",
          lines: [
            {
              variantId: world.products.paperA4.variantId,
              productUnitId: world.products.paperA4.baseUnitId,
              quantity: "1",
            },
          ],
          clientRequestId: "sec7-s4-auditor-o2c-sale",
        }),
      "auditor attempting O2C invoice creation",
    );
    await expectForbidden(
      () =>
        auditorCaller.vouchers.create({
          voucherType: "RECEIPT",
          branchId: world.branches.mainId,
          amount: "10000.00",
          paymentMethod: "CASH",
          partyType: "CUSTOMER",
          partyId: world.customers.nahrainB2BId,
          description: "محاولة المدقق إصدار سند قبض",
          clientRequestId: "sec7-s4-auditor-o2c-voucher",
        }),
      "auditor attempting O2C receipt voucher creation",
    );

    // 2) P2P: إنشاء أمر شراء + طلب دفع لمورد
    await expectForbidden(
      () =>
        auditorCaller.purchases.createOrder({
          supplierId: world.suppliers.dijlaPaperId,
          branchId: world.branches.mainId,
          settlementType: "CREDIT",
          items: [
            {
              variantId: world.products.tonerHp.variantId,
              productUnitId: world.products.tonerHp.baseUnitId,
              quantity: "5",
              unitPrice: "15000.00",
            },
          ],
          clientRequestId: "sec7-s4-auditor-p2p-po",
        }),
      "auditor attempting P2P purchase order creation",
    );
    await expectForbidden(
      () =>
        auditorCaller.supplierPayments.requestPayment({
          supplierId: world.suppliers.dijlaPaperId,
          branchId: world.branches.mainId,
          requestKey: "sec7-s4-auditor-p2p-pay",
          currency: "IQD",
          amount: "10000.00",
          currencyAmount: "10000.00",
          paymentMethod: "TRANSFER",
          externalReference: "AUD-ATTACK-01",
          evidenceType: "TRANSFER_RECEIPT",
          evidenceReference: "AUD-ATTACK-01",
          reason: "محاولة المدقق طلب صرف لمورد",
          allocations: [
            {
              supplierInvoiceId: 1,
              invoiceVersion: 1,
              amount: "10000.00",
              currencyAmount: "10000.00",
            },
          ],
        }),
      "auditor attempting P2P supplier payment request",
    );

    // 3) R2R: إدخال قيد يومية يدوي + إعادة فتح فترة مالية مقفلة + تعديل الدليل المحاسبي القانوني
    await expectForbidden(
      () =>
        auditorCaller.accounts.createManualJournal({
          entryDate: today,
          branchId: world.branches.mainId,
          notes: "محاولة المدقق ترحيل قيد يومية يدوي",
          lines: [
            { accountId: expAcc.id, debit: "25000.00", credit: "0.00" },
            { accountId: liabAcc.id, debit: "0.00", credit: "25000.00" },
          ],
        }),
      "auditor attempting R2R manual journal entry",
    );
    await expectForbidden(
      () =>
        auditorCaller.periodLock.unlock({
          expectedPeriodId: closeCert.periodId,
          reason: "محاولة المدقق كسر قفل الفترة المالية المقفلة",
          password: OWNER_PLAIN_PASSWORD,
        }),
      "auditor attempting R2R closed period reopen",
    );
    await expectForbidden(
      () => auditorCaller.statutoryAccounting.seedIraqiUnified(),
      "auditor attempting R2R statutory COA mutation",
    );

    // 4) INV: تحويل مخزني بين الفروع + تسوية مخزنية
    await expectForbidden(
      () =>
        auditorCaller.inventory.transferBatch({
          fromBranchId: world.branches.mainId,
          toBranchId: world.branches.salesId,
          items: [
            { variantId: world.products.paperA4.variantId, baseQuantity: 5 },
          ],
          clientRequestId: "sec7-s4-auditor-inv-transfer",
        }),
      "auditor attempting INV stock transfer",
    );
    await expectForbidden(
      () =>
        auditorCaller.inventory.adjust({
          variantId: world.products.paperA4.variantId,
          branchId: world.branches.mainId,
          targetQuantity: 0,
          reason: "CORRECTION",
          notes: "محاولة المدقق تصفير المخزون بتسوية",
          clientRequestId: "sec7-s4-auditor-inv-adjust",
        }),
      "auditor attempting INV stock adjustment",
    );

    // 5) H2R: تشغيل مسير رواتب + إنشاء مخالصة إنهاء خدمة
    await expectForbidden(
      () =>
        auditorCaller.payroll.generate({
          period: "2026-12",
          allowStaleAttendance: true,
          staleAttendanceReason: "محاولة المدقق توليد مسير رواتب",
        }),
      "auditor attempting H2R payroll generation",
    );
    await expectForbidden(
      () =>
        auditorCaller.promotions.createTermination({
          employeeId: empForH2rAttack.id,
          terminationType: "استقالة",
          lastDay: baghdadToday,
          breakdown: {
            earnedGrossWages: "0.00",
            eosBenefit: "100000.00",
          },
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          settlementEvidenceNote: "محاولة المدقق إنشاء مخالصة نهاية خدمة",
          zeroAmountsAttested: true,
          reason: "اختبار منع الكتابة في الموارد البشرية",
        }),
      "auditor attempting H2R termination creation",
    );

    evidence.record({
      chain: "O2C + P2P + R2R + INV + H2R (Auditor Write-Block)",
      scenario: "7D — الخطوة 4 (أ): حجب جميع محاولات التعديل والكتابة عن دور المدقق عبر السلاسل الخمس",
      pathType: "EXCEPTION",
      stepNo: 7,
      businessAction:
        "محاولة المدقق الداخلي (حتى بعد تفويضه برؤية التكلفة) الكتابة في O2C (فاتورة/سند قبض)، P2P (أمر شراء/دفعة مورد)، R2R (قيد يومية/إعادة فتح فترة مقفلة)، INV (تحويل/تسوية)، وH2R (مسير رواتب/إنهاء خدمة)",
      actorName: "المدقق الداخلي — مازن العاني",
      actorRole: "auditor",
      precondition: `فترة 2026-11 مقفلة بشهادة ${closeCert.certificateNumber} والنظام يحتوي فواتير ومخزون وموظفين`,
      expected:
        "رفض جميع عمليات الكتابة الإحدى عشرة عبر السلاسل الخمس بـ FORBIDDEN خادمياً دون أي تعديل على البيانات",
      actual:
        "رُفضت جميع محاولات الكتابة الإحدى عشرة عبر O2C وP2P وR2R وINV وH2R بـ FORBIDDEN خادمياً مع بقاء قفل الفترة والأرصدة سليمة 100%",
      documentRefs: [realSale.invoiceNumber, closeCert.certificateNumber],
      passed: true,
    });

    // 4-ج: إثبات قدرة المدقق المفوض على قراءة كافة القوائم المالية القانونية وحزمة المدقق (accountantPack) وسجل التدقيق بنظافة وتوازن تام!
    const audStatTrialBalance = await auditorCaller.statutoryAccounting.trialBalance({
      from: "2026-11-01",
      to: today,
    });
    const audStatIncome = await auditorCaller.statutoryAccounting.incomeStatement({
      from: "2026-11-01",
      to: today,
    });
    const audStatBalanceSheet = await auditorCaller.statutoryAccounting.balanceSheet({
      asOf: today,
    });
    const audGeneralJournal = await auditorCaller.statutoryAccounting.generalJournal({
      from: "2026-11-01",
      to: today,
    });
    const audAccountantPack = await auditorCaller.statutoryAccounting.accountantPack({
      from: "2026-11-01",
      to: today,
    });
    const audForensicLogs = await auditorCaller.audit.list({
      limit: 50,
    });

    expect(audStatTrialBalance.available).toBe(true);
    if (audStatTrialBalance.available) {
      expect(audStatTrialBalance.totals.difference).toBe("0.00");
      expect(audStatTrialBalance.unmapped.lineCount).toBe(0);
    }
    expect(audStatIncome.available).toBe(true);
    expect(audStatBalanceSheet.available).toBe(true);
    if (audStatBalanceSheet.available) {
      expect(audStatBalanceSheet.totals.difference).toBe("0.00");
    }
    expect(audGeneralJournal.available).toBe(true);
    expect(audAccountantPack.available).toBe(true);
    expect(audForensicLogs.rows.length).toBeGreaterThan(0);

    // 4-د: الفحص الجنائي الختامي لسلامة القاعدة بعد جميع الهجمات المرفوضة: صفر سجلات يتيمة وصفر انحراف في الأستاذ العام (0.00)!
    const finalIntegrity = await verifySystemIntegrityAndZeroOrphans(currentMonth);
    expect(finalIntegrity.orphanInvoiceItems).toBe(0);
    expect(finalIntegrity.orphanPurchaseOrderItems).toBe(0);
    expect(finalIntegrity.orphanGoodsReceiptItems).toBe(0);
    expect(finalIntegrity.orphanSupplierInvoiceLines).toBe(0);
    expect(finalIntegrity.orphanJournalLines).toBe(0);
    expect(finalIntegrity.orphanConsignments).toBe(0);
    expect(finalIntegrity.imbalancedJournals).toBe(0);
    expect(finalIntegrity.reconcileSummary.customerDriftCount).toBe(0);
    expect(finalIntegrity.reconcileSummary.supplierDriftCount).toBe(0);
    expect(finalIntegrity.reconcileSummary.deliveryDriftCount).toBe(0);
    expect(finalIntegrity.reconcileSummary.inventoryDriftCount).toBe(0);
    expect(finalIntegrity.reconcileSummary.ledgerDriftCount).toBe(0);
    expect(finalIntegrity.reconcileSummary.journalOrphansCount).toBe(0);
    expect(finalIntegrity.reconcileSummary.employeeAdvancesDriftCount).toBe(0);
    expect(finalIntegrity.reconcileSummary.doubleEntryImbalancedCount).toBe(0);
    expect(finalIntegrity.reconcileSummary.doubleEntryJournalImbalance).toBe("0.00");

    evidence.record({
      chain: "R2R + ALL CHAINS (Auditor Statutory Read & Zero-Orphan Integrity)",
      scenario: "7D — الخطوة 4 (ب): قراءة المدقق للتقارير القانونية وحزمة المدقق وتدقيق صفر الأيتام والتوازن 0.00",
      pathType: "HAPPY",
      stepNo: 8,
      businessAction:
        "قراءة المدقق لميزان المراجعة القانوني وقائمة الدخل والميزانية العمومية واليومية العامة وحزمة المدقق وسجلات التدقيق، ثم فحص سلامة القاعدة وتوازن الأستاذ بعد كل الهجمات المرفوضة",
      actorName: "المدقق الداخلي — مازن العاني",
      actorRole: "auditor",
      expected:
        "نجاح قراءة كافة القوائم القانونية وحزمة المدقق بفرق 0.00، مع صفر سجلات يتيمة في جميع الجداول وانحراف أستاذ عام = 0.00",
      actual: `قُرئت القوائم القانونية وحزمة المدقق بنجاح (فرق ميزان المراجعة القانوني = ${audStatTrialBalance.available ? audStatTrialBalance.totals.difference : "N/A"}، فرق الميزانية = ${audStatBalanceSheet.available ? audStatBalanceSheet.totals.difference : "N/A"})، سجلات التدقيق المرصودة = ${audForensicLogs.rows.length}، الأيتام = 0، انحراف القيد المزدوج = ${finalIntegrity.reconcileSummary.doubleEntryJournalImbalance}`,
      documentRefs: [closeCert.certificateNumber, realSale.invoiceNumber],
      passed: true,
    });
  }, 180_000);
});
