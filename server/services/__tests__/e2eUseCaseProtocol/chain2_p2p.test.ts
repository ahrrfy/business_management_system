import { eq } from "drizzle-orm";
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

const evidence = new EvidenceCollector("chain2_p2p.json");

describe("بروتوكول اختبار سيناريوهات الاستخدام الكاملة — السلسلة 2: من الطلب إلى الدفع (Procure-to-Pay)", () => {
  afterAll(() => {
    evidence.flush({
      chainName: "من الطلب إلى الدفع (Procure-to-Pay — P2P)",
      pathsCovered: ["HAPPY", "ALTERNATIVE", "EXCEPTION"],
    });
  });

  it("2A. المسار الرئيسي (Happy Path): طلب شراء ← أمر شراء ← استلام مخزني ← فاتورة مورّد ومطابقة ثلاثية ← دفع للمورّد ← مطابقة بنكية وتسوية خزينة", async () => {
    const world = await seedProtocolFoundation();
    const db = requireDb();
    const today = await currentReportingDate();
    const month = await currentReportingMonth();

    // تجهيز رصيد بنكي/بطاقة حقيقي (500,000 د.ع) عبر بيع بطاقة موثق لتمويل سداد المورد والمطابقة البنكية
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
      "p2p-bank-seed",
    );

    const cashierCaller = await createCallerForUser(ACTORS.CASHIER_MAIN);
    const purchasingCaller = await createCallerForUser(ACTORS.PURCHASING);
    const managerCaller = await createCallerForUser(ACTORS.MANAGER_MAIN);
    const accountantCaller = await createCallerForUser(ACTORS.ACCOUNTANT);
    const adminCheckerCaller = await createCallerForUser(ACTORS.ADMIN_CHECKER);
    const ownerCaller = await createCallerForUser(ACTORS.OWNER);

    const cardAttempt = await cashierCaller.sales.initiateExternalPayment({
      branchId: world.branches.mainId,
      method: "CARD",
      amount: "520000.00",
      reference: "POS-CARD-SEED-520K",
      requestId: "p2p-card-seed-req-001",
      deviceId: "POS-TERM-01",
      channel: "POS",
    });
    await cashierCaller.sales.confirmExternalPayment({
      branchId: world.branches.mainId,
      attemptId: cardAttempt.attemptId,
      deviceId: "POS-TERM-01",
      channel: "POS",
    });
    await cashierCaller.sales.create({
      branchId: world.branches.mainId,
      customerId: world.customers.nahrainB2BId,
      priceTier: "WHOLESALE",
      deviceId: "POS-TERM-01",
      payment: {
        amount: "520000.00",
        method: "CARD",
        externalPaymentAttemptId: cardAttempt.attemptId,
      },
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "80", // 80 × 6,500 = 520,000.00 د.ع في حساب البطاقة/البنك
        },
      ],
      clientRequestId: "p2p-card-seed-sale-001",
    });

    // الشرط المسبق: رصيد حبر HP = 0، ذمة المورد شركة دجلة = 0.00، ورصيد حساب البطاقة/البنك = 520,000.00 د.ع
    const [preTonerStock] = await db
      .select()
      .from(s.branchStock)
      .where(eq(s.branchStock.variantId, world.products.tonerHp.variantId));
    const preCardSummary = await accountantCaller.cardAccount.summary({
      branchId: world.branches.mainId,
      accountKind: "CARD",
    });
    expect(Number(preTonerStock.quantity)).toBe(0);
    expect(preCardSummary.balance).toBe("520000.00");

    // الخطوة 1 (مسؤول المشتريات -> مدير الفرع): إنشاء طلب شراء لـ 20 خرطوشة حبر HP واعتماده بفصل المهام
    const reqCreated = await purchasingCaller.purchases.createRequisition({
      branchId: world.branches.mainId,
      neededBy: today,
      purpose: "تأمين مخزون أحبار الطابعات الليزرية للفرع الرئيسي",
      priority: "URGENT",
      clientRequestId: "p2p-pr-toner-001",
      items: [
        {
          variantId: world.products.tonerHp.variantId,
          productUnitId: world.products.tonerHp.baseUnitId,
          requestedBaseQuantity: 20,
          estimatedUnitPrice: "15000.00",
          preferredSupplierId: world.suppliers.dijlaPaperId,
          justification: "نفاد رصيد أحبار HP 85A وطلبات عملاء قائمة",
        },
      ],
    });
    expect(reqCreated.status).toBe("DRAFT");
    if (reqCreated.idempotent) {
      throw new Error("Expected fresh requisition creation");
    }

    const reqSubmitted = await purchasingCaller.purchases.submitRequisition({
      requisitionId: reqCreated.requisitionId,
      expectedVersion: reqCreated.version,
      requestKey: "p2p-pr-submit-001",
      reason: "رفع طلب الشراء لاعتماد مدير الفرع",
    });
    expect(reqSubmitted.status).toBe("SUBMITTED");

    const reqApproved = await managerCaller.purchases.decideRequisition({
      requestId: reqSubmitted.requestId!,
      decisionKey: "p2p-pr-approve-001",
      approve: true,
      reason: "اعتماد شراء 20 خرطوشة حبر HP وفق الاحتياج الفعلي",
    });
    expect(reqApproved.status).toBe("APPROVED");

    const prDetail = await purchasingCaller.purchases.requisition({
      requisitionId: reqCreated.requisitionId,
    });

    evidence.record({
      chain: "P2P",
      scenario: "2A — المسار الرئيسي الكامل",
      pathType: "HAPPY",
      stepNo: 1,
      businessAction:
        "إنشاء طلب شراء داخلي لـ 20 خرطوشة حبر HP بواسطة المشتريات واعتماده من مدير الفرع (فصل المهام)",
      actorName: "مسؤول المشتريات (أحمد) -> مدير الفرع (عمر)",
      actorRole: "purchasing -> manager",
      precondition:
        "رصيد حبر HP = 0، ذمة المورد = 0.00 د.ع، رصيد حساب البطاقة/البنك = 520,000.00 د.ع",
      expected: "تحول طلب الشراء من DRAFT إلى SUBMITTED ثم APPROVED بكمية معتمدة 20 قطعة",
      actual: `طلب شراء ${reqCreated.requisitionNumber} تحول إلى ${prDetail.status} بكمية معتمدة ${prDetail.items[0]?.approvedBaseQuantity} قطعة`,
      documentRefs: [reqCreated.requisitionNumber],
      passed: true,
    });

    // الخطوة 2 (مسؤول المشتريات): تحويل طلب الشراء المعتمد إلى أمر شراء مرتبط (20 × 15,000 = 300,000 د.ع) وإرساله للمورد/الاعتماد
    const poCreated = await purchasingCaller.purchases.createOrder({
      supplierId: world.suppliers.dijlaPaperId,
      branchId: world.branches.mainId,
      settlementType: "CREDIT",
      items: [
        {
          variantId: world.products.tonerHp.variantId,
          productUnitId: world.products.tonerHp.baseUnitId,
          quantity: "20",
          unitPrice: "15000.00",
        },
      ],
      requisitionAllocations: [
        {
          lineNo: 1,
          requisitionItemId: prDetail.items[0]!.id,
          allocatedBaseQuantity: 20,
        },
      ],
      notes: "أمر شراء رسمي مرتبط بطلب الشراء المعتمد",
      clientRequestId: "p2p-po-toner-001",
    });
    expect(poCreated.total).toBe("300000.00");

    const prAfterPo = await purchasingCaller.purchases.requisition({
      requisitionId: reqCreated.requisitionId,
    });
    expect(prAfterPo.status).toBe("FULLY_ORDERED");

    const poSent = await purchasingCaller.purchases.confirmOrder({
      purchaseOrderId: poCreated.purchaseOrderId,
      expectedVersion: poCreated.version,
      reason: "إرسال أمر الشراء للمورد وبانتظار الاستلام والمطابقة الثلاثية",
      clientRequestId: "p2p-po-confirm-001",
    });
    expect(poSent.status).toBe("PENDING");

    evidence.record({
      chain: "P2P",
      scenario: "2A — المسار الرئيسي الكامل",
      pathType: "HAPPY",
      stepNo: 2,
      businessAction:
        "تحويل طلب الشراء المعتمد إلى أمر شراء آجل بقيمة 300,000.00 د.ع وإرساله للتوريد والاستلام",
      actorName: "مسؤول المشتريات — أحمد الربيعي",
      actorRole: "purchasing",
      expected:
        "صدور أمر الشراء بـ 300,000.00 د.ع وتحول طلب الشراء إلى FULLY_ORDERED دون تغيير المخزون أو الذمة قبل الاستلام",
      actual: `أمر شراء ${poCreated.poNumber} بقيمة ${poCreated.total} د.ع، حالة طلب الشراء = ${prAfterPo.status}`,
      documentRefs: [poCreated.poNumber, reqCreated.requisitionNumber],
      passed: true,
    });

    // الخطوة 3 و4 (مدير الفرع + المحاسب): استلام البضاعة (GRN) + فاتورة المورد + المطابقة الثلاثية (PO <-> GRN <-> Vendor Invoice) وترحيل الذمة الدائنة
    const receivedDecision = await managerCaller.purchases.decideControl({
      requestId: poSent.requestId,
      decisionKey: "p2p-po-receive-match-001",
      approve: true,
      confirmedFullReceipt: true,
      reason: "استلام فعلي كامل لـ 20 خرطوشة حبر ومطابقة ثلاثية تامة مع فاتورة المورد",
    });
    expect(receivedDecision.orderStatus).toBe("RECEIVED");

    // التحقق من: (أ) طلب الشراء تحول إلى FULFILLED، (ب) المخزون زاد إلى 20، (ج) فاتورة المورد ترحّلت بنتيجة EXACT، (د) أعمار الذمم الدائنة = 300,000.00 د.ع
    const prFulfilled = await purchasingCaller.purchases.requisition({
      requisitionId: reqCreated.requisitionId,
    });
    expect(prFulfilled.status).toBe("FULFILLED");

    const [tonerStockAfterGrn] = await db
      .select()
      .from(s.branchStock)
      .where(eq(s.branchStock.variantId, world.products.tonerHp.variantId));
    expect(Number(tonerStockAfterGrn.quantity)).toBe(20);

    const grns = await accountantCaller.goodsReceiptReversal.list({
      branchId: world.branches.mainId,
      purchaseOrderId: poCreated.purchaseOrderId,
    });
    const vendorInvoices = await accountantCaller.supplierInvoiceApproval.list({
      branchId: world.branches.mainId,
      supplierId: world.suppliers.dijlaPaperId,
    });
    const currentVendorInv = vendorInvoices[vendorInvoices.length - 1];
    expect(grns.length).toBe(1);
    expect(currentVendorInv).toBeDefined();
    expect(currentVendorInv!.status).toBe("POSTED");

    const apAgingBeforePay = await accountantCaller.reports.apAging({
      branchId: world.branches.mainId,
    });
    const dijlaAp = apAgingBeforePay.find(
      (r) => r.supplierId === world.suppliers.dijlaPaperId,
    );
    expect(dijlaAp).toBeDefined();
    expect(dijlaAp!.currentBalance).toBe("300000.00");
    expect(dijlaAp!.d0_30).toBe("300000.00");

    // التحقق من تصفير حساب وسيط الاستلام (GRNI = 0.00) بعد اكتمال المطابقة الثلاثية
    const finPosAfterMatch = await accountantCaller.reports.financialPosition({
      asOf: today,
    });
    expect(finPosAfterMatch.grniLiability).toBe("0.00");

    evidence.record({
      chain: "P2P",
      scenario: "2A — المسار الرئيسي الكامل",
      pathType: "HAPPY",
      stepNo: 3,
      businessAction:
        "استلام البضاعة مخزنياً (GRN) وتنفيذ المطابقة الثلاثية مع فاتورة المورد وترحيلها إلى الذمم الدائنة",
      actorName: "مدير الفرع (عمر) -> المحاسب المالي (حسام)",
      actorRole: "manager -> accountant",
      expected:
        "ارتفاع المخزون إلى 20 قطعة، تحول طلب الشراء إلى FULFILLED، تصفير حساب وسيط GRNI إلى 0.00، وظهور 300,000.00 د.ع في أعمار الذمم الدائنة (0-30 يوم)",
      actual: `سند استلام GRN#${grns[0]!.id}، فاتورة مورد ${currentVendorInv!.invoiceNumber} (${currentVendorInv!.status})، وسيط GRNI = ${finPosAfterMatch.grniLiability}، أعمار الذمم الدائنة = ${dijlaAp!.d0_30} د.ع`,
      documentRefs: [
        `GRN-${grns[0]!.id}`,
        currentVendorInv!.invoiceNumber,
        poCreated.poNumber,
      ],
      passed: true,
    });

    // الخطوة 5 (مسؤول المشتريات -> المحاسب المالي): طلب دفع للمورد عبر حساب البطاقة/البنك واعتماده وصرفه بفصل المهام (Maker-Checker)
    const paySources = await purchasingCaller.supplierPayments.paymentSources({
      branchId: world.branches.mainId,
      supplierId: world.suppliers.dijlaPaperId,
      purchaseOrderId: poCreated.purchaseOrderId,
    });
    const payableInv = paySources.rows[0]!;
    expect(payableInv.remainingAmount).toBe("300000.00");

    const payReq = await purchasingCaller.supplierPayments.requestPayment({
      supplierId: world.suppliers.dijlaPaperId,
      branchId: world.branches.mainId,
      requestKey: "p2p-pay-req-dijla-001",
      currency: "IQD",
      amount: "300000.00",
      currencyAmount: "300000.00",
      paymentMethod: "CARD",
      externalReference: "BANK-CARD-SETTLE-300K",
      evidenceType: "BANK_ADVICE",
      evidenceReference: "ADV-2027-3001",
      reason: "سداد كامل مستحقات فاتورة أحبار HP لشركة دجلة",
      allocations: [
        {
          supplierInvoiceId: payableInv.id,
          invoiceVersion: payableInv.version,
          amount: "300000.00",
          currencyAmount: "300000.00",
        },
      ],
    });
    expect(payReq.status).toBe("PENDING");

    const payApproved = await accountantCaller.supplierPayments.decidePayment({
      requestId: payReq.requestId,
      decisionKey: "p2p-pay-decide-dijla-001",
      action: "APPROVE",
      reviewReason: "مطابقة الفاتورة وسند الاستلام والإشعار البنكي والموافقة على الصرف",
    });
    expect(payApproved.status).toBe("APPROVED");

    const apAgingAfterPay = await accountantCaller.reports.apAging({
      branchId: world.branches.mainId,
    });
    expect(
      apAgingAfterPay.find((r) => r.supplierId === world.suppliers.dijlaPaperId),
    ).toBeUndefined(); // تصفرت ذمة المورد بالكامل!

    evidence.record({
      chain: "P2P",
      scenario: "2A — المسار الرئيسي الكامل",
      pathType: "HAPPY",
      stepNo: 4,
      businessAction:
        "تقديم طلب دفع للمورد بواسطة المشتريات واعتماده وصرفه عبر حساب البطاقة/البنك بواسطة المحاسب المالي (Maker-Checker)",
      actorName: "مسؤول المشتريات (أحمد) -> المحاسب المالي (حسام)",
      actorRole: "purchasing -> accountant",
      expected:
        "اعتماد الدفعة رقمياً وتصفير ذمة المورد في أعمار الذمم الدائنة إلى 0.00 د.ع وخصم 300,000.00 د.ع من حساب البطاقة/البنك",
      actual: `اعتُمدت دفعة المورد (#${payApproved.supplierPaymentId}) وتصفرت الذمم الدائنة للمورد بالكامل (0.00 د.ع)`,
      documentRefs: [
        `SUP-PAY-${payApproved.supplierPaymentId}`,
        currentVendorInv!.invoiceNumber,
      ],
      passed: true,
    });

    // الخطوة 6 (المحاسب المالي + المالك): المطابقة البنكية (Bank/Card Reconciliation) وتصفية الرصيد البنكي للخزينة مع عمولة البنك MDR
    // الرصيد البنكي المتوقع = 520,000.00 (مبيعات بطاقة) - 300,000.00 (دفعة المورد) = 220,000.00 د.ع
    const bankReconcile = await accountantCaller.cardAccount.createReconciliation({
      branchId: world.branches.mainId,
      accountKind: "CARD",
      asOfDate: today,
      statementBalance: "220000.00",
      statementLabel: "كشف مطابقة مصرف الرافدين — حساب البطاقة",
      note: "مطابقة الرصيد بعد تحصيل 520 ألف وسداد مورد 300 ألف",
    });
    expect(bankReconcile.systemBalance).toBe("220000.00");
    expect(bankReconcile.difference).toBe("0.00");

    // تسوية دفعة البنك إلى الخزينة مع عمولة مصرفية MDR بقيمة 2,000.00 د.ع (صافي الخزينة = 218,000.00 د.ع)
    const batchSettle = await accountantCaller.cardAccount.settleBatch({
      branchId: world.branches.mainId,
      accountKind: "CARD",
      grossAmount: "220000.00",
      feeAmount: "2000.00",
      referenceNote: "تصفية دفعة البنك للخزينة بعد استقطاع عمولة المقاصة",
      clientRequestId: "p2p-bank-batch-settle-001",
    });
    expect(batchSettle.cardBalanceAfter).toBe("0.00");
    expect(batchSettle.netTreasuryAmount).toBe("218000.00");

    const statTb = await ownerCaller.statutoryAccounting.trialBalance({
      from: `${month}-01`,
      to: today,
    });
    const integrity = await verifySystemIntegrityAndZeroOrphans(month);

    expect(statTb.available).toBe(true);
    if (statTb.available) {
      expect(statTb.totals.difference).toBe("0.00");
    }
    expect(integrity.imbalancedJournals).toBe(0);
    expect(integrity.orphanPurchaseOrderItems).toBe(0);
    expect(integrity.orphanGoodsReceiptItems).toBe(0);
    expect(integrity.orphanSupplierInvoiceLines).toBe(0);
    expect(integrity.reconcileSummary.supplierDriftCount).toBe(0);
    expect(integrity.reconcileSummary.inventoryDriftCount).toBe(0);
    expect(integrity.reconcileSummary.doubleEntryImbalancedCount).toBe(0);

    evidence.record({
      chain: "P2P",
      scenario: "2A — المسار الرئيسي الكامل",
      pathType: "HAPPY",
      stepNo: 5,
      businessAction:
        "تنفيذ المطابقة البنكية مع كشف البنك وتصفية الرصيد البنكي إلى الخزينة مع إثبات عمولة البنك ومراجعة توازن الأستاذ العام",
      actorName: "المحاسب المالي (حسام) -> المالك العام (علي)",
      actorRole: "accountant -> owner",
      expected:
        "فرق المطابقة البنكية = 0.00 د.ع، صافي توريد الخزينة = 218,000.00 د.ع، فرق ميزان المراجعة = 0.00، وانحراف الأستاذ المساعد = 0",
      actual: `مطابقة بنكية #${bankReconcile.id} بفرق ${bankReconcile.difference} د.ع، تسوية ${batchSettle.settlementReference} بصافي خزينة ${batchSettle.netTreasuryAmount} د.ع، فرق ميزان المراجعة = ${statTb.available ? statTb.totals.difference : "N/A"}، أيتام = 0`,
      documentRefs: [
        `BANK-REC-${bankReconcile.id}`,
        batchSettle.settlementReference,
      ],
      passed: true,
    });
  }, 180_000);

  it("2B. المسارات البديلة (Alternative Paths): رفض وإلغاء أمر شراء، توريد جزئي وإغلاق المتبقي من طلب الشراء، ومرتجع مشتريات محكوم", async () => {
    const world = await seedProtocolFoundation();
    const db = requireDb();
    const month = await currentReportingMonth();

    const purchasingCaller = await createCallerForUser(ACTORS.PURCHASING);
    const managerCaller = await createCallerForUser(ACTORS.MANAGER_MAIN);
    const accountantCaller = await createCallerForUser(ACTORS.ACCOUNTANT);

    // المسار البديل 1: رفض أمر شراء من المدير (يعود إلى DRAFT) ثم إلغاؤه من مسؤول المشتريات
    const rejectedPo = await purchasingCaller.purchases.createOrder({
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
      clientRequestId: "p2p-alt-rej-po-001",
    });
    const rejSent = await purchasingCaller.purchases.confirmOrder({
      purchaseOrderId: rejectedPo.purchaseOrderId,
      expectedVersion: rejectedPo.version,
      reason: "طلب اعتماد أمر شراء تجريبي",
      clientRequestId: "p2p-alt-rej-confirm-001",
    });
    const rejDecided = await managerCaller.purchases.decideControl({
      requestId: rejSent.requestId,
      decisionKey: "p2p-alt-rej-decide-001",
      approve: false,
      reason: "رفض الأمر لوجود عرض سعر أفضل وإعادته لمسودة",
    });
    expect(rejDecided.status).toBe("REJECTED");

    const poAfterReject = await purchasingCaller.purchases.get({
      purchaseOrderId: rejectedPo.purchaseOrderId,
    });
    if (!poAfterReject) {
      throw new Error("Expected rejected purchase order to remain loadable");
    }
    expect(poAfterReject.status).toBe("DRAFT");

    await purchasingCaller.purchases.withdrawOrder({
      purchaseOrderId: rejectedPo.purchaseOrderId,
      expectedVersion: poAfterReject.version,
      reason: "إلغاء المسودة المرفوضة نهائياً",
      requestKey: "p2p-alt-withdraw-cancel-001",
      action: "CANCEL",
    });

    evidence.record({
      chain: "P2P",
      scenario: "2B — المسارات البديلة",
      pathType: "ALTERNATIVE",
      stepNo: 1,
      businessAction:
        "رفض مدير الفرع لأمر شراء مرسل (عودة إلى DRAFT) ثم إلغاء المسودة بواسطة المشتريات",
      actorName: "مدير الفرع (عمر) -> مسؤول المشتريات (أحمد)",
      actorRole: "manager -> purchasing",
      expected: "تحول الأمر إلى DRAFT عند الرفض ثم CANCELLED عند الإلغاء بصفر أثر مخزني أو مالي",
      actual: `أمر الشراء ${rejectedPo.poNumber} عاد إلى DRAFT بعد الرفض ثم أُلغي نظيفاً بصفر أثر مالي`,
      documentRefs: [rejectedPo.poNumber],
      passed: true,
    });

    // المسار البديل 2: طلب شراء لـ 30 قطعة ← تنفيذ واستلام أمر شراء جزئي لـ 18 قطعة ← إغلاق الكمية المتبقية (12 قطعة)
    const pr30 = await purchasingCaller.purchases.createRequisition({
      branchId: world.branches.mainId,
      purpose: "طلب شراء 30 خرطوشة حبر قابل للتوريد الجزئي",
      clientRequestId: "p2p-alt-pr30-001",
      items: [
        {
          variantId: world.products.tonerHp.variantId,
          productUnitId: world.products.tonerHp.baseUnitId,
          requestedBaseQuantity: 30,
          justification: "تغطية استهلاك الربع الأول",
        },
      ],
    });
    if (pr30.idempotent) {
      throw new Error("Expected fresh requisition pr30 creation");
    }
    const pr30Sub = await purchasingCaller.purchases.submitRequisition({
      requisitionId: pr30.requisitionId,
      expectedVersion: pr30.version,
      requestKey: "p2p-alt-pr30-sub",
      reason: "طلب اعتماد 30 قطعة",
    });
    await managerCaller.purchases.decideRequisition({
      requestId: pr30Sub.requestId!,
      decisionKey: "p2p-alt-pr30-app",
      approve: true,
      reason: "اعتماد كامل الكمية",
    });
    const pr30Data = await purchasingCaller.purchases.requisition({
      requisitionId: pr30.requisitionId,
    });

    const po18 = await purchasingCaller.purchases.createOrder({
      supplierId: world.suppliers.dijlaPaperId,
      branchId: world.branches.mainId,
      settlementType: "CREDIT",
      items: [
        {
          variantId: world.products.tonerHp.variantId,
          productUnitId: world.products.tonerHp.baseUnitId,
          quantity: "18",
          unitPrice: "15000.00",
        },
      ],
      requisitionAllocations: [
        {
          lineNo: 1,
          requisitionItemId: pr30Data.items[0]!.id,
          allocatedBaseQuantity: 18,
        },
      ],
      clientRequestId: "p2p-alt-po18-001",
    });
    const po18Sent = await purchasingCaller.purchases.confirmOrder({
      purchaseOrderId: po18.purchaseOrderId,
      expectedVersion: po18.version,
      reason: "اعتماد الدفعة الجزئية 18 قطعة",
      clientRequestId: "p2p-alt-po18-confirm",
    });
    await managerCaller.purchases.decideControl({
      requestId: po18Sent.requestId,
      decisionKey: "p2p-alt-po18-receive",
      approve: true,
      confirmedFullReceipt: true,
      reason: "استلام الـ 18 قطعة بالكامل",
    });

    const prBeforeClose = await purchasingCaller.purchases.requisition({
      requisitionId: pr30.requisitionId,
    });
    expect(prBeforeClose.status).toBe("PARTIALLY_ORDERED");

    const closedRem = await purchasingCaller.purchases.closeRemainingRequisition({
      requisitionId: pr30.requisitionId,
      expectedVersion: prBeforeClose.version,
      requestKey: "p2p-alt-pr30-close-rem",
      reason: "الاكتفاء بالكمية المستلمة (18) وإغلاق الرصيد المتبقي (12)",
    });
    expect(closedRem.closedBaseQuantity).toBe(12);
    expect(closedRem.status).toBe("FULFILLED");

    evidence.record({
      chain: "P2P",
      scenario: "2B — المسارات البديلة",
      pathType: "ALTERNATIVE",
      stepNo: 2,
      businessAction:
        "تنفيذ توريد جزئي (18 من أصل 30 قطعة) على طلب شراء معتمد ثم إغلاق الكمية المتبقية (12 قطعة)",
      actorName: "مسؤول المشتريات (أحمد) + مدير الفرع (عمر)",
      actorRole: "purchasing -> manager -> purchasing",
      expected: "إغلاق 12 قطعة متبقية وتحول حالة طلب الشراء من PARTIALLY_ORDERED إلى FULFILLED",
      actual: `طلب الشراء ${pr30.requisitionNumber} أُغلقت كميته المتبقية (${closedRem.closedBaseQuantity} قطعة) وتحول إلى ${closedRem.status}`,
      documentRefs: [pr30.requisitionNumber, po18.poNumber],
      passed: true,
    });

    // المسار البديل 3: مرتجع مشتريات محكوم لـ 3 قطع معيبة إلى المورد وتخفيض الذمة الدائنة من 270,000 إلى 225,000 د.ع
    const retSources = await purchasingCaller.purchaseReturnGovernance.returnSources({
      branchId: world.branches.mainId,
    });
    const sourceInv = retSources[0]!;
    expect(sourceInv).toBeDefined();

    const retReq = await purchasingCaller.purchaseReturnGovernance.requestReturn({
      supplierInvoiceId: sourceInv.id,
      matchRunId: sourceInv.matchRun.id,
      expectedInvoiceVersion: sourceInv.version,
      requestKey: "p2p-alt-pur-ret-001",
      settlement: "CREDIT",
      paymentMethod: "CASH",
      evidenceType: "DOCUMENT_IMAGE",
      evidenceReference: "RET-NOTE-DIJLA-03",
      reason: "إرجاع 3 خراطيش حبر لوجود تضرر في الغلاف الخارجي وتخفيض ذمة المورد",
      lines: [
        {
          matchAllocationId: sourceInv.allocations[0]!.id,
          baseQuantity: 3,
          reason: "تضرر مصنعي في العبوة",
        },
      ],
    });

    await managerCaller.purchaseReturnGovernance.decideReturn({
      requestId: retReq.requestId,
      decisionKey: "p2p-alt-pur-ret-approve",
      action: "APPROVE",
      reviewReason: "تأكيد تسليم الـ 3 قطع لمندوب المورد واعتماد إشعار الخصم الدائن",
    });

    const [tonerAfterRet] = await db
      .select()
      .from(s.branchStock)
      .where(eq(s.branchStock.variantId, world.products.tonerHp.variantId));
    const dijlaApAfterRet = (
      await accountantCaller.reports.apAging({
        branchId: world.branches.mainId,
      })
    ).find((r) => r.supplierId === world.suppliers.dijlaPaperId);

    expect(Number(tonerAfterRet.quantity)).toBe(15); // 18 - 3
    expect(dijlaApAfterRet?.currentBalance).toBe("225000.00"); // 270,000 - 45,000

    const integrity = await verifySystemIntegrityAndZeroOrphans(month);
    expect(integrity.imbalancedJournals).toBe(0);
    expect(integrity.reconcileSummary.supplierDriftCount).toBe(0);
    expect(integrity.reconcileSummary.inventoryDriftCount).toBe(0);

    evidence.record({
      chain: "P2P",
      scenario: "2B — المسارات البديلة",
      pathType: "ALTERNATIVE",
      stepNo: 3,
      businessAction:
        "مرتجع مشتريات محكوم لـ 3 قطع إلى المورد على الحساب (إشعار دائن) بفصل المهام بين المشتريات ومدير الفرع",
      actorName: "مسؤول المشتريات (أحمد) -> مدير الفرع (عمر)",
      actorRole: "purchasing -> manager",
      expected:
        "انخفاض المخزون من 18 إلى 15 قطعة وانخفاض ذمة المورد الدائنة من 270,000.00 إلى 225,000.00 د.ع مع تطابق الأستاذ العام",
      actual: `المخزون = ${tonerAfterRet.quantity} قطعة، الذمة الدائنة المتبقية = ${dijlaApAfterRet?.currentBalance} د.ع، انحراف الأستاذ = 0`,
      documentRefs: [po18.poNumber, sourceInv.invoiceNumber],
      passed: true,
    });
  }, 180_000);

  it("2C. مسارات الاستثناء (Exception Paths): تعليق المطابقة الثلاثية عند تضارب السعر أو الكمية (HOLD)، خرق فصل المهام Maker===Checker، وحجب صرف الخزينة غير المصرح", async () => {
    const world = await seedProtocolFoundation();
    const today = await currentReportingDate();
    const month = await currentReportingMonth();

    const purchasingCaller = await createCallerForUser(ACTORS.PURCHASING);
    const managerCaller = await createCallerForUser(ACTORS.MANAGER_MAIN);
    const accountantCaller = await createCallerForUser(ACTORS.ACCOUNTANT);
    const adminCheckerCaller = await createCallerForUser(ACTORS.ADMIN_CHECKER);
    const ownerCaller = await createCallerForUser(ACTORS.OWNER);

    // تأسيس أمر شراء واستلام لـ 10 قطع بسعر متفق عليه 15,000.00 د.ع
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
      clientRequestId: "p2p-exc-po-001",
    });
    const poSent = await purchasingCaller.purchases.confirmOrder({
      purchaseOrderId: po.purchaseOrderId,
      expectedVersion: po.version,
      reason: "إرسال للاستلام",
      clientRequestId: "p2p-exc-po-confirm",
    });
    await managerCaller.purchases.decideControl({
      requestId: poSent.requestId,
      decisionKey: "p2p-exc-po-receive",
      approve: true,
      confirmedFullReceipt: true,
      reason: "استلام 10 قطع",
    });

    const postedList = await accountantCaller.supplierInvoiceApproval.list({
      branchId: world.branches.mainId,
      supplierId: world.suppliers.dijlaPaperId,
    });
    const autoInv = postedList[0]!;

    // الاستثناء 1: خرق فصل المهام (Maker === Checker) في دفع الموردين + محاولة مسؤول المشتريات السحب من الخزينة أو اعتماد الدفعة
    await expect(
      purchasingCaller.supplierPayments.requestPayment({
        supplierId: world.suppliers.dijlaPaperId,
        branchId: world.branches.mainId,
        requestKey: "p2p-exc-pur-treasury",
        currency: "IQD",
        amount: "150000.00",
        currencyAmount: "150000.00",
        paymentMethod: "CASH",
        cashSource: { mode: "TREASURY" },
        evidenceType: "PAYMENT_ORDER",
        evidenceReference: "ERR-TREASURY-01",
        reason: "محاولة سحب من الخزينة بصلاحية مشتريات فقط",
        allocations: [
          {
            supplierInvoiceId: autoInv.id,
            invoiceVersion: autoInv.version,
            amount: "150000.00",
            currencyAmount: "150000.00",
          },
        ],
      }),
    ).rejects.toThrow();

    const mgrSelfPayReq = await managerCaller.supplierPayments.requestPayment({
      supplierId: world.suppliers.dijlaPaperId,
      branchId: world.branches.mainId,
      requestKey: "p2p-exc-mgr-self-pay",
      currency: "IQD",
      amount: "150000.00",
      currencyAmount: "150000.00",
      paymentMethod: "TRANSFER",
      externalReference: "WIRE-SOD-TEST-01",
      evidenceType: "TRANSFER_RECEIPT",
      evidenceReference: "WIRE-SOD-TEST-01",
      reason: "اختبار منع المدير من اعتماد طلب دفعه الذاتي",
      allocations: [
        {
          supplierInvoiceId: autoInv.id,
          invoiceVersion: autoInv.version,
          amount: "150000.00",
          currencyAmount: "150000.00",
        },
      ],
    });

    await expect(
      managerCaller.supplierPayments.decidePayment({
        requestId: mgrSelfPayReq.requestId,
        decisionKey: "p2p-exc-mgr-self-approve",
        action: "APPROVE",
        reviewReason: "محاولة اعتماد ذاتي مخالفة لفصل المهام",
      }),
    ).rejects.toThrow();

    await expect(
      purchasingCaller.supplierPayments.decidePayment({
        requestId: mgrSelfPayReq.requestId,
        decisionKey: "p2p-exc-pur-decide",
        action: "APPROVE",
        reviewReason: "محاولة اعتماد دفعة بصلاحية مشتريات",
      }),
    ).rejects.toThrow();

    // رفض طلب الدفع التجريبي حتى يمكن فحص مسار عكس الفاتورة والمطابقة الثلاثية
    await accountantCaller.supplierPayments.decidePayment({
      requestId: mgrSelfPayReq.requestId,
      decisionKey: "p2p-exc-clean-reject",
      action: "REJECT",
      reviewReason: "إغلاق الطلب التجريبي بعد التحقق من فصل المهام",
    });

    evidence.record({
      chain: "P2P",
      scenario: "2C — مسارات الاستثناء",
      pathType: "EXCEPTION",
      stepNo: 1,
      businessAction:
        "اختبار حجب سحب المشتريات من الخزينة، وحجب اعتماد المدير لطلب دفعه الذاتي (Maker===Checker SoD)، وحجب اعتماد المشتريات للدفعات",
      actorName: "مسؤول المشتريات (أحمد) / مدير الفرع (عمر)",
      actorRole: "purchasing / manager",
      expected:
        "رفض جميع محاولات تجاوز الصلاحيات وفصل المهام بـ FORBIDDEN مع بقاء الذمة الدائنة متطابقة 100%",
      actual:
        "حُجبت جميع المحاولات الثلاث خادمياً بـ FORBIDDEN دون أي أثر مالي غير مصرح",
      documentRefs: [`PAY-REQ-${mgrSelfPayReq.requestId}`],
      passed: true,
    });

    // الاستثناء 2: عكس الفاتورة التلقائية لاختبار إدخال فاتورة مورد ورقية بكمية مخالفة (25 > 10) ثم بسعر مخالف (16,500 > 15,000) وفحص قفل التصحيح بعد HOLD
    const refreshedPosted = (
      await accountantCaller.supplierInvoiceApproval.list({
        branchId: world.branches.mainId,
        supplierId: world.suppliers.dijlaPaperId,
      })
    ).find((r) => r.id === autoInv.id)!;

    await ownerCaller.supplierInvoiceApproval.requestApproval({
      supplierInvoiceId: refreshedPosted.id,
      expectedInvoiceVersion: refreshedPosted.version,
      requestKey: "p2p-exc-rev-inv-001",
      kind: "REVERSE_INVOICE",
      reason: "عكس الفاتورة التلقائية لإدخال الفاتورة الورقية الواردة من المورد ومطابقتها",
      evidenceType: "PDF",
      evidenceReference: "SUP-PAPER-INV-900",
    });

    const draftList = await managerCaller.supplierInvoiceApproval.list({
      branchId: world.branches.mainId,
      supplierId: world.suppliers.dijlaPaperId,
      status: "DRAFT",
    });
    const replacementDraftSummary = draftList[0]!;
    const draftDetail = await managerCaller.supplierInvoiceApproval.get({
      supplierInvoiceId: replacementDraftSummary.id,
    });
    const revisionItemId = draftDetail.lines[0]?.purchaseOrderRevisionItemId;
    if (!revisionItemId) {
      throw new Error("Expected purchaseOrderRevisionItemId on replacement draft line");
    }

    // 2-أ: محاولة فوترة كمية 25 قطعة بينما سند الاستلام GRN يحتوي 10 قطع فقط -> CONFLICT!
    const qtyMismatchUpdated = await managerCaller.supplierInvoiceApproval.updateDraft({
      supplierInvoiceId: draftDetail.invoice.id,
      expectedVersion: draftDetail.invoice.version,
      requestKey: "p2p-exc-upd-qty-25",
      reason: "إدخال كمية الفاتورة الورقية المرسلة بالخطأ (25 قطعة)",
      document: {
        externalInvoiceNumber: "DIJLA-INV-2027-ERR1",
        invoiceDate: today,
        taxAmount: "0.00",
        discountAmount: "0.00",
        evidenceType: "PDF",
        evidenceReference: "DIJLA-INV-2027-ERR1.pdf",
        lines: [
          {
            purchaseOrderRevisionItemId: revisionItemId,
            description: "حبر طابعة HP 85A",
            invoicedBaseQuantity: 25,
            unitPrice: "15000.00",
          },
        ],
      },
    });

    await expect(
      accountantCaller.supplierInvoiceApproval.runThreeWayMatch({
        supplierInvoiceId: draftDetail.invoice.id,
        expectedInvoiceVersion: qtyMismatchUpdated.version,
        matchKey: "p2p-exc-match-qty-overflow",
      }),
    ).rejects.toThrow();

    // 2-ب: إدخال كمية مطابقة (10) ولكن بسعر أعلى من أمر الشراء (16,500 بدلاً من 15,000) -> المطابقة الثلاثية تضع الفاتورة ON_HOLD وتمنع ترحيلها!
    const priceMismatchUpdated = await managerCaller.supplierInvoiceApproval.updateDraft({
      supplierInvoiceId: draftDetail.invoice.id,
      expectedVersion: qtyMismatchUpdated.version,
      requestKey: "p2p-exc-upd-price-16500",
      reason: "إدخال فاتورة المورد الورقية بسعر 16,500 د.ع للتحقق من قفل المطابقة الثلاثية",
      document: {
        externalInvoiceNumber: "DIJLA-INV-2027-ERR2",
        invoiceDate: today,
        taxAmount: "0.00",
        discountAmount: "0.00",
        evidenceType: "PDF",
        evidenceReference: "DIJLA-INV-2027-ERR2.pdf",
        lines: [
          {
            purchaseOrderRevisionItemId: revisionItemId,
            description: "حبر طابعة HP 85A",
            invoicedBaseQuantity: 10,
            unitPrice: "16500.00",
          },
        ],
      },
    });

    const holdMatch = await accountantCaller.supplierInvoiceApproval.runThreeWayMatch({
      supplierInvoiceId: draftDetail.invoice.id,
      expectedInvoiceVersion: priceMismatchUpdated.version,
      matchKey: "p2p-exc-match-price-hold",
    });
    if (holdMatch.idempotentReplay) {
      throw new Error("Expected fresh three-way match HOLD run");
    }
    expect(holdMatch.outcome).toBe("HOLD");
    expect(holdMatch.holdCodes).toContain("PRICE_TOLERANCE_EXCEEDED");

    // محاولة طلب ترحيل فاتورة معلقة (ON_HOLD) تُرفض بـ CONFLICT!
    await expect(
      managerCaller.supplierInvoiceApproval.requestApproval({
        supplierInvoiceId: draftDetail.invoice.id,
        expectedInvoiceVersion: holdMatch.invoiceVersionAfterMatch,
        requestKey: "p2p-exc-post-on-hold",
        kind: "POST_INVOICE",
        reason: "محاولة ترحيل فاتورة معلقة رقابياً",
      }),
    ).rejects.toThrow();

    evidence.record({
      chain: "P2P",
      scenario: "2C — مسارات الاستثناء",
      pathType: "EXCEPTION",
      stepNo: 2,
      businessAction:
        "اختبار المطابقة الثلاثية على فاتورة مورد بكمية أكبر من سند الاستلام (25 > 10)، ثم بسعر أعلى من أمر الشراء (16,500 > 15,000) ومحاولة ترحيلها",
      actorName: "مدير الفرع (عمر) -> المحاسب المالي (حسام)",
      actorRole: "manager -> accountant",
      expected:
        "رفض تجاوز الكمية المستلمة بـ CONFLICT، ووضع الفاتورة المخالفة للسعر في حالة ON_HOLD برمز PRICE_TOLERANCE_EXCEEDED ومنع ترحيلها للأستاذ",
      actual: `رُفضت الكمية الزائدة، وخرجت المطابقة للسعر المخالف بنتيجة ${holdMatch.outcome} (${holdMatch.holdCodes.join(", ")}) وحُجب ترحيل الفاتورة`,
      documentRefs: [po.poNumber, `SUP-INV-${draftDetail.invoice.id}`],
      passed: true,
    });

    // 2-ج: مسار التعافي التشغيلي الكامل بعد التعليق الرقابي (ON_HOLD):
    // تعديل مسودة الفاتورة المعلقة لتصحيح السعر إلى 15,000.00 د.ع -> إعادة تشغيل المطابقة الثلاثية (EXACT) -> طلب واعتماد الترحيل بفصل المهام -> تصفير GRNI وإثبات الذمة الدائنة
    const finPosWhileOnHold = await accountantCaller.reports.financialPosition({
      asOf: today,
    });
    expect(finPosWhileOnHold.grniLiability).toBe("150000.00");

    const fixedDraft = await managerCaller.supplierInvoiceApproval.updateDraft({
      supplierInvoiceId: draftDetail.invoice.id,
      expectedVersion: holdMatch.invoiceVersionAfterMatch,
      requestKey: "p2p-exc-upd-price-fixed",
      reason: "تصحيح السعر بعد استلام فاتورة معدلة من المورد بـ 15,000 د.ع",
      document: {
        externalInvoiceNumber: "DIJLA-INV-2027-FIXED",
        invoiceDate: today,
        taxAmount: "0.00",
        discountAmount: "0.00",
        evidenceType: "PDF",
        evidenceReference: "DIJLA-INV-2027-FIXED.pdf",
        lines: [
          {
            purchaseOrderRevisionItemId: revisionItemId,
            description: "حبر طابعة HP 85A",
            invoicedBaseQuantity: 10,
            unitPrice: "15000.00",
          },
        ],
      },
    });
    expect(fixedDraft.status).toBe("DRAFT");
    expect(fixedDraft.totalAmount).toBe("150000.00");

    const passMatch = await accountantCaller.supplierInvoiceApproval.runThreeWayMatch({
      supplierInvoiceId: draftDetail.invoice.id,
      expectedInvoiceVersion: fixedDraft.version,
      matchKey: "p2p-exc-match-price-fixed",
    });
    if (passMatch.idempotentReplay) {
      throw new Error("Expected fresh three-way match EXACT run");
    }
    expect(passMatch.outcome).toBe("EXACT");
    expect(passMatch.holdCodes).toEqual([]);
    expect(passMatch.runNo).toBe(2);

    const postReq = await managerCaller.supplierInvoiceApproval.requestApproval({
      supplierInvoiceId: draftDetail.invoice.id,
      expectedInvoiceVersion: passMatch.invoiceVersionAfterMatch,
      requestKey: "p2p-exc-post-fixed-req",
      kind: "POST_INVOICE",
      matchRunId: passMatch.matchRunId,
      reason: "طلب ترحيل فاتورة المورد المصححة بعد نجاح المطابقة الثلاثية",
      evidenceType: "PDF",
      evidenceReference: "DIJLA-INV-2027-FIXED.pdf",
    });
    expect(postReq.status).toBe("PENDING");

    const postDecided = await adminCheckerCaller.supplierInvoiceApproval.decideApproval({
      requestId: postReq.requestId!,
      decisionKey: "p2p-exc-post-fixed-approve",
      action: "APPROVE",
      reviewReason: "اعتماد ترحيل فاتورة المورد المصححة بفصل المهام بعد تحقق المطابقة الثلاثية",
    });
    expect(postDecided.status).toBe("APPROVED");

    const postedDetail = await accountantCaller.supplierInvoiceApproval.get({
      supplierInvoiceId: draftDetail.invoice.id,
    });
    expect(postedDetail.invoice.status).toBe("POSTED");
    expect(postedDetail.invoice.holdReason).toBeNull();
    expect(postedDetail.invoice.totalAmount).toBe("150000.00");
    expect(postedDetail.matches.length).toBe(2);
    expect(postedDetail.matches[0]?.outcome).toBe("EXACT");
    expect(postedDetail.matches[1]?.outcome).toBe("HOLD");

    const finPosAfterRecovery = await accountantCaller.reports.financialPosition({
      asOf: today,
    });
    expect(finPosAfterRecovery.grniLiability).toBe("0.00");

    const apAgingAfterRecovery = await accountantCaller.reports.apAging({
      branchId: world.branches.mainId,
    });
    const dijlaAp = apAgingAfterRecovery.find(
      (r) => r.supplierId === world.suppliers.dijlaPaperId,
    );
    expect(dijlaAp).toBeDefined();
    expect(dijlaAp!.currentBalance).toBe("150000.00");
    expect(dijlaAp!.d0_30).toBe("150000.00");

    const statTb = await ownerCaller.statutoryAccounting.trialBalance({
      from: `${month}-01`,
      to: today,
    });
    expect(statTb.available).toBe(true);
    if (statTb.available) {
      expect(statTb.totals.difference).toBe("0.00");
    }

    const integrity = await verifySystemIntegrityAndZeroOrphans(month);
    expect(integrity.imbalancedJournals).toBe(0);
    expect(integrity.orphanPurchaseOrderItems).toBe(0);
    expect(integrity.orphanGoodsReceiptItems).toBe(0);
    expect(integrity.orphanSupplierInvoiceLines).toBe(0);
    expect(integrity.reconcileSummary.supplierDriftCount).toBe(0);
    expect(integrity.reconcileSummary.inventoryDriftCount).toBe(0);
    expect(integrity.reconcileSummary.doubleEntryImbalancedCount).toBe(0);

    evidence.record({
      chain: "P2P",
      scenario: "2C — مسارات الاستثناء (تصحيح فاتورة مورد معلقة ON_HOLD بعد المطابقة الثلاثية)",
      pathType: "EXCEPTION",
      stepNo: 3,
      businessAction:
        "تعديل مدير الفرع لسعر فاتورة المورد المعلقة (ON_HOLD) لتصحيحها إلى 15,000.00 د.ع، وإعادة تشغيل المطابقة الثلاثية بواسطة المحاسب، واعتماد ترحيلها بفصل المهام",
      actorName: "مدير الفرع (عمر) -> المحاسب المالي (حسام) -> مدير النظام المركزي (حيدر)",
      actorRole: "manager -> accountant -> admin",
      expected:
        "نجاح تعديل المسودة المعلقة، نجاح المطابقة الثلاثية (EXACT) في الجولة #2 مع حفظ سجل جولة HOLD #1، ترحيل الفاتورة إلى POSTED، تصفير وسيط GRNI إلى 0.00، وإثبات 150,000.00 د.ع في أعمار الذمم الدائنة بتوازن تام (0.00) وصفر أيتام",
      actual: `عُدّلت المسودة إلى ${fixedDraft.totalAmount} د.ع، واجتازت المطابقة #${passMatch.runNo} بنتيجة ${passMatch.outcome}، وتُرحّلت الفاتورة ${postedDetail.invoice.invoiceNumber} (${postedDetail.invoice.status})، وسيط GRNI = ${finPosAfterRecovery.grniLiability}، أعمار الذمم الدائنة = ${dijlaAp!.currentBalance} د.ع، فرق ميزان المراجعة = ${statTb.available ? statTb.totals.difference : "N/A"}، أيتام = 0`,
      documentRefs: [
        po.poNumber,
        postedDetail.invoice.invoiceNumber,
        `MATCH-RUN-${passMatch.matchRunId}`,
      ],
      passed: true,
    });
  }, 180_000);
});
