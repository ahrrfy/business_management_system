import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import * as s from "../../../../drizzle/schema";
import {
  ACTORS,
  createCallerForUser,
  currentReportingDate,
  currentReportingMonth,
  EvidenceCollector,
  OWNER_PLAIN_PASSWORD,
  requireDb,
  seedProtocolFoundation,
  stockWarehouseAuthentically,
  verifySystemIntegrityAndZeroOrphans,
} from "./harness";

const evidence = new EvidenceCollector("chain3_r2r_and_chain4_inv.json");

describe("بروتوكول اختبار سيناريوهات الاستخدام الكاملة — السلسلة 3 (من السجل إلى التقرير R2R) والسلسلة 4 (إدارة المخزون والتكامل التلقائي)", () => {
  afterAll(() => {
    evidence.flush({
      chains: [
        "من السجل إلى التقرير (Record-to-Report — R2R)",
        "إدارة المخزون والتكامل التلقائي (Inventory & Auto-Replenishment)",
      ],
      pathsCovered: ["HAPPY", "ALTERNATIVE", "EXCEPTION", "AUTO_INTEGRATION"],
    });
  });

  it("3A/3B/3C. سلسلة من السجل إلى التقرير (R2R): قيود يومية ← إقفال شهري محكوم ← تقارير ضريبية ومالية وميزان مراجعة ومطابقة أستاذ + المسارات البديلة والاستثناء", async () => {
    const world = await seedProtocolFoundation();
    const today = await currentReportingDate();
    const currentMonth = await currentReportingMonth();
    // شهر منتهٍ فعلياً قابل للإقفال الشهري الكامل (تاريخ النظام الحالي 2027-01-02، فنختبر إقفال شهر 2026-11)
    const targetCloseMonth = "2026-11";

    const accountantCaller = await createCallerForUser(ACTORS.ACCOUNTANT);
    const managerCaller = await createCallerForUser(ACTORS.MANAGER_MAIN);
    const adminCheckerCaller = await createCallerForUser(ACTORS.ADMIN_CHECKER);
    const auditorCaller = await createCallerForUser(ACTORS.AUDITOR);
    const ownerCaller = await createCallerForUser(ACTORS.OWNER);

    // تنفيذ دورة شراء وبيع حقيقية حتى يحتوي الدفتر العام والأستاذ المساعد على أرصدة وحركات واقعية قبل التقارير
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
      "r2r-base",
    );

    const cashierCaller = await createCallerForUser(ACTORS.CASHIER_MAIN);
    const shift = await cashierCaller.shifts.open({
      branchId: world.branches.mainId,
      openingBalance: "0",
      shiftType: "RETAIL",
    });
    await cashierCaller.sales.create({
      branchId: world.branches.mainId,
      shiftId: shift.shiftId,
      customerId: world.customers.nahrainB2BId,
      priceTier: "WHOLESALE",
      paymentMode: "CREDIT",
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "20", // 20 × 6,500 = 130,000.00 د.ع ذمة وإيراد
        },
      ],
      clientRequestId: "r2r-credit-sale-001",
    });
    // إغلاق الوردية حتى لا تمنع فحص جاهزية الإقفال الشهري!
    await cashierCaller.shifts.close({
      shiftId: shift.shiftId,
      countedCash: "0.00",
    });

    // استخراج حسابات غير رقابية من شجرة الحسابات لإدخال قيد يومية يدوي (مصروف تشغيلي مقابل مصاريف مستحقة / رأس مال)
    const allAccounts = await accountantCaller.accounts.list();
    const expenseAcc = allAccounts.find(
      (a) =>
        a.type === "EXPENSE" &&
        a.systemRole !== null &&
        ["RENT", "OPERATING_EXPENSE", "UTILITIES", "OTHER_EXPENSE"].includes(
          a.systemRole,
        ),
    )!;
    const liabilityOrEquityAcc = allAccounts.find(
      (a) =>
        ["ACCRUED_EXPENSES", "OTHER_LIABILITY", "CAPITAL", "OWNER_CURRENT"].includes(
          a.systemRole ?? "",
        ),
    )!;
    const lockedCashAcc = allAccounts.find((a) => a.systemRole === "CASH")!;
    expect(expenseAcc).toBeDefined();
    expect(liabilityOrEquityAcc).toBeDefined();
    expect(lockedCashAcc).toBeDefined();

    // المسار الرئيسي — الخطوة 1 (المحاسب المالي): إنشاء قيد يومية يدوي متوازن في شهر 2026-11 بقيمة 350,000.00 د.ع
    const manualJournal = await accountantCaller.accounts.createManualJournal({
      clientRequestId: "r2r-mj-202611-001",
      entryDate: "2026-11-20",
      branchId: world.branches.mainId,
      notes: "إثبات مصروف إيجار وخدمات شهر تشرين الثاني 2026 المستحق",
      lines: [
        {
          accountId: expenseAcc.id,
          debit: "350000.00",
          credit: "0.00",
        },
        {
          accountId: liabilityOrEquityAcc.id,
          debit: "0.00",
          credit: "350000.00",
        },
      ],
    });
    expect(manualJournal.amount).toBe("350000.00");

    evidence.record({
      chain: "R2R",
      scenario: "3A — المسار الرئيسي (من السجل إلى التقرير)",
      pathType: "HAPPY",
      stepNo: 1,
      businessAction:
        "تسجيل قيد يومية يدوي متوازن بقيمة 350,000.00 د.ع بتاريخ 2026-11-20 بعد إتمام حركات البيع والشراء وإغلاق الورديات",
      actorName: "المحاسب المالي — حسام النجفي",
      actorRole: "accountant",
      precondition: "تفعيل الدليل العراقي الموحد والقيد المزدوج النشط، وإغلاق جميع الورديات المفتوحة",
      expected: "ترحيل قيد اليومية متوازناً (مدين = دائن = 350,000.00 د.ع) في الدفتر العام والقانوني",
      actual: `قيد يومية #${manualJournal.journalId} (قيد تشغيلي #${manualJournal.entryId}) بمبلغ ${manualJournal.amount} د.ع`,
      documentRefs: [`JRN-${manualJournal.journalId}`],
      passed: true,
    });

    // المسار الرئيسي — الخطوة 2 (المالك -> المحاسب -> مدير الفرع -> مدير النظام المستقل): تهيئة متسلسلة الإقفال، فحص الجاهزية، طلب واعتماد الإقفال الشهري لشهر 2026-11 بفصل المهام
    await ownerCaller.periodLock.bootstrapSequence({
      mode: "START_FRESH",
      firstCloseMonth: targetCloseMonth,
      reason: "بدء متسلسلة الإقفال الشهري الرسمية اعتباراً من شهر 2026-11",
      reference: "BOOT-CLOSE-2026-11",
    });

    const readiness = await accountantCaller.reports.monthCloseReadiness({
      month: targetCloseMonth,
    });
    expect(readiness.blocked).toBe(false);

    const closeReq = await managerCaller.periodLock.requestClose({
      month: targetCloseMonth,
    });
    expect(closeReq.autoApproval).toBeNull(); // لأن مدير الفرع ليس مالكاً -> يتطلب اعتماد طرف ثانٍ!

    const closeCert = await adminCheckerCaller.periodLock.approveClose({
      requestId: closeReq.id,
      notes: "اعتماد إقفال شهر تشرين الثاني 2026 بعد مراجعة الموازين والجاهزية",
    });
    expect(closeCert.month).toBe(targetCloseMonth);
    expect(closeCert.cutoffDate).toBe("2026-11-30");

    evidence.record({
      chain: "R2R",
      scenario: "3A — المسار الرئيسي (من السجل إلى التقرير)",
      pathType: "HAPPY",
      stepNo: 2,
      businessAction:
        "فحص جاهزية الإقفال الشهري، رفع طلب إقفال شهر 2026-11 من مدير الفرع، واعتماده من مدير مستقل لإصدار شهادة الإقفال",
      actorName: "مدير الفرع (عمر) -> مدير النظام المركزي (حيدر)",
      actorRole: "manager -> admin (checker)",
      expected:
        "قفل الفترة المالية حتى 2026-11-30 وإصدار شهادة إقفال موقعة ولقطة تقييم مخزون رسمية",
      actual: `شهادة إقفال ${closeCert.certificateNumber} للفترة #${closeCert.periodId} حتى تاريخ قطع ${closeCert.cutoffDate}`,
      documentRefs: [closeCert.certificateNumber, `PERIOD-${closeCert.periodId}`],
      passed: true,
    });

    // المسار الرئيسي — الخطوة 3 (المحاسب + المالك): إصدار التقارير الضريبية والمالية وميزان المراجعة ومطابقة الأستاذ المساعد وحزمة المدقق
    const opTrialBalance = await accountantCaller.reports.trialBalance({
      from: today,
      to: today,
    });
    const statTrialBalance = await ownerCaller.statutoryAccounting.trialBalance({
      from: "2026-11-01",
      to: today,
    });
    const statIncome = await ownerCaller.statutoryAccounting.incomeStatement({
      from: "2026-11-01",
      to: today,
    });
    const statBalanceSheet = await ownerCaller.statutoryAccounting.balanceSheet({
      asOf: today,
    });
    const taxPackNov = await accountantCaller.reports.monthlyClosePack({
      month: targetCloseMonth,
    });
    const taxPackCurrent = await accountantCaller.reports.monthlyClosePack({
      month: currentMonth,
    });
    const accountantPack = await ownerCaller.statutoryAccounting.accountantPack({
      from: today,
      to: today,
    });
    const integrity = await verifySystemIntegrityAndZeroOrphans(currentMonth);

    expect(opTrialBalance.totals.isBalanced).toBe(true);
    expect(opTrialBalance.totals.periodDifference).toBe("0.00");
    expect(opTrialBalance.totals.closingDifference).toBe("0.00");
    expect(opTrialBalance.unmappedCount).toBe(0);
    expect(statTrialBalance.available).toBe(true);
    if (statTrialBalance.available) {
      expect(statTrialBalance.totals.difference).toBe("0.00");
      expect(statTrialBalance.unmapped.lineCount).toBe(0);
    }
    expect(statIncome.available).toBe(true);
    expect(statBalanceSheet.available).toBe(true);
    if (statBalanceSheet.available) {
      expect(statBalanceSheet.totals.difference).toBe("0.00");
    }
    expect(taxPackNov.sales.tax).toBe("0.00");
    expect(taxPackCurrent.sales.tax).toBe("0.00");
    expect(accountantPack).toBeDefined();
    expect(integrity.reconcileSummary.customerDriftCount).toBe(0);
    expect(integrity.reconcileSummary.supplierDriftCount).toBe(0);
    expect(integrity.reconcileSummary.inventoryDriftCount).toBe(0);
    expect(integrity.reconcileSummary.doubleEntryImbalancedCount).toBe(0);

    evidence.record({
      chain: "R2R",
      scenario: "3A — المسار الرئيسي (من السجل إلى التقرير)",
      pathType: "HAPPY",
      stepNo: 3,
      businessAction:
        "استخراج التقارير الضريبية وميزان المراجعة وقائمة الدخل والميزانية العمومية وحزمة المدقق ومطابقة الأستاذ المساعد مع العام",
      actorName: "المحاسب المالي (حسام) + المالك العام (علي)",
      actorRole: "accountant -> owner",
      expected:
        "فرق ميزان المراجعة التشغيلي والقانوني = 0.00، فرق الميزانية = 0.00، الضريبة = 0.00، وانحراف الأستاذ المساعد = 0 في جميع الدفاتر",
      actual: `ميزان المراجعة متوازن (المدين=${opTrialBalance.totals.periodDebit}، الدائن=${opTrialBalance.totals.periodCredit}، الفرق=${opTrialBalance.totals.closingDifference})، فرق الميزانية القانونية=${statBalanceSheet.available ? statBalanceSheet.totals.difference : "N/A"}، الضريبة=${taxPackCurrent.sales.tax}، انحراف الأستاذ المساعد=0`,
      documentRefs: [closeCert.certificateNumber],
      passed: true,
    });

    // مسارات الاستثناء في R2R (3C):
    // 1) محاولة التسجيل بتاريخ داخل الشهر المقفل (2026-11-25 <= 2026-11-30) -> FORBIDDEN
    await expect(
      accountantCaller.accounts.createManualJournal({
        entryDate: "2026-11-25",
        branchId: world.branches.mainId,
        notes: "محاولة إدخال قيد رجعي داخل شهر مقفل",
        lines: [
          { accountId: expenseAcc.id, debit: "10000.00", credit: "0.00" },
          { accountId: liabilityOrEquityAcc.id, debit: "0.00", credit: "10000.00" },
        ],
      }),
    ).rejects.toThrow(/مُقفَلة/);

    // 2) محاولة تسجيل قيد غير متوازن (المدين 100,000 != الدائن 95,000) في الفترة المفتوحة -> BAD_REQUEST
    await expect(
      accountantCaller.accounts.createManualJournal({
        entryDate: today,
        branchId: world.branches.mainId,
        notes: "محاولة ترحيل قيد يومية غير متوازن",
        lines: [
          { accountId: expenseAcc.id, debit: "100000.00", credit: "0.00" },
          { accountId: liabilityOrEquityAcc.id, debit: "0.00", credit: "95000.00" },
        ],
      }),
    ).rejects.toThrow(/غير متوازن/);

    // 3) محاولة تسجيل قيد يومية يدوي يمس حساباً رقابياً مقفلاً (الصندوق CASH) -> BAD_REQUEST
    await expect(
      accountantCaller.accounts.createManualJournal({
        entryDate: today,
        branchId: world.branches.mainId,
        notes: "محاولة المساس بحساب الصندوق الرقابي بقيد يدوي",
        lines: [
          { accountId: lockedCashAcc.id, debit: "50000.00", credit: "0.00" },
          { accountId: liabilityOrEquityAcc.id, debit: "0.00", credit: "50000.00" },
        ],
      }),
    ).rejects.toThrow(/محظور/);

    // 4) محاولة المدقق الداخلي (auditor) الاطلاع على تقارير التكلفة أو إدخال قيد يدوي -> FORBIDDEN
    await expect(
      auditorCaller.accounts.createManualJournal({
        entryDate: today,
        branchId: world.branches.mainId,
        notes: "محاولة كتابة قيد من حساب مدقق",
        lines: [
          { accountId: expenseAcc.id, debit: "10000.00", credit: "0.00" },
          { accountId: liabilityOrEquityAcc.id, debit: "0.00", credit: "10000.00" },
        ],
      }),
    ).rejects.toThrow();

    evidence.record({
      chain: "R2R",
      scenario: "3C — مسارات الاستثناء",
      pathType: "EXCEPTION",
      stepNo: 4,
      businessAction:
        "محاولة القيد في شهر مقفل، ومحاولة ترحيل قيد غير متوازن، ومحاولة القيد اليدوي على حساب رقابي (CASH)، ومحاولة كتابة قيد بدور مدقق",
      actorName: "المحاسب المالي / المدقق الداخلي",
      actorRole: "accountant / auditor",
      expected:
        "رفض القيد في الشهر المقفل بـ FORBIDDEN، ورفض القيد غير المتوازن والحساب الرقابي بـ BAD_REQUEST، ورفض كتابة المدقق بـ FORBIDDEN",
      actual:
        "رُفضت المحاولات الأربع جميعاً خادمياً وبقي ميزان المراجعة متوازناً 100% دون قيود معلقة",
      documentRefs: [],
      passed: true,
    });

    // المسارات البديلة في R2R (3B):
    // 1) إعادة فتح الفترة المالية المقفلة بمصادقة كلمة مرور المالك وتوثيق السبب، ثم عكس قيد اليومية، ومنع العكس المزدوج!
    const reopened = await ownerCaller.periodLock.unlock({
      expectedPeriodId: closeCert.periodId,
      reason: "إعادة فتح شهر 2026-11 لتصحيح وعكس قيد استحقاق الإيجار المقدر",
      password: OWNER_PLAIN_PASSWORD,
    });
    expect(reopened.unlocked).toBe(true);
    expect(reopened.nextRequiredMonth).toBe(targetCloseMonth);

    const reversedJournal = await accountantCaller.accounts.reverseManualJournal({
      journalId: manualJournal.journalId,
      entryDate: "2026-11-21",
      reason: "عكس القيد المقدر بعد استلام الفاتورة الفعلية المؤجلة",
    });
    expect(reversedJournal.originalJournalId).toBe(manualJournal.journalId);

    // منع عكس القيد نفسه مرة ثانية -> CONFLICT
    await expect(
      accountantCaller.accounts.reverseManualJournal({
        journalId: manualJournal.journalId,
        entryDate: "2026-11-22",
        reason: "محاولة عكس مكررة لنفس القيد",
      }),
    ).rejects.toThrow();

    const postAltIntegrity = await verifySystemIntegrityAndZeroOrphans(currentMonth);
    expect(postAltIntegrity.imbalancedJournals).toBe(0);

    evidence.record({
      chain: "R2R",
      scenario: "3B — المسارات البديلة",
      pathType: "ALTERNATIVE",
      stepNo: 5,
      businessAction:
        "إعادة فتح الفترة المقفلة بمصادقة المالك، ثم عكس قيد اليومية بقيد عكسي معاكس، والتحقق من منع العكس المكرر",
      actorName: "المالك العام (علي) -> المحاسب المالي (حسام)",
      actorRole: "owner -> accountant",
      expected:
        "أرشفة القفل وعودة الفترة قابلة للتصحيح، ترحيل قيد عكسي متوازن بـ 350,000.00 د.ع، وحجب العكس الثاني بـ CONFLICT",
      actual: `أُعيد فتح الفترة #${closeCert.periodId}، ورُحِّل القيد العكسي #${reversedJournal.reversalJournalId}، وحُجب العكس الثاني، وبقيت القيود متوازنة 100%`,
      documentRefs: [
        `PERIOD-${closeCert.periodId}`,
        `REV-JRN-${reversedJournal.reversalJournalId}`,
      ],
      passed: true,
    });
  }, 180_000);

  it("4A/4B/4C + خطوة 4. إدارة المخزون والتكامل التلقائي: استلام وتقييم WAVG ← تحويل بين الفروع ← تسوية مخزنية ← جرد أعمى ← نفاد المخزون وتوقع الطلب ينشئ أمر شراء", async () => {
    const world = await seedProtocolFoundation();
    const db = requireDb();
    const month = await currentReportingMonth();

    const warehouseMain = await createCallerForUser(ACTORS.WAREHOUSE_MAIN);
    const warehouseSales = await createCallerForUser(ACTORS.WAREHOUSE_SALES);
    const purchasingCaller = await createCallerForUser(ACTORS.PURCHASING);
    const managerMain = await createCallerForUser(ACTORS.MANAGER_MAIN);
    const adminChecker = await createCallerForUser(ACTORS.ADMIN_CHECKER);
    const accountantCaller = await createCallerForUser(ACTORS.ACCOUNTANT);
    const cashierCaller = await createCallerForUser(ACTORS.CASHIER_MAIN);

    // الخطوة 1: استلام مخزني على دفعتين بأسعار مختلفة للتحقق من دقة تكلفة المتوسط المرجح (WAVG) والتقييم:
    // دفعة 1: 60 رزمة × 4,000.00 = 240,000.00 د.ع
    // دفعة 2: 40 رزمة × 5,000.00 = 200,000.00 د.ع
    // المجموع = 100 رزمة بتقييم كلي 440,000.00 د.ع ومتوسط مرجح WAVG = 4,400.00 د.ع للرزمة!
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
      "inv-batch1",
    );
    await stockWarehouseAuthentically(
      world,
      [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "40",
          unitPrice: "5000.00",
        },
      ],
      "inv-batch2",
    );

    const [variantAfterWavg] = await db
      .select()
      .from(s.productVariants)
      .where(eq(s.productVariants.id, world.products.paperA4.variantId));
    const valuationAfterGrn = await accountantCaller.reports.inventoryValuation();
    expect(variantAfterWavg.costPrice).toBe("4400.00");
    expect(valuationAfterGrn.totals.totalQty).toBe(100);
    expect(valuationAfterGrn.totals.totalValue).toBe("440000.00");

    evidence.record({
      chain: "INV",
      scenario: "4A — المسار الرئيسي لإدارة المخزون",
      pathType: "HAPPY",
      stepNo: 1,
      businessAction:
        "استلام دفعتي شراء لورق A4 بأسعار مختلفة (60 رزمة × 4,000 د.ع ثم 40 رزمة × 5,000 د.ع) وفحص المتوسط المرجح والتقييم",
      actorName: "مسؤول المشتريات (أحمد) -> مدير الفرع (عمر) -> المحاسب (حسام)",
      actorRole: "purchasing -> manager -> accountant",
      precondition: "المخزون الافتتاحي = 0 رزمة",
      expected:
        "الرصيد الكلي = 100 رزمة، تكلفة الوحدة بالمتوسط المرجح WAVG = 4,400.00 د.ع، وإجمالي تقييم المخزون = 440,000.00 د.ع",
      actual: `الكمية = ${valuationAfterGrn.totals.totalQty} رزمة، تكلفة WAVG = ${variantAfterWavg.costPrice} د.ع، قيمة المخزون = ${valuationAfterGrn.totals.totalValue} د.ع`,
      documentRefs: ["GRN-BATCH-1", "GRN-BATCH-2"],
      passed: true,
    });

    // الخطوة 2 (أمين مخزن الرئيسي -> أمين مخزن المبيعات): تحويل مخزني لـ 30 رزمة من الفرع الرئيسي (MAIN) إلى فرع المبيعات (SALES)
    const transfer = await warehouseMain.inventory.transferBatch({
      fromBranchId: world.branches.mainId,
      toBranchId: world.branches.salesId,
      reason: "REBALANCE",
      notes: "تغذية فرع المبيعات بـ 30 رزمة ورق A4",
      items: [{ variantId: world.products.paperA4.variantId, baseQuantity: 30 }],
      clientRequestId: "inv-trf-main-sales-001",
    });

    // أثناء الطريق (IN_TRANSIT): مخزن الرئيسي = 70، في الطريق = 30 (بقيمة 132,000.00 د.ع)، والتقييم الكلي للشركة ثابت = 440,000.00 د.ع!
    const valInTransit = await accountantCaller.reports.inventoryValuation();
    expect(valInTransit.inTransit.totalQty).toBe(30);
    expect(valInTransit.inTransit.totalValue).toBe("132000.00");
    expect(valInTransit.totals.totalValue).toBe("440000.00");

    const trfDetail = await warehouseSales.inventory.transferGet({
      id: transfer.transferId,
    });
    const receivedTrf = await warehouseSales.inventory.transferReceive({
      transferId: transfer.transferId,
      lines: [
        {
          lineId: trfDetail.lines[0]!.id,
          quantityReceived: 30,
        },
      ],
      receiveNotes: "استلام كامل التحويل في فرع المبيعات",
      clientRequestId: "inv-trf-recv-sales-001",
    });
    expect(receivedTrf.discrepancyUnits).toBe(0);

    const onHandMain = await warehouseMain.inventory.onHand({
      branchId: world.branches.mainId,
    });
    const onHandSales = await warehouseSales.inventory.onHand({
      branchId: world.branches.salesId,
    });
    const mainPaperQty = onHandMain.find(
      (r) => r.variantId === world.products.paperA4.variantId,
    )?.quantity;
    const salesPaperQty = onHandSales.find(
      (r) => r.variantId === world.products.paperA4.variantId,
    )?.quantity;
    expect(Number(mainPaperQty)).toBe(70);
    expect(Number(salesPaperQty)).toBe(30);

    evidence.record({
      chain: "INV",
      scenario: "4A — المسار الرئيسي لإدارة المخزون",
      pathType: "HAPPY",
      stepNo: 2,
      businessAction:
        "تحويل 30 رزمة من الفرع الرئيسي إلى فرع المبيعات واستلامها من أمين مخزن الفرع الوجهة مع حفظ قيمة البضاعة في الطريق",
      actorName: "أمين مخزن الرئيسي (كرار) -> أمين مخزن المبيعات (ياسر)",
      actorRole: "warehouse (MAIN) -> warehouse (SALES)",
      expected:
        "بقاء إجمالي التقييم 440,000.00 د.ع أثناء الطريق وبعد الاستلام، واستقرار الأرصدة عند MAIN=70 وSALES=30",
      actual: `تحويل ${transfer.transferNumber} اكتمل بصفر فروقات، رصيد الرئيسي = ${mainPaperQty}، رصيد فرع المبيعات = ${salesPaperQty}، التقييم الكلي = ${valInTransit.totals.totalValue} د.ع`,
      documentRefs: [transfer.transferNumber],
      passed: true,
    });

    // الخطوة 3 (أمين مخزن الرئيسي -> مدير الفرع): تسوية مخزنية محكومة بفصل المهام (تخفيض الرصيد من 70 إلى 68 لسحب عينتي فحص جودة)
    const adjReq = await warehouseMain.inventory.adjust({
      variantId: world.products.paperA4.variantId,
      branchId: world.branches.mainId,
      targetQuantity: 68,
      reason: "SAMPLE",
      notes: "سحب رزمتين لفحص جودة الورق ومقاومة الرطوبة",
      clientRequestId: "inv-adj-sample-001",
    });
    expect(adjReq.status).toBe("PENDING_APPROVAL");

    const adjApp = await managerMain.inventory.approveAdjustment({
      id: adjReq.requestId,
    });
    expect(adjApp.newQuantity).toBe(68);
    expect(adjApp.delta).toBe(-2);

    evidence.record({
      chain: "INV",
      scenario: "4A — المسار الرئيسي لإدارة المخزون",
      pathType: "HAPPY",
      stepNo: 3,
      businessAction:
        "طلب تسوية مخزنية من أمين المخزن لتعديل الرصيد من 70 إلى 68 رزمة واعتمادها من مدير الفرع مع ترحيل القيد المحاسبي",
      actorName: "أمين مخزن الرئيسي (كرار) -> مدير الفرع (عمر)",
      actorRole: "warehouse -> manager",
      expected:
        "اعتماد التسوية بفصل المهام، تحول رصيد الفرع الرئيسي إلى 68 رزمة، وترحيل قيد مصروف تسوية بـ 8,800.00 د.ع (2 × 4,400)",
      actual: `حركة تسوية #${adjApp.movementId} اعتُمدت (الرصيد الجديد = ${adjApp.newQuantity}، الفرق = ${adjApp.delta})`,
      documentRefs: [`ADJ-${adjReq.requestId}`],
      passed: true,
    });

    // الخطوة 4 (أمين مخزن الرئيسي + بوابة العد العمياء + المسار البديل لإعادة العد + اعتماد الجرد):
    const stSession = await warehouseMain.stocktakes.create({
      name: "الجرد الفعلي الدوري — الفرع الرئيسي",
      branchId: world.branches.mainId,
      scopeType: "MANUAL",
      variantIds: [world.products.paperA4.variantId],
      blind: true,
      assignments: [
        {
          name: "كرار الموسوي — عداد المخزن",
          method: "USER",
          userId: ACTORS.WAREHOUSE_MAIN,
          zone: "رف الورق A1",
        },
      ],
    });

    // الدخول للبوابة العمياء والتحقق من عدم تسريب الرصيد الدفتري أو التكلفة للعداد!
    const portalState = await warehouseMain.count.state({
      sessionCode: stSession.code,
    });
    if (!portalState.catalog) {
      throw new Error("Expected count portal catalog");
    }
    const catalogEntry = portalState.catalog[0] as unknown as Record<string, unknown>;
    expect(catalogEntry).toBeDefined();
    expect(catalogEntry.expectedQty).toBeUndefined();
    expect(catalogEntry.costPrice).toBeUndefined();

    // العد الأول: العداد يسجل بالخطأ 65 رزمة ثم ينهي العد -> الجلسة تتحول إلى REVIEW
    await warehouseMain.count.submit({
      sessionCode: stSession.code,
      variantId: world.products.paperA4.variantId,
      qty: 65,
      entryMethod: "SCAN_HID",
      scannedBarcode: "6291000201015",
      clientRequestId: "22222222-3333-4444-8555-666666666661",
    });
    const firstFinish = await warehouseMain.count.finish({
      sessionCode: stSession.code,
    });
    expect(firstFinish.sessionMovedToReview).toBe(true);

    // المسار البديل داخل الجرد: طلب إعادة عد (requestRecount) يعيد الجلسة من REVIEW إلى COUNTING!
    await managerMain.stocktakes.requestRecount({
      sessionId: stSession.sessionId,
      variantId: world.products.paperA4.variantId,
      reason: "فرق -3 رزم يستوجب التثبت من الرف الخلفي قبل الاعتماد",
    });

    const recountSubmit = await warehouseMain.count.submit({
      sessionCode: stSession.code,
      variantId: world.products.paperA4.variantId,
      qty: 69, // وجد رزمة إضافية على الرف الخلفي (+1 فائض فعلي عن الدفتري 68)
      entryMethod: "SCAN_HID",
      scannedBarcode: "6291000201015",
      clientRequestId: "22222222-3333-4444-8555-666666666662",
    });
    expect(recountSubmit.kind).toBe("RECOUNT");
    await warehouseMain.count.finish({ sessionCode: stSession.code });

    // المراجعة والاعتماد المرحلي والنهائي من معتمد مستقل (adminChecker ليس منشئ الجلسة وليس العداد!)
    const reviewData = await adminChecker.stocktakes.review({
      sessionId: stSession.sessionId,
    });
    expect(reviewData.rows[0]?.diff).toBe(1);

    await adminChecker.stocktakes.approveItems({
      sessionId: stSession.sessionId,
      variantIds: [world.products.paperA4.variantId],
    });
    const stApproved = await adminChecker.stocktakes.approve({
      sessionId: stSession.sessionId,
    });
    expect(stApproved.ok).toBe(true);
    expect(stApproved.adjustedCount).toBe(1);
    expect(stApproved.overGain).toBe("4400.00");

    // التحقق من مستويات المخزون وتقييمه بعد الجرد:
    // 1) المحاسب المعزول فرعياً يرى الفرع الرئيسي فقط: 69 رزمة × 4,400.00 = 303,600.00 د.ع
    // 2) الإدارة المركزية العابرة للفروع ترى إجمالي الشركة (MAIN 69 + SALES 30 = 99 رزمة × 4,400.00 = 435,600.00 د.ع)!
    const valMainBranchScoped = await accountantCaller.reports.inventoryValuation();
    const valCompanyWide = await adminChecker.reports.inventoryValuation();
    expect(valMainBranchScoped.totals.totalQty).toBe(69);
    expect(valMainBranchScoped.totals.totalValue).toBe("303600.00");
    expect(valCompanyWide.totals.totalQty).toBe(99);
    expect(valCompanyWide.totals.totalValue).toBe("435600.00");

    evidence.record({
      chain: "INV",
      scenario: "4A/4C — الجرد الفعلي الأعمى ومسار إعادة العد البديل",
      pathType: "HAPPY",
      stepNo: 4,
      businessAction:
        "تنفيذ جرد فعلي أعمى بالباركود (مع حجب الدفتري والتكلفة)، طلب إعادة عد (مسار بديل)، ثم اعتماد الجرد وترحيل الفائض للمخزون والمحاسبة",
      actorName: "أمين المخزن (كرار) -> مدير الفرع (عمر) -> المعتمد المستقل (حيدر)",
      actorRole: "warehouse -> manager -> admin (checker)",
      expected:
        "تعديل رصيد الفرع الرئيسي إلى 69 رزمة (303,600 د.ع بعزل الفرع)، وترحيل فائض جرد بقيمة 4,400.00 د.ع، واستقرار إجمالي مخزون الشركة عند 99 رزمة بقيمة 435,600.00 د.ع",
      actual: `جلسة جرد ${stSession.code} اعتُمدت بفائض ${stApproved.overGain} د.ع؛ تقييم الرئيسي=${valMainBranchScoped.totals.totalQty} رزمة (${valMainBranchScoped.totals.totalValue} د.ع)، تقييم الشركة الكلي=${valCompanyWide.totals.totalQty} رزمة (${valCompanyWide.totals.totalValue} د.ع)`,
      documentRefs: [stSession.code],
      passed: true,
    });

    // الخطوة 4 من بروتوكول الاختبار (اختبار التكامل التلقائي الحقيقي):
    // مبيعات فعلية تخفض مخزون ورق A4 في الرئيسي من 69 إلى 19 رزمة (أقل من حد إعادة الطلب reorderPoint=30) + بيع 5 أطقم بالطلب (allowBackorder -> الرصيد يصبح -5)
    // -> النظام يحسب تلقائياً سرعة السحب اليومية وتوقع الطلب (suggestedQty) وعجز البيع بالطلب -> أمين المخزن يولّد أمر شراء تلقائي (DRAFT PO)!
    const shift = await cashierCaller.shifts.open({
      branchId: world.branches.mainId,
      openingBalance: "0",
      shiftType: "RETAIL",
    });
    await cashierCaller.sales.create({
      branchId: world.branches.mainId,
      shiftId: shift.shiftId,
      priceTier: "RETAIL",
      payment: { amount: "465000.00", method: "CASH" }, // (50 × 7,500 = 375,000) + (5 × 18,000 = 90,000)
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          productUnitId: world.products.paperA4.baseUnitId,
          quantity: "50", // يهبط بالمخزون من 69 إلى 19 (تحت reorderPoint = 30!)
        },
        {
          variantId: world.products.backorderKit.variantId,
          productUnitId: world.products.backorderKit.baseUnitId,
          quantity: "5", // يهبط بالمخزون من 0 إلى -5 (التزام توريد بالطلب!)
        },
      ],
      clientRequestId: "inv-auto-replenish-trigger-sale",
    });

    const reorderForecast = await warehouseMain.inventory.reorderAlerts({
      branchId: world.branches.mainId,
    });
    const paperAlert = reorderForecast.rows.find(
      (r) => r.variantId === world.products.paperA4.variantId,
    );
    expect(paperAlert).toBeDefined();
    expect(paperAlert!.sales30d).toBeGreaterThanOrEqual(50);
    expect(paperAlert!.dailyVelocity).toBeGreaterThan(0);
    expect(paperAlert!.suggestedQty).toBeGreaterThan(0);

    const backorderShortfall = await warehouseMain.inventory.backorderShortfall({
      branchId: world.branches.mainId,
    });
    const kitShortfall = backorderShortfall.rows.find(
      (r) => r.variantId === world.products.backorderKit.variantId,
    );
    expect(kitShortfall).toBeDefined();
    expect(kitShortfall!.netNeededBase).toBe(5);
    expect(kitShortfall!.costPrice).toBeNull(); // محجوب عن أمين المخزن!

    // توليد مسودة أمر شراء تلقائية من تنبيه إعادة الطلب وتوقع السحب + عجز البيع بالطلب
    const autoDraftPo = await warehouseMain.inventory.createReorderDraft({
      supplierId: world.suppliers.dijlaPaperId,
      branchId: world.branches.mainId,
      lines: [
        {
          variantId: world.products.paperA4.variantId,
          quantity: paperAlert!.suggestedQty,
        },
        {
          variantId: world.products.backorderKit.variantId,
          quantity: kitShortfall!.netNeededBase + 15, // تغطية العجز (-5) + بناء رصيد آمن (+15)
        },
      ],
    });
    expect(autoDraftPo.purchaseOrderId).toBeGreaterThan(0);

    // بعد نشوء أمر الشراء التلقائي (DRAFT بـ 20 طقماً)، يتقلص صافي العجز غير المغطى بطلبات شراء مفتوحة فوراً إلى 0!
    const shortfallAfterAutoPo = await warehouseMain.inventory.backorderShortfall({
      branchId: world.branches.mainId,
    });
    const kitAfterPo = shortfallAfterAutoPo.rows.find(
      (r) => r.variantId === world.products.backorderKit.variantId,
    );
    expect(kitAfterPo?.netNeededBase ?? 0).toBe(0);

    // اعتماد واستلام أمر الشراء التلقائي عبر المشتريات ومدير الفرع ليرتفع المخزون ويختفي تنبيه النفاد فعلياً!
    const autoPoLoaded = await purchasingCaller.purchases.get({
      purchaseOrderId: autoDraftPo.purchaseOrderId,
    });
    if (!autoPoLoaded) {
      throw new Error("Expected auto-generated purchase order");
    }
    const autoPoSent = await purchasingCaller.purchases.confirmOrder({
      purchaseOrderId: autoDraftPo.purchaseOrderId,
      expectedVersion: autoPoLoaded.version,
      reason: "اعتماد أمر الشراء المولد تلقائياً من توقع الطلب ونفاد المخزون",
      clientRequestId: "inv-auto-po-confirm-001",
    });
    await managerMain.purchases.decideControl({
      requestId: autoPoSent.requestId,
      decisionKey: "inv-auto-po-receive-001",
      approve: true,
      confirmedFullReceipt: true,
      reason: "استلام كامل الكميات المعاد طلبها تلقائياً",
    });

    const alertsAfterReplenish = await warehouseMain.inventory.reorderAlerts({
      branchId: world.branches.mainId,
    });
    expect(
      alertsAfterReplenish.rows.find(
        (r) => r.variantId === world.products.paperA4.variantId,
      ),
    ).toBeUndefined();

    evidence.record({
      chain: "INV -> P2P",
      scenario: "خطوة 4 — التكامل الحقيقي التلقائي (توقع الطلب ونفاد المخزون ينشئ أمر شراء)",
      pathType: "HAPPY",
      stepNo: 5,
      businessAction:
        "هبوط المخزون تحت نقطة إعادة الطلب وتسجيل بيع بالطلب ← حساب توقع الطلب التلقائي ← توليد أمر شراء تلقائي واعتماده واستلامه",
      actorName: "الكاشير -> أمين المخزن -> المشتريات -> مدير الفرع",
      actorRole: "cashier -> warehouse -> purchasing -> manager",
      expected:
        "إطلاق تنبيه التوقع آلياً بكمية مقترحة > 0 ورصد عجز الطلبيات (5)، وإنشاء أمر شراء مسودة يغلق العجز وينتهي باستلام فعلي يزيل التنبيه",
      actual: `توقع السحب (مبيعات 30ي=${paperAlert!.sales30d}، سرعة=${paperAlert!.dailyVelocity}/يوم، مقترح=${paperAlert!.suggestedQty}) ولّد أمر شراء ${autoDraftPo.poNumber} واستُلم بالكامل فاختفى تنبيه النفاد`,
      documentRefs: [autoDraftPo.poNumber ?? `PO-${autoDraftPo.purchaseOrderId}`],
      passed: true,
    });

    // المسارات البديلة ومسارات الاستثناء الإضافية في المخزون (إلغاء تحويل، فاقد طريق جزئي، سحب تسوية، حجب التكلفة وفصل المهام):
    // أ) تحويل 10 رزم ثم إلغاؤه في الطريق (transferCancel) من المرسل -> يعود الرصيد 100%
    const trfCancel = await warehouseMain.inventory.transferBatch({
      fromBranchId: world.branches.mainId,
      toBranchId: world.branches.salesId,
      items: [{ variantId: world.products.paperA4.variantId, baseQuantity: 10 }],
      clientRequestId: "inv-alt-trf-cancel-001",
    });
    await warehouseMain.inventory.transferCancel({
      transferId: trfCancel.transferId,
    });

    // ب) تحويل 5 رزم واستلام 4 فقط مع ملاحظة عجز طريق -> ترحيل قيد فاقد طريق تلقائي (TRANSFER_LOSS)
    const trfShort = await warehouseMain.inventory.transferBatch({
      fromBranchId: world.branches.mainId,
      toBranchId: world.branches.salesId,
      items: [{ variantId: world.products.paperA4.variantId, baseQuantity: 5 }],
      clientRequestId: "inv-alt-trf-short-001",
    });
    const trfShortDet = await warehouseSales.inventory.transferGet({
      id: trfShort.transferId,
    });
    const shortRecv = await warehouseSales.inventory.transferReceive({
      transferId: trfShort.transferId,
      lines: [
        {
          lineId: trfShortDet.lines[0]!.id,
          quantityReceived: 4,
          note: "تلف رزمة واحدة أثناء النقل بين الفرعين",
        },
      ],
      clientRequestId: "inv-alt-trf-short-recv",
    });
    expect(shortRecv.discrepancyUnits).toBe(1);

    // ج) استثناء فصل المهام وحجب التكلفة:
    // مدير الفرع ينشئ تسوية مخزنية ويحاول اعتمادها بنفسه -> FORBIDDEN! ثم يسحبها هو كصانع (withdrawAdjustment)!
    const mgrSelfAdj = await managerMain.inventory.adjust({
      variantId: world.products.tonerHp.variantId,
      branchId: world.branches.mainId,
      targetQuantity: 0,
      reason: "CORRECTION",
      notes: "اختبار منع المدير من اعتماد تسويته الذاتية",
      clientRequestId: "inv-exc-mgr-self-adj",
    });
    await expect(
      managerMain.inventory.approveAdjustment({ id: mgrSelfAdj.requestId }),
    ).rejects.toThrow();
    await managerMain.inventory.withdrawAdjustment({
      id: mgrSelfAdj.requestId,
      reason: "سحب الطلب من منشئه بعد اختبار فصل المهام",
    });

    // أمين المخزن يُمنع من كشف تقرير تقييم المخزون المالي أو تحويل كمية تفوق الرصيد المتاح
    await expect(
      warehouseMain.reports.inventoryValuation(),
    ).rejects.toThrow();
    await expect(
      warehouseMain.inventory.transferBatch({
        fromBranchId: world.branches.mainId,
        toBranchId: world.branches.salesId,
        items: [
          { variantId: world.products.paperA4.variantId, baseQuantity: 99999 },
        ],
        clientRequestId: "inv-exc-trf-overflow",
      }),
    ).rejects.toThrow();

    const integrity = await verifySystemIntegrityAndZeroOrphans(month);
    expect(integrity.imbalancedJournals).toBe(0);
    expect(integrity.reconcileSummary.inventoryDriftCount).toBe(0);
    expect(integrity.reconcileSummary.doubleEntryImbalancedCount).toBe(0);

    evidence.record({
      chain: "INV",
      scenario: "4C — المسارات البديلة والاستثناء في المخزون",
      pathType: "EXCEPTION",
      stepNo: 6,
      businessAction:
        "إلغاء تحويل بالطر يق، استلام تحويل بناقص 1 رزمة مع قيد فاقد، حجب اعتماد المدير لتسويته الذاتية (SoD)، وحجب التكلفة والتحويل الفائض عن أمين المخزن",
      actorName: "أمين المخزن (كرار/ياسر) / مدير الفرع (عمر)",
      actorRole: "warehouse / manager",
      expected:
        "إثبات قيد فاقد الطريق (1 رزمة)، رفض الاعتماد الذاتي للتسوية، رفض وصول أمين المخزن لتقييم التكلفة، وتطابق المخزون مع الأستاذ العام بصفر انحراف",
      actual: `فاقد الطريق المثبت = ${shortRecv.discrepancyUnits} رزمة، حُجب خرق فصل المهام وحُجبت التكلفة والتحويل الزائد، وانحراف الأستاذ للمخزون = 0`,
      documentRefs: [trfCancel.transferNumber, trfShort.transferNumber],
      passed: true,
    });
  }, 180_000);
});
