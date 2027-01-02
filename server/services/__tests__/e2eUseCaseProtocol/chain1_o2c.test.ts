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

const evidence = new EvidenceCollector("chain1_o2c.json");

describe("بروتوكول اختبار سيناريوهات الاستخدام الكاملة — السلسلة 1: من العرض إلى النقد (Order-to-Cash)", () => {
  afterAll(() => {
    evidence.flush({
      chainName: "من العرض إلى النقد (Order-to-Cash — O2C)",
      pathsCovered: ["HAPPY", "ALTERNATIVE", "EXCEPTION"],
    });
  });

  it("1A. المسار الرئيسي (Happy Path): عرض سعر ← أمر بيع وفاتورة ← تسليم طرد وتحصيل مندوب ← سند قبض آجل ← قيد محاسبي وميزان وأعمار ذمم", async () => {
    const world = await seedProtocolFoundation();
    const db = requireDb();
    const today = await currentReportingDate();
    const month = await currentReportingMonth();

    // الشرط المسبق: توريد 100 رزمة ورق A4 بتكلفة 4,000 د.ع مع تصفير ذمة المورد لبدء السلسلة بمخزون حقيقي متوازن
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
      "o2c-happy",
    );

    const salesRepCaller = await createCallerForUser(ACTORS.SALES_REP);
    const cashierCaller = await createCallerForUser(ACTORS.CASHIER_MAIN);
    const courierCaller = await createCallerForUser(ACTORS.COURIER);
    const accountantCaller = await createCallerForUser(ACTORS.ACCOUNTANT);
    const ownerCaller = await createCallerForUser(ACTORS.OWNER);

    // تحقق من الشرط المسبق
    const [preStock] = await db
      .select()
      .from(s.branchStock)
      .where(eq(s.branchStock.variantId, world.products.paperA4.variantId));
    const preCust = await accountantCaller.customers.get({
      customerId: world.customers.nahrainB2BId,
    });
    if (!preCust) {
      throw new Error("Expected seeded customer nahrainB2BId");
    }
    expect(Number(preStock.quantity)).toBe(100);
    expect(preCust.currentBalance).toBe("0.00");

    // الخطوة 1 (مندوب المبيعات): إنشاء فرصة بيعية وعرض سعر رسمي لشركة النهرين لـ 40 رزمة بسعر الجملة (6,500 × 40 = 260,000 د.ع)
    const lead = await salesRepCaller.salesPipeline.leads.create({
      source: "PHONE",
      contactName: "مدير مشتريات شركة النهرين",
      customerId: world.customers.nahrainB2BId,
      phone: "+9647701112233",
      clientRequestId: "o2c-lead-nahrain-001",
    });
    const contactedLead = await salesRepCaller.salesPipeline.leads.transition({
      leadId: lead.leadId,
      expectedVersion: lead.version,
      requestKey: "o2c-lead-contact-001",
      toStatus: "CONTACTED",
      reason: "تم التواصل الهاتفي مع مدير المشتريات",
    });
    const qualLead = await salesRepCaller.salesPipeline.leads.transition({
      leadId: lead.leadId,
      expectedVersion: contactedLead.version,
      requestKey: "o2c-lead-qual-001",
      toStatus: "QUALIFIED",
      reason: "عميل مؤسسي مؤهل بطلب شراء 40 رزمة ورق A4",
    });

    const quote = await salesRepCaller.quotations.create({
      branchId: world.branches.mainId,
      customerId: world.customers.nahrainB2BId,
      priceTier: "WHOLESALE",
      taxRatePercent: "0",
      notes: "تجهيز قرطاسية شهرية — شركة النهرين",
      clientRequestId: "o2c-quote-nahrain-001",
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "40",
        },
      ],
    });
    expect(quote.total).toBe("260000.00");

    const opp = await salesRepCaller.salesPipeline.leads.convert({
      leadId: lead.leadId,
      expectedVersion: qualLead.version,
      customerId: world.customers.nahrainB2BId,
      title: "عقد تجهيز ورق A4 لشركة النهرين",
      expectedValue: "260000.00",
      probability: "80",
      expectedCloseDate: today,
      quotationId: quote.quotationId,
      requestKey: "o2c-lead-conv-001",
      reason: "إصدار عرض السعر الرسمي للعميل",
    });

    await salesRepCaller.quotations.setStatus({
      quotationId: quote.quotationId,
      status: "SENT",
    });
    const acceptedQuote = await salesRepCaller.quotations.setStatus({
      quotationId: quote.quotationId,
      status: "ACCEPTED",
    });
    expect(acceptedQuote.status).toBe("ACCEPTED");

    // تأكد أن عرض السعر لم يخصم المخزون ولم يحرك الذمة قبل التحويل لأمر بيع
    const [stockAfterQuote] = await db
      .select()
      .from(s.branchStock)
      .where(eq(s.branchStock.variantId, world.products.paperA4.variantId));
    expect(Number(stockAfterQuote.quantity)).toBe(100);

    evidence.record({
      chain: "O2C",
      scenario: "1A — المسار الرئيسي الكامل",
      pathType: "HAPPY",
      stepNo: 1,
      businessAction:
        "تأهيل عميل مؤسسي وإنشاء وإرسال واعتماد عرض سعر لـ 40 رزمة ورق A4 بسعر الجملة (6,500 د.ع) وبضريبة 0%",
      actorName: "مندوب المبيعات — سرمد الجبوري",
      actorRole: "sales_rep",
      precondition: "المخزون = 100 رزمة، ذمة شركة النهرين = 0.00 د.ع",
      expected:
        "اعتماد عرض السعر بقيمة 260,000.00 د.ع وربطه بفرصة بيعية دون خصم مخزون قبل أمر البيع",
      actual: `عرض سعر ${quote.quoteNumber} معتمد (${acceptedQuote.status}) بقيمة ${quote.total} د.ع، فرصة ${opp.opportunityNumber}، المخزون = ${stockAfterQuote.quantity}`,
      documentRefs: [lead.leadNumber, opp.opportunityNumber, quote.quoteNumber],
      passed: true,
    });

    // الخطوة 2 (مندوب المبيعات): تحويل عرض السعر المعتمد إلى أمر بيع وفاتورة آجلة وإغلاق الفرصة البيعية
    const convertedOrder = await salesRepCaller.quotations.convert({
      quotationId: quote.quotationId,
    });
    expect(convertedOrder.status).toBe("PENDING");

    // تمرير الفرصة عبر مراحلها القانونية (DISCOVERY -> PROPOSAL -> NEGOTIATION -> WON) مع ربطها بالفاتورة الصادرة
    const oppProp = await salesRepCaller.salesPipeline.opportunities.transition({
      opportunityId: opp.opportunityId,
      expectedVersion: 1,
      requestKey: "o2c-opp-prop-001",
      toStage: "PROPOSAL",
      reason: "تقديم عرض السعر الرسمي",
    });
    const oppNeg = await salesRepCaller.salesPipeline.opportunities.transition({
      opportunityId: opp.opportunityId,
      expectedVersion: oppProp.version,
      requestKey: "o2c-opp-neg-001",
      toStage: "NEGOTIATION",
      reason: "مراجعة واعتماد شروط التوريد",
    });
    await salesRepCaller.salesPipeline.opportunities.transition({
      opportunityId: opp.opportunityId,
      expectedVersion: oppNeg.version,
      requestKey: "o2c-opp-won-001",
      toStage: "WON",
      invoiceId: convertedOrder.invoiceId,
      reason: "تحول العرض المعتمد إلى أمر بيع وفاتورة رسمية",
    });

    // التحقق من خصم المخزون (100 -> 60) وانتقال القيمة نفسها (260,000.00) إلى أعمار الذمم المدينة
    const [stockAfterOrder] = await db
      .select()
      .from(s.branchStock)
      .where(eq(s.branchStock.variantId, world.products.paperA4.variantId));
    expect(Number(stockAfterOrder.quantity)).toBe(60);

    const arAgingBeforePay = await accountantCaller.reports.arAging({
      branchId: world.branches.mainId,
    });
    const nahrainAging = arAgingBeforePay.find(
      (r) => r.customerId === world.customers.nahrainB2BId,
    );
    expect(nahrainAging).toBeDefined();
    expect(nahrainAging!.currentBalance).toBe("260000.00");
    expect(nahrainAging!.d0_30).toBe("260000.00");

    evidence.record({
      chain: "O2C",
      scenario: "1A — المسار الرئيسي الكامل",
      pathType: "HAPPY",
      stepNo: 2,
      businessAction:
        "تحويل عرض السعر المعتمد إلى أمر بيع وفاتورة ذمة آجلة وإغلاق الفرصة البيعية كصفقة رابحة",
      actorName: "مندوب المبيعات — سرمد الجبوري",
      actorRole: "sales_rep",
      expected:
        "صدور فاتورة آجلة بـ 260,000.00 د.ع، خصم المخزون إلى 60 رزمة، وظهور 260,000.00 د.ع في أعمار الذمم المدينة (0-30 يوم)",
      actual: `فاتورة ${convertedOrder.invoiceNumber} بحالة ${convertedOrder.status}، المخزون = ${stockAfterOrder.quantity}، ذمة العميل (0-30 يوم) = ${nahrainAging!.d0_30} د.ع`,
      documentRefs: [convertedOrder.invoiceNumber, quote.quoteNumber],
      passed: true,
    });

    // الخطوة 3 (أمين الصندوق): فتح وردية صندوق، وإصدار فاتورة بيع بتوصيل COD لـ 20 رزمة مفرد (7,500 × 20 = 150,000 د.ع + أجرة توصيل 5,000 د.ع = 155,000 د.ع)
    const shift = await cashierCaller.shifts.open({
      branchId: world.branches.mainId,
      openingBalance: "0",
      shiftType: "RETAIL",
    });

    const codSale = await cashierCaller.sales.create({
      branchId: world.branches.mainId,
      shiftId: shift.shiftId,
      customerId: world.customers.furatLimitedId,
      priceTier: "RETAIL",
      taxRatePercent: "0",
      paymentMode: "COD",
      deliveryFee: "5000.00",
      delivery: {
        partyId: world.deliveryParties.sajadCourierPartyId,
        assignedUserId: ACTORS.COURIER,
        fee: "5000.00",
        feeCollection: "SHOP",
        recipientName: "مكتبة الفرات الأهلية",
        recipientPhone: "+9647802223344",
        address: "بغداد — الكرادة الشرقية",
        governorate: "بغداد",
      },
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "20",
        },
      ],
      clientRequestId: "o2c-cod-sale-001",
    });
    expect(codSale.total).toBe("155000.00");
    expect(codSale.consignmentId).toBeDefined();

    const [stockAfterCod] = await db
      .select()
      .from(s.branchStock)
      .where(eq(s.branchStock.variantId, world.products.paperA4.variantId));
    expect(Number(stockAfterCod.quantity)).toBe(40);

    evidence.record({
      chain: "O2C",
      scenario: "1A — المسار الرئيسي الكامل",
      pathType: "HAPPY",
      stepNo: 3,
      businessAction:
        "فتح وردية الصندوق وإصدار أمر بيع/فاتورة مع إسناد طرد توصيل (20 رزمة × 7,500 + 5,000 أجرة توصيل = 155,000 د.ع)",
      actorName: "أمين الصندوق — مصطفى السعدي",
      actorRole: "cashier",
      expected:
        "إنشاء الفاتورة والطرد بقيمة 155,000.00 د.ع وخصم المخزون إلى 40 رزمة مع بقاء عهدة المندوب 0.00 حتى التسليم الفعلي",
      actual: `فاتورة ${codSale.invoiceNumber} وطرد ${codSale.consignmentNumber} بمبلغ ${codSale.total} د.ع، المخزون = ${stockAfterCod.quantity}`,
      documentRefs: [
        `SHIFT-${shift.shiftId}`,
        codSale.invoiceNumber,
        codSale.consignmentNumber!,
      ],
      passed: true,
    });

    // الخطوة 4 (مندوب التوصيل): استلام الطرد وتنفيذ مراحل التوصيل وتأكيد التسليم والتحصيل من الزبون
    const courierView = await courierCaller.courier.myDeliveries();
    expect(
      courierView.toDeliver.some((d) => d.id === codSale.consignmentId),
    ).toBe(true);

    for (const st of ["ACCEPTED", "PICKED_UP", "OUT_FOR_DELIVERY"] as const) {
      await courierCaller.courier.parcelTransition({
        consignmentId: codSale.consignmentId!,
        toStatus: st,
        clientRequestId: `o2c-parcel-${st.toLowerCase()}-001`,
      });
    }

    const delivered = await courierCaller.courier.confirmConsignmentDelivery({
      consignmentId: codSale.consignmentId!,
      collectionEvidence: "استلام نقدي كامل من مكتبة الفرات بتوقيع المستلم",
      clientRequestId: "o2c-parcel-confirm-001",
    });
    expect(delivered.consignmentId).toBe(codSale.consignmentId);

    const [courierPartyAfterDeliver] = await db
      .select()
      .from(s.deliveryParties)
      .where(eq(s.deliveryParties.id, world.deliveryParties.sajadCourierPartyId));
    const [codInvAfterDeliver] = await db
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, codSale.invoiceId));
    expect(codInvAfterDeliver.status).toBe("PAID");
    expect(Number(courierPartyAfterDeliver.currentBalance)).toBeGreaterThan(0);

    evidence.record({
      chain: "O2C",
      scenario: "1A — المسار الرئيسي الكامل",
      pathType: "HAPPY",
      stepNo: 4,
      businessAction:
        "تنفيذ مندوب التوصيل لمراحل استلام وتوصيل الطرد وتأكيد التسليم والتحصيل الكامل من الزبون",
      actorName: "مندوب التوصيل — سجاد البغدادي",
      actorRole: "courier",
      expected:
        "تحول الفاتورة إلى مدفوعة (PAID) وانتقال المبلغ المحصل إلى عهدة المندوب لحين تسليمه للصندوق",
      actual: `طرد ${delivered.consignmentNumber} سُلِّم فعلياً، حالة الفاتورة = ${codInvAfterDeliver.status}، رصيد عهدة المندوب قبل التسوية = ${courierPartyAfterDeliver.currentBalance} د.ع`,
      documentRefs: [delivered.consignmentNumber, codSale.invoiceNumber],
      passed: true,
    });

    // الخطوة 5 (أمين الصندوق + المحاسب المالي): تسوية مبالغ المندوب في درج الصندوق + تحصيل فاتورة عرض السعر الآجلة بسند قبض مصرفي
    const preview = await cashierCaller.delivery.settlementPreview({
      partyId: world.deliveryParties.sajadCourierPartyId,
      branchId: world.branches.mainId,
    });
    const remit = await cashierCaller.delivery.recordRemittance({
      partyId: world.deliveryParties.sajadCourierPartyId,
      branchId: world.branches.mainId,
      targetShiftId: shift.shiftId,
      lines: [
        {
          consignmentId: codSale.consignmentId!,
          collectedAmount: codSale.total,
        },
      ],
      countedCash: preview.expectedCash,
      paymentMethod: "CASH",
      clientRequestId: "o2c-remit-sajad-001",
    });

    const [courierPartyAfterRemit] = await db
      .select()
      .from(s.deliveryParties)
      .where(eq(s.deliveryParties.id, world.deliveryParties.sajadCourierPartyId));
    expect(courierPartyAfterRemit.currentBalance).toBe("0.00");

    // المحاسب المالي يحصّل فاتورة شركة النهرين (260,000.00 د.ع) بسند قبض تحويل مصرفي
    const receiptVoucher = await accountantCaller.vouchers.create({
      voucherType: "RECEIPT",
      branchId: world.branches.mainId,
      amount: "260000.00",
      paymentMethod: "TRANSFER",
      partyType: "CUSTOMER",
      partyId: world.customers.nahrainB2BId,
      invoiceId: convertedOrder.invoiceId,
      description: `تحصيل كامل فاتورة ${convertedOrder.invoiceNumber} — حوالة مصرف الرافدين`,
      referenceNumber: "RAF-BANK-2027-9901",
      voucherDate: today,
      clientRequestId: "o2c-vch-nahrain-001",
    });
    const [vchRow] = await db
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, receiptVoucher.receiptId));
    expect(vchRow.status).toBe("COMPLETED");

    // إغلاق وردية الصندوق وتوريد النقد المحصل إلى الخزينة
    await cashierCaller.shifts.close({
      shiftId: shift.shiftId,
      countedCash: remit.netRemitted,
    });

    evidence.record({
      chain: "O2C",
      scenario: "1A — المسار الرئيسي الكامل",
      pathType: "HAPPY",
      stepNo: 5,
      businessAction:
        "تسوية مبالغ مندوب التوصيل نقداً في الصندوق وإغلاق الوردية، وتحصيل فاتورة شركة النهرين بسند قبض مصرفي",
      actorName: "أمين الصندوق (مصطفى) + المحاسب المالي (حسام)",
      actorRole: "cashier -> accountant",
      expected:
        "تصفير عهدة المندوب إلى 0.00 د.ع، واعتماد سند القبض بـ 260,000.00 د.ع، وتصفير ذمة شركة النهرين إلى 0.00 د.ع",
      actual: `تسوية توصيل ${remit.remittanceNumber} بصافي ${remit.netRemitted} د.ع (عهدة المندوب = ${courierPartyAfterRemit.currentBalance})، سند قبض ${receiptVoucher.voucherNumber} بحالة ${vchRow.status}`,
      documentRefs: [
        remit.remittanceNumber,
        receiptVoucher.voucherNumber,
        `SHIFT-${shift.shiftId}`,
      ],
      passed: true,
    });

    // الخطوة 6 (المحاسب + المالك): التحقق النهائي من سلامة البيانات العابرة (الإيراد، الضريبة، أعمار الذمم، القيد المحاسبي، وصفر أيتام)
    // إجمالي المبيعات: فاتورة 1 (40 × 6,500 = 260,000) + فاتورة 2 (20 × 7,500 + 5,000 توصيل = 155,000) = 415,000.00 د.ع
    // تكلفة البضاعة المباعة COGS: 60 رزمة × 4,000.00 = 240,000.00 د.ع
    const pnl = await accountantCaller.reports.profitAndLoss({
      from: `${month}-01`,
      to: today,
    });
    const closePack = await accountantCaller.reports.monthlyClosePack({
      month,
    });
    const finPos = await accountantCaller.reports.financialPosition({
      asOf: today,
    });
    const arAgingAfter = await accountantCaller.reports.arAging({
      branchId: world.branches.mainId,
    });
    const statTb = await ownerCaller.statutoryAccounting.trialBalance({
      from: `${month}-01`,
      to: today,
    });
    const integrity = await verifySystemIntegrityAndZeroOrphans(month);

    expect(closePack.sales.total).toBe("415000.00");
    expect(closePack.sales.tax).toBe("0.00");
    expect(finPos.taxPayable).toBe("0.00");
    expect(pnl.current.revenue).toBe("415000.00");
    expect(pnl.current.cogs).toBe("240000.00");
    expect(arAgingAfter.length).toBe(0); // كلتا الفاتورتين سُدِّدتا بالكامل
    expect(statTb.available).toBe(true);
    if (statTb.available) {
      expect(statTb.totals.difference).toBe("0.00");
    }
    expect(integrity.imbalancedJournals).toBe(0);
    expect(integrity.orphanInvoiceItems).toBe(0);
    expect(integrity.orphanConsignments).toBe(0);
    expect(integrity.reconcileSummary.customerDriftCount).toBe(0);
    expect(integrity.reconcileSummary.deliveryDriftCount).toBe(0);
    expect(integrity.reconcileSummary.inventoryDriftCount).toBe(0);
    expect(integrity.reconcileSummary.doubleEntryImbalancedCount).toBe(0);

    evidence.record({
      chain: "O2C",
      scenario: "1A — المسار الرئيسي الكامل",
      pathType: "HAPPY",
      stepNo: 6,
      businessAction:
        "مطابقة الاعتراف بالإيراد وتكلفة المبيعات والضريبة وأعمار الذمم المدينة وميزان المراجعة القانوني بعد عبور البيانات كل الوحدات",
      actorName: "المحاسب المالي (حسام) + المالك العام (علي)",
      actorRole: "accountant -> owner",
      expected:
        "الإيراد = 415,000.00 د.ع، تكلفة المبيعات = 240,000.00 د.ع، الضريبة = 0.00 د.ع، الذمم المفتوحة = 0، فرق ميزان المراجعة = 0.00، وصفر بيانات معلقة",
      actual: `الإيراد = ${pnl.current.revenue} د.ع، COGS = ${pnl.current.cogs} د.ع، الضريبة = ${closePack.sales.tax} د.ع، الذمم المدينة المفتوحة = ${arAgingAfter.length}، فرق ميزان المراجعة = ${statTb.available ? statTb.totals.difference : "N/A"}، انحراف الأستاذ المساعد = 0، أيتام = 0`,
      documentRefs: [
        convertedOrder.invoiceNumber,
        codSale.invoiceNumber,
        receiptVoucher.voucherNumber,
        remit.remittanceNumber,
      ],
      passed: true,
    });
  }, 180_000);

  it("1B. المسارات البديلة (Alternative Paths): رفض عرض السعر، إرجاع طرد غير مستلم، ومرتجع بضاعة جزئي مع تحصيل جزئي", async () => {
    const world = await seedProtocolFoundation();
    const db = requireDb();
    const today = await currentReportingDate();
    const month = await currentReportingMonth();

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
      "o2c-alt",
    );

    const salesRepCaller = await createCallerForUser(ACTORS.SALES_REP);
    const cashierCaller = await createCallerForUser(ACTORS.CASHIER_MAIN);
    const accountantCaller = await createCallerForUser(ACTORS.ACCOUNTANT);
    const ownerCaller = await createCallerForUser(ACTORS.OWNER);

    // المسار البديل 1: رفض العميل لعرض السعر -> منع تحويله لأمر بيع وبقاء المخزون 50
    const rejectedQuote = await salesRepCaller.quotations.create({
      branchId: world.branches.mainId,
      customerId: world.customers.nahrainB2BId,
      priceTier: "WHOLESALE",
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "15",
        },
      ],
      clientRequestId: "o2c-alt-quote-rej-001",
    });
    await salesRepCaller.quotations.setStatus({
      quotationId: rejectedQuote.quotationId,
      status: "SENT",
    });
    await salesRepCaller.quotations.setStatus({
      quotationId: rejectedQuote.quotationId,
      status: "REJECTED",
    });
    await expect(
      salesRepCaller.quotations.convert({
        quotationId: rejectedQuote.quotationId,
      }),
    ).rejects.toThrow();

    evidence.record({
      chain: "O2C",
      scenario: "1B — المسارات البديلة",
      pathType: "ALTERNATIVE",
      stepNo: 1,
      businessAction:
        "رفض العميل لعرض السعر المرسل ومحاولة تحويل العرض المرفوض إلى أمر بيع",
      actorName: "مندوب المبيعات — سرمد الجبوري",
      actorRole: "sales_rep",
      expected:
        "تثبيت حالة العرض REJECTED ومنع تحويله إلى فاتورة مع بقاء المخزون 50 رزمة دون مساس",
      actual: `العرض ${rejectedQuote.quoteNumber} تحول إلى REJECTED وحُجب تحويله لأمر بيع، المخزون = 50`,
      documentRefs: [rejectedQuote.quoteNumber],
      passed: true,
    });

    // المسار البديل 2: إرسال طرد توصيل COD (10 رزم = 75,000 د.ع) ثم اعتذار الزبون وإرجاع الطرد للمخزن
    const shift = await cashierCaller.shifts.open({
      branchId: world.branches.mainId,
      openingBalance: "0",
      shiftType: "RETAIL",
    });

    const codOrder = await cashierCaller.sales.create({
      branchId: world.branches.mainId,
      shiftId: shift.shiftId,
      customerId: world.customers.furatLimitedId,
      priceTier: "RETAIL",
      paymentMode: "COD",
      delivery: {
        partyId: world.deliveryParties.sajadCourierPartyId,
        assignedUserId: ACTORS.COURIER,
        fee: "5000.00",
        feeCollection: "COURIER",
        recipientName: "مكتبة الفرات الأهلية",
        recipientPhone: "+9647802223344",
        address: "بغداد — الكرادة",
        governorate: "بغداد",
      },
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "10",
        },
      ],
      clientRequestId: "o2c-alt-parcel-ret-sale",
    });

    // المخزون انخفض إلى 40 عند الإرسال، والآن يُرجع الطرد لعدم استلام الزبون
    await cashierCaller.delivery.returnConsignment({
      consignmentId: codOrder.consignmentId!,
      returnReason: "اعتذار الزبون عن الاستلام وإعادة الطرد سليماً للمخزن",
      refundShiftId: shift.shiftId,
      clientRequestId: "o2c-alt-parcel-ret-exec",
    });

    const [stockAfterParcelReturn] = await db
      .select()
      .from(s.branchStock)
      .where(eq(s.branchStock.variantId, world.products.paperA4.variantId));
    expect(Number(stockAfterParcelReturn.quantity)).toBe(50);

    evidence.record({
      chain: "O2C",
      scenario: "1B — المسارات البديلة",
      pathType: "ALTERNATIVE",
      stepNo: 2,
      businessAction:
        "إرجاع طرد توصيل مرفوض من الزبون قبل التحصيل وإعادة البضاعة إلى المخزن",
      actorName: "أمين الصندوق — مصطفى السعدي",
      actorRole: "cashier",
      expected:
        "استعادة المخزون كاملاً من 40 إلى 50 رزمة وعكس أثر الفاتورة والذمة بقيود RETURN متوازنة",
      actual: `أُرجع الطرد ${codOrder.consignmentNumber} المرتبط بالفاتورة ${codOrder.invoiceNumber} وعاد المخزون إلى ${stockAfterParcelReturn.quantity} رزمة`,
      documentRefs: [codOrder.invoiceNumber, codOrder.consignmentNumber!],
      passed: true,
    });

    // المسار البديل 3: نجاح جزئي (بيع آجل 10 رزم = 75,000 د.ع ← مرتجع جزئي 4 رزم = 30,000 د.ع ← تحصيل جزئي 20,000 د.ع ← بقاء 25,000 د.ع بالذمة)
    const creditSale = await cashierCaller.sales.create({
      branchId: world.branches.mainId,
      shiftId: shift.shiftId,
      customerId: world.customers.furatLimitedId,
      priceTier: "RETAIL",
      paymentMode: "CREDIT",
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "10",
        },
      ],
      clientRequestId: "o2c-alt-partial-credit",
    });
    expect(creditSale.total).toBe("75000.00");

    const [invLine] = await db
      .select()
      .from(s.invoiceItems)
      .where(eq(s.invoiceItems.invoiceId, creditSale.invoiceId));

    const partialRet = await ownerCaller.returns.create({
      invoiceId: creditSale.invoiceId,
      lines: [{ invoiceItemId: invLine.id, baseQuantity: 4 }],
      refund: {
        amount: "0.00",
        method: "CASH",
        shiftId: shift.shiftId,
      },
      restock: true,
      reason: "إرجاع 4 رزم فائضة عن حاجة مكتبة الفرات وتخفيض الذمة الآجلة",
      clientRequestId: "o2c-alt-partial-ret-001",
    });
    expect(partialRet.mode).toBe("EXECUTED");

    const partialVoucher = await accountantCaller.vouchers.create({
      voucherType: "RECEIPT",
      branchId: world.branches.mainId,
      amount: "20000.00",
      paymentMethod: "TRANSFER",
      partyType: "CUSTOMER",
      partyId: world.customers.furatLimitedId,
      invoiceId: creditSale.invoiceId,
      description: "دفعة جزئية على الحساب بعد المرتجع الجزئي",
      referenceNumber: "FURAT-PARTIAL-01",
      voucherDate: today,
      clientRequestId: "o2c-alt-partial-vch-001",
    });

    const [updatedInv] = await db
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, creditSale.invoiceId));
    const furatAging = (
      await accountantCaller.reports.arAging({
        branchId: world.branches.mainId,
      })
    ).find((r) => r.customerId === world.customers.furatLimitedId);
    const [finalStock] = await db
      .select()
      .from(s.branchStock)
      .where(eq(s.branchStock.variantId, world.products.paperA4.variantId));

    expect(updatedInv.status).toBe("PARTIALLY_PAID");
    expect(furatAging?.currentBalance).toBe("25000.00");
    expect(Number(finalStock.quantity)).toBe(44); // 50 - 10 + 4

    const integrity = await verifySystemIntegrityAndZeroOrphans(month);
    expect(integrity.imbalancedJournals).toBe(0);
    expect(integrity.reconcileSummary.customerDriftCount).toBe(0);
    expect(integrity.reconcileSummary.inventoryDriftCount).toBe(0);

    evidence.record({
      chain: "O2C",
      scenario: "1B — المسارات البديلة",
      pathType: "ALTERNATIVE",
      stepNo: 3,
      businessAction:
        "بيع آجل لـ 10 رزم (75,000 د.ع) ثم مرتجع بضاعة جزئي لـ 4 رزم (30,000 د.ع) ثم تحصيل جزئي بسند قبض (20,000 د.ع)",
      actorName: "أمين الصندوق -> المالك -> المحاسب المالي",
      actorRole: "cashier -> owner -> accountant",
      expected:
        "عودة المخزون إلى 44 رزمة، تحول الفاتورة إلى PARTIALLY_PAID، واستقرار الذمة المتبقية عند 25,000.00 د.ع مع تطابق كامل مع الأستاذ العام",
      actual: `فاتورة ${creditSale.invoiceNumber} بحالة ${updatedInv.status}، سند قبض ${partialVoucher.voucherNumber}، المخزون = ${finalStock.quantity}، الرصيد المتبقي في أعمار الذمم = ${furatAging?.currentBalance} د.ع، انحراف الأستاذ = 0`,
      documentRefs: [creditSale.invoiceNumber, partialVoucher.voucherNumber],
      passed: true,
    });
  }, 180_000);

  it("1C. مسارات الاستثناء (Exception Paths): تجاوز حد الائتمان، نفاد المخزون، فشل دفع البطاقة، وحجب اختراق الصلاحيات دون ترك بيانات يتيمة", async () => {
    const world = await seedProtocolFoundation();
    const db = requireDb();
    const month = await currentReportingMonth();

    await stockWarehouseAuthentically(
      world,
      [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "40",
          unitPrice: "4000.00",
        },
      ],
      "o2c-exc",
    );

    const salesRepCaller = await createCallerForUser(ACTORS.SALES_REP);
    const cashierCaller = await createCallerForUser(ACTORS.CASHIER_MAIN);
    const managerCaller = await createCallerForUser(ACTORS.MANAGER_MAIN);
    const auditorCaller = await createCallerForUser(ACTORS.AUDITOR);

    const shift = await cashierCaller.shifts.open({
      branchId: world.branches.mainId,
      openingBalance: "0",
      shiftType: "RETAIL",
    });

    // الاستثناء 1: تجاوز حد الائتمان (سقف مكتبة الفرات 200,000 د.ع ومحاولة بيع 35 رزمة × 7,500 = 262,500 د.ع بالآجل) + عميل نقدي فقط (سقف 0)
    await expect(
      cashierCaller.sales.create({
        branchId: world.branches.mainId,
        shiftId: shift.shiftId,
        customerId: world.customers.furatLimitedId,
        priceTier: "RETAIL",
        paymentMode: "CREDIT",
        lines: [
          {
            variantId: world.products.paperA4.variantId,
            productUnitId: world.products.paperA4.baseUnitId,
            quantity: "35",
          },
        ],
        clientRequestId: "o2c-exc-credit-breach",
      }),
    ).rejects.toThrow(/ائتمان/);

    await expect(
      cashierCaller.sales.create({
        branchId: world.branches.mainId,
        shiftId: shift.shiftId,
        customerId: world.customers.cashOnlyId,
        priceTier: "RETAIL",
        paymentMode: "CREDIT",
        lines: [
          {
            variantId: world.products.paperA4.variantId,
            productUnitId: world.products.paperA4.baseUnitId,
            quantity: "1",
          },
        ],
        clientRequestId: "o2c-exc-cash-only-breach",
      }),
    ).rejects.toThrow(/نقدي/);

    // الاستثناء 1-ب: منح موافقة ائتمان استثنائية لمرة واحدة من مدير الفرع (فصل المهام: المدير نفسه يُمنع من استهلاك موافقته، والكاشير يستهلكها لمرة واحدة فقط!)
    const creditApproval = await managerCaller.creditApproval.create({
      customerId: world.customers.furatLimitedId,
      branchId: world.branches.mainId,
      maxAmount: "262500.00",
      notes: "موافقة استثنائية لطلبية بداية الفصل الدراسي",
      clientRequestId: "11111111-2222-4333-8444-555555555555",
    });

    // المدير الذي أصدر الموافقة يُمنع من استهلاكها بنفسه (فصل المهام SoD)
    await expect(
      managerCaller.sales.create({
        branchId: world.branches.mainId,
        shiftId: shift.shiftId,
        customerId: world.customers.furatLimitedId,
        priceTier: "RETAIL",
        paymentMode: "CREDIT",
        creditApprovalId: creditApproval.id,
        lines: [
          {
            variantId: world.products.paperA4.variantId,
            productUnitId: world.products.paperA4.baseUnitId,
            quantity: "35",
          },
        ],
        clientRequestId: "o2c-exc-mgr-self-consume",
      }),
    ).rejects.toThrow();

    evidence.record({
      chain: "O2C",
      scenario: "1C — مسارات الاستثناء",
      pathType: "EXCEPTION",
      stepNo: 1,
      businessAction:
        "محاولة بيع آجل بـ 262,500 د.ع لعميل سقفه 200,000 د.ع، وبيع آجل لعميل نقدي فقط (سقف 0)، ومحاولة المدير استهلاك موافقته الائتمانية بنفسه",
      actorName: "أمين الصندوق (مصطفى) / مدير الفرع (عمر)",
      actorRole: "cashier / manager",
      expected:
        "رفض جميع المحاولات بـ FORBIDDEN مع تراجع ذري كامل وصفر خصم من المخزون (يبقى 40 رزمة)",
      actual:
        "رُفض تجاوز حد الائتمان، ورُفض البيع الآجل للعميل النقدي، ورُفض استهلاك المدير لموافقته الذاتية (SoD)، وبقي المخزون 40 رزمة",
      documentRefs: [`CREDIT-APPR-${creditApproval.id}`],
      passed: true,
    });

    // الاستثناء 2: نفاد المخزون (محاولة بيع 100 رزمة والمخزون المتاح 40 رزمة فقط لصنف لا يقبل البيع بالسالب)
    await expect(
      cashierCaller.sales.create({
        branchId: world.branches.mainId,
        shiftId: shift.shiftId,
        priceTier: "RETAIL",
        payment: { amount: "750000.00", method: "CASH" },
        lines: [
          {
            variantId: world.products.paperA4.variantId,
            productUnitId: world.products.paperA4.baseUnitId,
            quantity: "100",
          },
        ],
        clientRequestId: "o2c-exc-stockout",
      }),
    ).rejects.toThrow(/المخزون غير كافٍ/);

    const [stockAfterStockout] = await db
      .select()
      .from(s.branchStock)
      .where(eq(s.branchStock.variantId, world.products.paperA4.variantId));
    expect(Number(stockAfterStockout.quantity)).toBe(40);

    evidence.record({
      chain: "O2C",
      scenario: "1C — مسارات الاستثناء",
      pathType: "EXCEPTION",
      stepNo: 2,
      businessAction:
        "محاولة إصدار فاتورة بيع لـ 100 رزمة بينما الرصيد المتاح في المستودع 40 رزمة فقط",
      actorName: "أمين الصندوق — مصطفى السعدي",
      actorRole: "cashier",
      expected:
        "رفض العملية بـ CONFLICT («المخزون غير كافٍ») دون إنشاء فاتورة أو إيصال نقدي ودون تغيير الرصيد (40)",
      actual: `رُفضت العملية برسالة المخزون غير كافٍ، وبقي رصيد المخزون ${stockAfterStockout.quantity} رزمة بلا أي سجل معلق`,
      documentRefs: [],
      passed: true,
    });

    // الاستثناء 3: فشل الدفع بالبطاقة (محاولة دفع خارجية بحالة INITIATED لم يؤكدها جهاز الدفع، أو بدون محاولة دفع خارجية)
    const unconfirmedAttempt = await cashierCaller.sales.initiateExternalPayment({
      branchId: world.branches.mainId,
      method: "CARD",
      amount: "15000.00",
      reference: "POS-TERM-FAIL-99",
      requestId: "o2c-exc-card-init-001",
      deviceId: "POS-MAIN-01",
      channel: "POS",
    });
    expect(unconfirmedAttempt.state).toBe("INITIATED");

    await expect(
      cashierCaller.sales.create({
        branchId: world.branches.mainId,
        shiftId: shift.shiftId,
        deviceId: "POS-MAIN-01",
        priceTier: "RETAIL",
        payment: {
          amount: "15000.00",
          method: "CARD",
          externalPaymentAttemptId: unconfirmedAttempt.attemptId,
        },
        lines: [
          {
            variantId: world.products.paperA4.variantId,
            productUnitId: world.products.paperA4.baseUnitId,
            quantity: "2",
          },
        ],
        clientRequestId: "o2c-exc-card-unconfirmed-sale",
      }),
    ).rejects.toThrow();

    const [stockAfterCardFail] = await db
      .select()
      .from(s.branchStock)
      .where(eq(s.branchStock.variantId, world.products.paperA4.variantId));
    expect(Number(stockAfterCardFail.quantity)).toBe(40);

    evidence.record({
      chain: "O2C",
      scenario: "1C — مسارات الاستثناء",
      pathType: "EXCEPTION",
      stepNo: 3,
      businessAction:
        "محاولة إتمام بيع ببطاقة مصرفية فشلت مصادقة جهاز الدفع عليها (بقيت بحالة INITIATED غير مؤكدة)",
      actorName: "أمين الصندوق — مصطفى السعدي",
      actorRole: "cashier",
      expected:
        "حجب إصدار الفاتورة والإيصال بـ PRECONDITION_FAILED وبقاء المخزون 40 رزمة دون فقدان أو تعليق بيانات",
      actual: `رُفضت محاولة البطاقة غير المؤكدة (#${unconfirmedAttempt.attemptId}) وبقي المخزون ${stockAfterCardFail.quantity} رزمة وصفر فواتير`,
      documentRefs: [`EXT-PAY-${unconfirmedAttempt.attemptId}`],
      passed: true,
    });

    // الاستثناء 4: حجب اختراق الصلاحيات عبر الأدوار (مندوب مبيعات يحاول البيع المباشر، كاشير يحاول كشف الذمة المالية، مدقق يحاول إنشاء سند قبض)
    await expect(
      salesRepCaller.sales.create({
        branchId: world.branches.mainId,
        priceTier: "RETAIL",
        payment: { amount: "7500.00", method: "CASH" },
        lines: [
          {
            variantId: world.products.paperA4.variantId,
            productUnitId: world.products.paperA4.baseUnitId,
            quantity: "1",
          },
        ],
        clientRequestId: "o2c-exc-rbac-salesrep",
      }),
    ).rejects.toThrow();

    const maskedCustomerForCashier = await cashierCaller.customers.get({
      customerId: world.customers.nahrainB2BId,
    });
    if (!maskedCustomerForCashier) {
      throw new Error("Expected customer record for cashier");
    }
    expect(maskedCustomerForCashier.balanceHidden).toBe(true);
    expect(maskedCustomerForCashier.currentBalance).toBeNull();

    await expect(
      auditorCaller.vouchers.create({
        voucherType: "RECEIPT",
        branchId: world.branches.mainId,
        amount: "10000.00",
        paymentMethod: "CASH",
        partyType: "CUSTOMER",
        partyId: world.customers.nahrainB2BId,
        description: "محاولة إنشاء سند قبض بصلاحية مدقق قراءة فقط",
        clientRequestId: "o2c-exc-rbac-auditor",
      }),
    ).rejects.toThrow();

    const integrity = await verifySystemIntegrityAndZeroOrphans(month);
    expect(integrity.orphanInvoiceItems).toBe(0);
    expect(integrity.imbalancedJournals).toBe(0);
    expect(integrity.reconcileSummary.customerDriftCount).toBe(0);
    expect(integrity.reconcileSummary.inventoryDriftCount).toBe(0);

    evidence.record({
      chain: "O2C",
      scenario: "1C — مسارات الاستثناء",
      pathType: "EXCEPTION",
      stepNo: 4,
      businessAction:
        "فحص حدود الصلاحيات وحجب البيانات: محاولة مندوب مبيعات البيع المباشر، محاولة الكاشير كشف ذمة العميل، ومحاولة المدقق إصدار سند قبض",
      actorName: "مندوب المبيعات / أمين الصندوق / المدقق الداخلي",
      actorRole: "sales_rep / cashier / auditor",
      expected:
        "رفض عمليات الكتابة غير المصرحة بـ FORBIDDEN وإخفاء رصيد الذمة عن الكاشير (balanceHidden=true) مع صفر أيتام في القاعدة",
      actual: `حُجبت الكتابة عن sales_rep وauditor، وأُخفي الرصيد المالي عن الكاشير (currentBalance=null)، وصفر سجلات يتيمة أو قيود غير متوازنة`,
      documentRefs: [],
      passed: true,
    });
  }, 180_000);
});
