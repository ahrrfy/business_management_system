import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { CHART_ACCOUNTS } from "../accounting/chartSeed";
import {
  approveStatutoryProfile,
  getStatutoryActivationReadiness,
  getVerifiedStatutoryProfileDetails,
  seedIraqiUnifiedProfile,
  upgradeIraqiUnifiedProfile,
} from "../accounting/statutoryAccounting";
import { postEntry } from "../ledgerService";
import {
  POSTING_POLICY_HASH,
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { money, toDateStr, toDbMoney } from "../money";
import {
  getFinancialPosition,
  getProfitAndLoss,
} from "../reportsFinancialService";
import { withTx, type Actor } from "../tx";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import {
  approveMonthlySadaqahRun,
  disburseMonthlySadaqahRun,
  getZakatSadaqahOverview,
  prepareMonthlySadaqahRun,
  previewSadaqahRuleImpact,
  upsertCharityBeneficiary,
  upsertSadaqahRule,
} from "../zakatSadaqah/sadaqahService";
import {
  approveZakatAssessment,
  disburseZakatAssessment,
  previewZakatWorksheet,
  saveZakatAssessmentDraft,
} from "../zakatSadaqah/zakatService";
import { notifyAnnualZakatDue } from "../zakatSadaqah/zakatReminder";

function db() {
  const value = getDb();
  if (!value) throw new Error("DATABASE_URL not set");
  return value;
}

const OWNER_ACTOR: Actor = {
  userId: 1,
  role: "admin",
  branchId: 1,
  isOwner: true,
};

const ACCOUNTANT_ACTOR: Actor = {
  userId: 2,
  role: "accountant",
  branchId: 1,
  isOwner: false,
};

async function seedTestCompany(mode: "OFF" | "ACTIVE" = "ACTIVE") {
  await db().insert(s.branches).values({
    id: 1,
    name: "الفرع الرئيسي",
    code: "MAIN",
    type: "MAIN",
  });
  await db().insert(s.users).values([
    {
      id: 1,
      openId: "owner-zakat-test",
      name: "المالك",
      role: "admin",
      branchId: 1,
      isActive: true,
      isOwner: true,
      loginMethod: "local",
    },
    {
      id: 2,
      openId: "acc-zakat-test",
      name: "المحاسب",
      role: "accountant",
      branchId: 1,
      isActive: true,
      isOwner: false,
      loginMethod: "local",
    },
  ]);

  await db().insert(s.accounts).values(CHART_ACCOUNTS);
  await db()
    .insert(s.monthCloseSequence)
    .values({ id: 1, status: "NEEDS_BOOTSTRAP", version: 0 })
    .onDuplicateKeyUpdate({ set: { id: 1 } });
  const cycleId = mode === "ACTIVE" ? "zakat-sadaqah-cycle-1" : null;
  const openingHash = mode === "ACTIVE" ? "0".repeat(64) : null;
  const approvedAt = mode === "ACTIVE" ? new Date() : null;
  const activeSettings = {
    mode,
    shadowCycleId: cycleId,
    shadowOpeningHash: openingHash,
    policyApprovalReference: mode === "ACTIVE" ? "POL-ZAKAT-2026" : null,
    policyAccountantName: mode === "ACTIVE" ? "مراقب الحسابات المعتمد" : null,
    policyApprovedAt: approvedAt,
    policyApprovedBy: mode === "ACTIVE" ? 1 : null,
    policyApprovalCycleId: cycleId,
    policyApprovalOpeningHash: openingHash,
    policyApprovalPolicyHash: mode === "ACTIVE" ? POSTING_POLICY_HASH : null,
  };
  await db()
    .insert(s.doubleEntrySettings)
    .values({
      id: 1,
      ...activeSettings,
    })
    .onDuplicateKeyUpdate({
      set: activeSettings,
    });

  // تمويل خزينة الفرع بمبلغ 20,000,000 د.ع لتغطية الصرف النقدي الخيري
  await db().insert(s.receipts).values({
    branchId: 1,
    shiftId: null,
    cashBucket: "TREASURY",
    direction: "IN",
    amount: "20000000.00",
    paymentMethod: "CASH",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    approvedBy: 1,
    approvedAt: new Date(),
    executedBy: 1,
    executedAt: new Date(),
    createdBy: 1,
  });
}

async function createTestInvoiceWithLedger(params: {
  invoiceNumber: string;
  total: string;
  cost: string;
  paidAmount: string;
  status: "PAID" | "PENDING" | "PARTIALLY_PAID" | "RETURNED" | "CANCELLED";
  branchId?: number;
  deliveryParcelStatus?: "ASSIGNED" | "DELIVERED" | "RETURNED";
  deliveryMoneyStatus?: "UNSETTLED" | "SETTLED" | "CANCELLED";
  effectiveDate?: Date;
}) {
  return withTx(async (tx) => {
    const branchId = params.branchId ?? 1;
    const invDate = params.effectiveDate ?? new Date();
    const [res] = await tx.insert(s.invoices).values({
      invoiceNumber: params.invoiceNumber,
      sourceType: "POS",
      branchId,
      subtotal: params.total,
      total: params.total,
      costTotal: params.cost,
      paidAmount: params.paidAmount,
      returnedTotal: params.status === "RETURNED" ? params.total : "0.00",
      status: params.status,
      invoiceDate: invDate,
      paymentDate: params.status === "PAID" ? invDate : null,
      paymentMethod: "CASH",
    });
    const invoiceId = extractInsertId(res);

    const revD = money(params.total);
    const costD = money(params.cost);
    const profitD = revD.minus(costD);

    const saleComponents = {
      roleDebits: { AR: revD, COGS: costD },
      roleCredits: { SALES_STATIONERY: revD, INVENTORY: costD },
    };
    await postEntry(tx, {
      entryType: "SALE",
      branchId,
      invoiceId,
      revenue: revD,
      cost: costD,
      profit: profitD,
      amount: revD,
      entryDate: invDate,
      dedupeKey: `SALE:${invoiceId}`,
      postingIntent: createPostingIntent(
        "SALE_INVENTORY",
        "SALE",
        [
          debitLine("AR", revD),
          creditLine("SALES_STATIONERY", revD),
          ...(costD.gt(0)
            ? [debitLine("COGS", costD), creditLine("INVENTORY", costD)]
            : []),
        ],
        saleComponents,
      ),
      postingSourceComponents: saleComponents,
    });

    if (params.deliveryParcelStatus) {
      const [partyRes] = await tx.insert(s.deliveryParties).values({
        name: `مندوب ${params.invoiceNumber}`,
        partyType: "INDIVIDUAL",
        phone: "07701234567",
      });
      const partyId = extractInsertId(partyRes);
      await tx.insert(s.deliveryConsignments).values({
        consignmentNumber: `CN-${params.invoiceNumber}`,
        branchId,
        partyId,
        invoiceId,
        sourceType: "INVOICE",
        sourceId: invoiceId,
        codAmount: params.total,
        collectedAmount:
          params.deliveryMoneyStatus === "SETTLED" ? params.total : "0.00",
        parcelStatus: params.deliveryParcelStatus,
        moneyStatus: params.deliveryMoneyStatus ?? "UNSETTLED",
      });
    }

    await syncInvoiceSadaqahInTx(tx, invoiceId, OWNER_ACTOR.userId, {
      effectiveDate: invDate,
    });
    return invoiceId;
  });
}

describe("Zakat & Sadaqah Full End-to-End Accounting Integration", () => {
  it("keeps 100% zero side effects when no Sadaqah rule is active and covers all Iraqi Unified Chart roles", async () => {
    await seedTestCompany("ACTIVE");
    const seeded = await withTx(async (tx) => {
      const res = await seedIraqiUnifiedProfile(tx, OWNER_ACTOR.userId);
      await approveStatutoryProfile(
        tx,
        {
          profileId: res.profileId,
          accountantName: "مراقب الحسابات المعتمد",
          approvalReference: "IRAQI-UAS-2026-01",
        },
        OWNER_ACTOR.userId,
      );
      return res;
    });
    expect(seeded.accountsImported).toBeGreaterThan(0);
    const readiness = await getStatutoryActivationReadiness();
    expect(readiness.ok).toBe(true);
    expect(readiness.unmappedAccounts).toEqual([]);
    expect(readiness.unresolvedJournalRoles).toEqual([]);

    const invId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-NO-RULE-1",
      total: "100000.00",
      cost: "60000.00",
      paidAmount: "100000.00",
      status: "PAID",
    });

    const allocs = await db()
      .select()
      .from(s.sadaqahInvoiceAllocations)
      .where(eq(s.sadaqahInvoiceAllocations.invoiceId, invId));
    expect(allocs).toHaveLength(0);
  });

  it("enforces Profit Guard (1000/250/250 -> 0; 5% -> 12.50 / 95%), Completed-Sale Gate, Open-Month Return Reversal, and Disbursed Carryover", async () => {
    await seedTestCompany("OFF");
    const today = toDateStr();
    const currentMonth = today.slice(0, 7);

    // 1. تفعيل قاعدة المبلغ الثابت (250 د.ع فوق 500 د.ع): فاتورة 1000 وربح 250 => 0.00 د.ع (حماية الربح)
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "250.00",
      },
      OWNER_ACTOR,
    );

    const protectedInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-GUARD-FIXED-1",
      total: "1000.00",
      cost: "750.00",
      paidAmount: "1000.00",
      status: "PAID",
    });

    const [protectedAlloc] = await db()
      .select()
      .from(s.sadaqahInvoiceAllocations)
      .where(eq(s.sadaqahInvoiceAllocations.invoiceId, protectedInvId));
    expect(protectedAlloc?.status).toBe("PROTECTED_ZERO");
    expect(protectedAlloc?.allocatedAmount).toBe("0.00");

    // 2. التبديل إلى نسبة 5% من الربح: فاتورة 1000 وربح 250 => 12.50 صدقة و 237.50 (95%) للشركة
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

    // فاتورة آجلة غير مسددة بالكامل => لا تحتسب حتى تكتمل
    const pendingInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-CREDIT-PENDING-1",
      total: "1000.00",
      cost: "750.00",
      paidAmount: "400.00",
      status: "PARTIALLY_PAID",
    });
    const pendingAllocs = await db()
      .select()
      .from(s.sadaqahInvoiceAllocations)
      .where(eq(s.sadaqahInvoiceAllocations.invoiceId, pendingInvId));
    expect(pendingAllocs).toHaveLength(0);

    // شحنة توصيل بالطريق => لا تحتسب حتى تُسلّم وتُسوّى
    const inFlightInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-DELIVERY-INFLIGHT-1",
      total: "1000.00",
      cost: "750.00",
      paidAmount: "1000.00",
      status: "PAID",
      deliveryParcelStatus: "ASSIGNED",
      deliveryMoneyStatus: "UNSETTLED",
    });
    const inFlightAllocs = await db()
      .select()
      .from(s.sadaqahInvoiceAllocations)
      .where(eq(s.sadaqahInvoiceAllocations.invoiceId, inFlightInvId));
    expect(inFlightAllocs).toHaveLength(0);

    // فاتورتان تامتا البيع (كل واحدة ربحها 250 => صدقة 12.50 لكل فاتورة، المجموع 25.00)
    const paidInv1 = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-PAID-PCT-1",
      total: "1000.00",
      cost: "750.00",
      paidAmount: "1000.00",
      status: "PAID",
    });
    const paidInv2 = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-PAID-PCT-2",
      total: "1000.00",
      cost: "750.00",
      paidAmount: "1000.00",
      status: "PAID",
    });

    const plBeforeReturn = await getProfitAndLoss({ from: today, to: today });
    const sadLineBefore = plBeforeReturn.current.expenseLines.find(
      (l) => l.key === "SADAQAH",
    );
    expect(sadLineBefore?.amount).toBe("25.00");

    // 3. عودة الفاتورة الأولى في الشهر المفتوح قبل الصرف => تسقط صدقتها فوراً (يعود الرصيد 12.50)
    await withTx(async (tx) => {
      await tx
        .update(s.invoices)
        .set({ status: "RETURNED", returnedTotal: "1000.00" })
        .where(eq(s.invoices.id, paidInv1));
      await syncInvoiceSadaqahInTx(tx, paidInv1, OWNER_ACTOR.userId);
    });

    const plAfterOpenReturn = await getProfitAndLoss({ from: today, to: today });
    const sadLineAfterOpenReturn = plAfterOpenReturn.current.expenseLines.find(
      (l) => l.key === "SADAQAH",
    );
    expect(sadLineAfterOpenReturn?.amount).toBe("12.50");

    const posBeforeDisb = await getFinancialPosition();
    expect(posBeforeDisb.sadaqahPayable).toBe("12.50");

    // 4. تجهيز واعتماد وصرف مسيّر الشهر بمبلغ 12.50 (فصل المهام: المحاسب يجهز مسيّر فرعه، ولا يملك اعتماد مسيّره بنفسه)
    const prepared = await prepareMonthlySadaqahRun(
      { month: currentMonth, branchId: 1 },
      ACCOUNTANT_ACTOR,
    );
    expect(prepared.netPayable).toBe("12.50");

    await expect(
      approveMonthlySadaqahRun({ runId: prepared.runId }, ACCOUNTANT_ACTOR),
    ).rejects.toThrow();

    const benef = await upsertCharityBeneficiary(
      { name: "عوائل متعففة — بغداد", category: "POOR_FAMILIES" },
      OWNER_ACTOR,
    );

    const disb = await disburseMonthlySadaqahRun(
      {
        month: currentMonth,
        runId: prepared.runId,
        branchId: 1,
        beneficiaryId: benef.id,
        amount: "12.50",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "sad-disb-req-1",
      },
      OWNER_ACTOR,
    );
    expect(disb.runStatus).toBe("DISBURSED");
    expect(disb.voucherNumber).toMatch(/^PV-1-/);

    // التحقق من صفر ازدواج المصروف في قائمة الدخل وتصفير التزام الصدقة في الميزانية
    const plAfterDisb = await getProfitAndLoss({ from: today, to: today });
    expect(plAfterDisb.current.totalExpenses).toBe("12.50");
    const posAfterDisb = await getFinancialPosition();
    expect(posAfterDisb.sadaqahPayable).toBe("0.00");

    // 5. عودة الفاتورة الثانية *بعد* صرف مسيّر شهرها => يبقى المسيّر DISBURSED ويُسجّل Carryover 12.50 للشهر التالي!
    await withTx(async (tx) => {
      await tx
        .update(s.invoices)
        .set({ status: "RETURNED", returnedTotal: "1000.00" })
        .where(eq(s.invoices.id, paidInv2));
      await syncInvoiceSadaqahInTx(tx, paidInv2, OWNER_ACTOR.userId);
    });

    const carries = await db().select().from(s.sadaqahCarryovers);
    expect(carries).toHaveLength(1);
    expect(carries[0]?.deltaAmount).toBe("12.50");
    const posAfterCarryover = await getFinancialPosition();
    expect(posAfterCarryover.sadaqahPrepaidAsset).toBe("12.50");

    // فاتورة في الشهر التالي بربح 1000 وصدقة 5% = 50.00 => يُخصم منها 12.50 مرحّل تلقائياً ليصبح الصافي 37.50!
    const nextMonthDate = new Date();
    nextMonthDate.setUTCMonth(nextMonthDate.getUTCMonth() + 1, 5);
    const nextMonth = toDateStr(nextMonthDate).slice(0, 7);

    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-NEXT-MONTH-1",
      total: "4000.00",
      cost: "3000.00",
      paidAmount: "4000.00",
      status: "PAID",
      effectiveDate: nextMonthDate,
    });

    const nextRun = await prepareMonthlySadaqahRun(
      { month: nextMonth },
      OWNER_ACTOR,
    );
    expect(nextRun.grossAllocated).toBe("50.00");
    expect(nextRun.carryoverDeducted).toBe("12.50");
    expect(nextRun.netPayable).toBe("37.50");

    const overview = await getZakatSadaqahOverview({ month: nextMonth });
    expect(overview.sadaqahKpi.openCarryover).toBe("12.50");
  });

  it("computes Annual Zakat with default SELLING_PRICE switchable to WAVG_COST, deducts automatically from Equity (never P&L), and settles installments", async () => {
    await seedTestCompany("ACTIVE");
    const today = toDateStr();

    // بذر مخزون مملوك (100 قطعة × كلفة 50,000 = 5,000,000؛ سعر بيع مفرد 80,000 = 8,000,000)
    // + بضاعة أمانة غير مباعة (تُستثنى شرعاً) + أصل ثابت تشغيلي (عروض قنية تُستثنى شرعاً)
    const [catRes] = await db()
      .insert(s.categories)
      .values({ name: "قرطاسية" });
    const catId = extractInsertId(catRes);

    const [ownedProdRes] = await db().insert(s.products).values({
      name: "ورق طباعة مملوك",
      categoryId: catId,
      isConsignment: false,
      isService: false,
      isBundle: false,
    });
    const ownedProdId = extractInsertId(ownedProdRes);
    const [ownedVarRes] = await db().insert(s.productVariants).values({
      productId: ownedProdId,
      sku: "OWN-A4-V1",
      costPrice: "50000.00",
    });
    const ownedVarId = extractInsertId(ownedVarRes);
    const [ownedUnitRes] = await db().insert(s.productUnits).values({
      variantId: ownedVarId,
      unitName: "كرتون",
      conversionFactor: "1.0000",
      isBaseUnit: true,
    });
    const ownedUnitId = extractInsertId(ownedUnitRes);
    await db().insert(s.productPrices).values({
      productUnitId: ownedUnitId,
      priceTier: "RETAIL",
      price: "80000.00",
    });
    await db().insert(s.branchStock).values({
      branchId: 1,
      variantId: ownedVarId,
      quantity: 100,
    });

    // بضاعة أمانة غير مباعة (50 × 40,000 = 2,000,000 — معفاة شرعاً)
    const [consigProdRes] = await db().insert(s.products).values({
      name: "كتب أمانة",
      categoryId: catId,
      isConsignment: true,
      isService: false,
      isBundle: false,
    });
    const [consigVarRes] = await db().insert(s.productVariants).values({
      productId: extractInsertId(consigProdRes),
      sku: "CON-BK-V1",
      costPrice: "40000.00",
    });
    await db().insert(s.branchStock).values({
      branchId: 1,
      variantId: extractInsertId(consigVarRes),
      quantity: 50,
    });

    // أصل ثابت تشغيلي (ماكينة طباعة بـ 10,000,000 — معفاة شرعاً كعروض قنية)
    await db().insert(s.fixedAssets).values({
      branchId: 1,
      code: "FA-PRINT-1",
      name: "ماكينة طباعة رقمية",
      category: "printing",
      purchaseDate: today,
      purchaseValue: "10000000.00",
      salvageValue: "0.00",
      usefulLifeYears: 5,
      accumulatedDepreciation: "0.00",
      status: "active",
      isActive: true,
    });

    // 1. معاينة افتراضية بسعر البيع السائد (20,000,000 نقد خزينة + 8,000,000 مخزون بسعر البيع = 28,000,000)
    const previewSelling = await previewZakatWorksheet({
      asOfDate: today,
      calendarType: "HIJRI",
      goldPrice24kIqd: "100000.00", // النصاب = 8,500,000 د.ع
    });
    expect(previewSelling.calculation.inventoryValuationMode).toBe(
      "SELLING_PRICE",
    );
    expect(previewSelling.calculation.selectedInventoryValue).toBe(
      "8000000.00",
    );
    expect(previewSelling.calculation.alternativeInventoryValue).toBe(
      "5000000.00",
    );
    expect(previewSelling.snapshot.exemptFixedAssetsNbv).toBe("10000000.00");
    expect(previewSelling.snapshot.exemptUnsoldConsignmentValue).toBe(
      "2000000.00",
    );
    expect(previewSelling.calculation.netZakatableBase).toBe("28000000.00");
    expect(previewSelling.calculation.isAboveNisab).toBe(true);
    expect(previewSelling.calculation.zakatDueAmount).toBe("700000.00"); // 2.5% of 28,000,000

    // 2. حفظ المسودة ثم التبديل قبل الاعتماد إلى WAVG_COST (20,000,000 + 5,000,000 = 25,000,000 => زكاة 625,000)
    const savedDraft = await saveZakatAssessmentDraft(
      {
        label: "شهادة زكاة الحول الأول",
        asOfDate: today,
        calendarType: "HIJRI",
        inventoryValuationMode: "SELLING_PRICE",
        equitySourceRole: "RETAINED_EARNINGS",
        goldPrice24kIqd: "100000.00",
      },
      OWNER_ACTOR,
    );
    expect(savedDraft.calculation.zakatDueAmount).toBe("700000.00");

    const switchedDraft = await saveZakatAssessmentDraft(
      {
        id: savedDraft.id,
        label: "شهادة زكاة الحول الأول",
        asOfDate: today,
        calendarType: "HIJRI",
        inventoryValuationMode: "WAVG_COST",
        equitySourceRole: "RETAINED_EARNINGS",
        goldPrice24kIqd: "100000.00",
      },
      OWNER_ACTOR,
    );
    expect(switchedDraft.calculation.zakatDueAmount).toBe("625000.00");

    // 3. الاعتماد النهائي: خصم تلقائي من حقوق الملكية (صفر أثر على قائمة الدخل P&L!)
    const posBeforeZakat = await getFinancialPosition({ verify: false });
    const plBeforeZakat = await getProfitAndLoss({ from: today, to: today });

    const approved = await approveZakatAssessment(
      { id: savedDraft.id },
      OWNER_ACTOR,
    );
    expect(approved.status).toBe("APPROVED");
    expect(approved.accrualEntryId).toBeGreaterThan(0);

    const plAfterZakat = await getProfitAndLoss({ from: today, to: today });
    expect(plAfterZakat.current.netProfit).toBe(
      plBeforeZakat.current.netProfit,
    );
    expect(plAfterZakat.current.totalExpenses).toBe(
      plBeforeZakat.current.totalExpenses,
    );

    const posAfterZakat = await getFinancialPosition({ verify: false });
    expect(posAfterZakat.zakatPayable).toBe("625000.00");
    expect(
      toDbMoney(money(posBeforeZakat.equity).minus(money(posAfterZakat.equity))),
    ).toBe("625000.00");

    // 4. سداد الزكاة على دفعتين (400,000 ثم 225,000) والتحقق من انخفاض المخصص لصفر دون المساس بالربح أو تكرار الخصم من حقوق الملكية
    const disb1 = await disburseZakatAssessment(
      {
        assessmentId: savedDraft.id,
        branchId: 1,
        beneficiaryName: "صندوق الزكاة — الدفعة الأولى",
        amount: "400000.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "zakat-disb-1",
      },
      OWNER_ACTOR,
    );
    expect(disb1.status).toBe("PARTIALLY_PAID");
    expect(disb1.remainingUnpaid).toBe("225000.00");

    const posMidZakat = await getFinancialPosition({ verify: false });
    const posMidZakatBr1 = await getFinancialPosition({
      branchId: 1,
      verify: false,
    });
    expect(posMidZakat.zakatPayable).toBe("225000.00");
    expect(posMidZakat.equity).toBe(posAfterZakat.equity);
    expect(posMidZakatBr1.zakatPayable).toBe("0.00");
    expect(posMidZakatBr1.dueFromBranches).toBe("400000.00");

    const disb2 = await disburseZakatAssessment(
      {
        assessmentId: savedDraft.id,
        branchId: 1,
        beneficiaryName: "صندوق الزكاة — الدفعة الختامية",
        amount: "225000.00",
        paymentMethod: "TRANSFER",
        referenceNumber: "BNK-ZK-9981",
        clientRequestId: "zakat-disb-2",
      },
      OWNER_ACTOR,
    );
    expect(disb2.status).toBe("PAID");
    expect(disb2.remainingUnpaid).toBe("0.00");

    const posFinal = await getFinancialPosition({ verify: false });
    const posFinalBr1 = await getFinancialPosition({
      branchId: 1,
      verify: false,
    });
    expect(posFinal.zakatPayable).toBe("0.00");
    expect(posFinal.dueFromBranches).toBe("0.00");
    expect(posFinalBr1.zakatPayable).toBe("0.00");
    expect(posFinalBr1.dueFromBranches).toBe("625000.00");
    expect(posFinal.equity).toBe(posAfterZakat.equity);
  });

  it("protects profit when invoice carries GIFT_OUT cost and preserves accrued pool when rule is paused", async () => {
    await seedTestCompany("OFF");
    const today = toDateStr();

    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "250.00",
      },
      OWNER_ACTOR,
    );

    // فاتورة صافيها 1000 وكلفتها المباشرة 700 (هامش بيع 300) ولكن عليها هدية ترويجية GIFT_OUT كلفتها 100
    // => صافي الربح الحقيقي = 200 <= 250 => صمام حماية الربح يعفيها تماماً (0.00)!
    const giftProtectedInvId = await withTx(async (tx) => {
      const now = new Date();
      const [res] = await tx.insert(s.invoices).values({
        invoiceNumber: "INV-GIFT-GUARD-1",
        sourceType: "POS",
        branchId: 1,
        subtotal: "1000.00",
        total: "1000.00",
        costTotal: "700.00",
        paidAmount: "1000.00",
        returnedTotal: "0.00",
        status: "PAID",
        invoiceDate: now,
        paymentDate: now,
        paymentMethod: "CASH",
      });
      const invoiceId = extractInsertId(res);
      await postEntry(tx, {
        entryType: "SALE",
        branchId: 1,
        invoiceId,
        revenue: money("1000.00"),
        cost: money("700.00"),
        profit: money("300.00"),
        amount: money("1000.00"),
        entryDate: now,
        dedupeKey: `SALE:${invoiceId}`,
        postingIntent: createPostingIntent(
          "SALE_INVENTORY",
          "SALE",
          [
            debitLine("AR", money("1000.00")),
            creditLine("SALES_STATIONERY", money("1000.00")),
            debitLine("COGS", money("700.00")),
            creditLine("INVENTORY", money("700.00")),
          ],
          {
            roleDebits: { AR: money("1000.00"), COGS: money("700.00") },
            roleCredits: {
              SALES_STATIONERY: money("1000.00"),
              INVENTORY: money("700.00"),
            },
          },
        ),
      });
      await postEntry(tx, {
        entryType: "GIFT_OUT",
        branchId: 1,
        invoiceId,
        revenue: money(0),
        cost: money("100.00"),
        profit: money("-100.00"),
        amount: money("100.00"),
        entryDate: now,
        dedupeKey: `GIFT:INV:${invoiceId}`,
        postingIntent: createPostingIntent(
          "GIFT_OUT_PROMO",
          "GIFT_OUT",
          [
            debitLine("GIFTS_PROMO", money("100.00")),
            creditLine("INVENTORY", money("100.00")),
          ],
          {
            roleDebits: { GIFTS_PROMO: money("100.00") },
            roleCredits: { INVENTORY: money("100.00") },
          },
        ),
      });
      await syncInvoiceSadaqahInTx(tx, invoiceId, OWNER_ACTOR.userId);
      return invoiceId;
    });

    const [giftAlloc] = await db()
      .select()
      .from(s.sadaqahInvoiceAllocations)
      .where(eq(s.sadaqahInvoiceAllocations.invoiceId, giftProtectedInvId));
    expect(giftAlloc?.realizedProfit).toBe("200.00");
    expect(giftAlloc?.status).toBe("PROTECTED_ZERO");
    expect(giftAlloc?.allocatedAmount).toBe("0.00");

    // فاتورة رابحة أخرى (هامش 400 > 250) تستحق 250.00، ثم نوقف القاعدة => يبقى الصندوق المتجمع 250.00 مصوناً!
    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-PROFIT-400",
      total: "1000.00",
      cost: "600.00",
      paidAmount: "1000.00",
      status: "PAID",
    });
    expect((await getFinancialPosition()).sadaqahPayable).toBe("250.00");

    await upsertSadaqahRule(
      {
        isActive: false,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "250.00",
        retroactiveCurrentMonth: true,
      },
      OWNER_ACTOR,
    );
    const runAfterPause = await prepareMonthlySadaqahRun(
      { month: today.slice(0, 7) },
      OWNER_ACTOR,
    );
    expect(runAfterPause.netPayable).toBe("250.00");
    expect((await getFinancialPosition()).sadaqahPayable).toBe("250.00");
  });

  it("starts officially from 2026-11 (blocks earlier months and auto-includes all completed 2026-11 sales for end-of-month disbursement)", async () => {
    await seedTestCompany("OFF");

    // فاتورة في تشرين الأول 2026-10 (قبل بدء المنظومة) + فاتورة في بداية تشرين الثاني 2026-11-05 (قبل تفعيل القاعدة)
    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-OCT-2026-OLD",
      total: "100000.00",
      cost: "60000.00",
      paidAmount: "100000.00",
      status: "PAID",
      effectiveDate: new Date("2026-10-15T10:00:00Z"),
    });
    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-NOV-2026-EARLY",
      total: "100000.00",
      cost: "60000.00",
      paidAmount: "100000.00",
      status: "PAID",
      effectiveDate: new Date("2026-11-05T10:00:00Z"),
    });

    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "PROFIT_PERCENTAGE",
        minInvoiceAmount: "50000.00",
        ratePercent: "5.00",
        fixedAmount: "0.00",
      },
      OWNER_ACTOR,
    );

    // رفض إنشاء مسيّر لشهر 2026-10 السابق لبدء المنظومة
    await expect(
      prepareMonthlySadaqahRun({ month: "2026-10" }, OWNER_ACTOR),
    ).rejects.toThrow();

    // قراءة نظرة شهر 2026-11 تلتقط تلقائياً فاتورة 2026-11-05 (ربح 40,000 × 5% = 2,000 د.ع) وتحدد موعد الصرف 2026-11-30
    const novOverview = await getZakatSadaqahOverview({ month: "2026-11" });
    expect(novOverview.effectiveStartMonth).toBe("2026-11");
    expect(novOverview.disbursementDueDate).toBe("2026-11-30");
    expect(novOverview.sadaqahKpi.monthNetPayable).toBe("2000.00");
    expect(novOverview.sadaqahKpi.qualifiedInvoicesCount).toBe(1);
  });

  it("enforces branch rule/overview isolation, historical Zakat cutoff, late credit collection roll-forward, multi-run carryover preservation, and approved-run revalidation before payment", async () => {
    await seedTestCompany("ACTIVE");
    await db().insert(s.branches).values({
      id: 2,
      name: "فرع الكرخ",
      code: "KRK",
      type: "SALES",
    });

    // 1) عزل قواعد الفروع: حفظ قاعدة للفرع 2 لا يمسح القاعدة العامة للشركة
    const companyRule = await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "100.00",
        branchScopeId: null,
      },
      OWNER_ACTOR,
    );
    const branch2Rule = await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "40.00",
        branchScopeId: 2,
      },
      { userId: 2, role: "manager", branchId: 2, isOwner: false },
    );
    expect(branch2Rule.id).not.toBe(companyRule.id);

    const [storedCompanyRule] = await db()
      .select()
      .from(s.sadaqahRules)
      .where(eq(s.sadaqahRules.id, companyRule.id));
    expect(storedCompanyRule?.branchScopeId).toBeNull();
    expect(storedCompanyRule?.fixedAmount).toBe("100.00");

    // 2) رفض التواريخ التاريخية في الالتقاط الفوري للزكاة + شمول LOAN_RECEIVABLE وGRNI غير المفوترة وعزل نظرة الفروع
    await expect(
      previewZakatWorksheet({
        asOfDate: "2020-01-01",
        calendarType: "HIJRI",
        goldPrice24kIqd: "100000.00",
      }),
    ).rejects.toThrow();

    await db().insert(s.fixedAssets).values({
      id: 1,
      code: "AST-ZK-1",
      name: "حاسوب محاسبة",
      category: "computers",
      branchId: 1,
      purchaseDate: "2026-11-01",
      purchaseValue: "25000.00",
      usefulLifeYears: 5,
    });
    await db().insert(s.accrualObligations).values({
      kind: "ASSET_ACQUISITION_CASH",
      branchId: 1,
      assetId: 1,
      sourceKey: "ASSET:ACQ:HIST:1",
      recognizedAmount: "25000.00",
      status: "ACCRUED_UNPAID",
      beneficiaryType: "OTHER",
      beneficiaryName: "مورد أجهزة",
      evidenceReference: "EV-HIST-1",
      clientRequestId: "req-hist-zakat-1",
      sourceHash: "f".repeat(64),
      recognizedBy: 1,
      recognizedAt: new Date(),
    });

    // قرض حسن قابل للتحصيل (LOAN_RECEIVABLE = 500,000) + استلام بضاعة غير مفوترة (GRNI = 150,000)
    await withTx(async (tx) => {
      const loanSrc = {
        roleDebits: { LOAN_RECEIVABLE: money("500000.00") },
        roleCredits: { TREASURY_CASH: money("500000.00") },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId: 1,
        amount: money("500000.00"),
        createdBy: 1,
        dedupeKey: "LOAN:TEST:1",
        postingIntent: createPostingIntent(
          "PAYMENT_OUT_CATEGORY",
          "PAYMENT_OUT",
          [
            debitLine("LOAN_RECEIVABLE", money("500000.00")),
            creditLine("TREASURY_CASH", money("500000.00")),
          ],
          loanSrc,
        ),
        postingSourceComponents: loanSrc,
      });
      const grniSrc = {
        roleDebits: { INVENTORY: money("150000.00") },
        roleCredits: { GRNI: money("150000.00") },
      };
      await postEntry(tx, {
        entryType: "ADJUST",
        branchId: 1,
        amount: money("150000.00"),
        cost: money("150000.00"),
        createdBy: 1,
        dedupeKey: "GRNI:RECEIPT:1",
        postingIntent: createPostingIntent(
          "PURCHASE_GRNI_RECEIPT",
          "ADJUST",
          [
            debitLine("INVENTORY", money("150000.00")),
            creditLine("GRNI", money("150000.00")),
          ],
          grniSrc,
        ),
        postingSourceComponents: grniSrc,
      });
    });

    const livePreview = await previewZakatWorksheet({
      calendarType: "HIJRI",
      goldPrice24kIqd: "100000.00",
    });
    expect(livePreview.snapshot.accruedUnpaidExpenses).toBe("25000.00");
    expect(livePreview.snapshot.goodLoansReceivable).toBe("500000.00");
    expect(livePreview.snapshot.supplierApAndGrni).toBe("150000.00");

    await saveZakatAssessmentDraft(
      {
        label: "شهادة زكاة سرية للشركة",
        calendarType: "HIJRI",
        inventoryValuationMode: "SELLING_PRICE",
        equitySourceRole: "RETAINED_EARNINGS",
        goldPrice24kIqd: "100000.00",
      },
      OWNER_ACTOR,
    );
    const scopedOverview = await getZakatSadaqahOverview({
      month: "2026-11",
      branchId: 2,
      includeCompanyZakat: false,
    });
    expect(scopedOverview.zakatKpi.latestAssessmentId).toBeNull();
    expect(scopedOverview.zakatKpi.latestAssessmentNumber).toBeNull();
    expect(scopedOverview.zakatKpi.zakatDueAmount).toBe("0.00");

    // 3) فاتورة آجلة في 2026-11 تُحصّل في 2026-12 بعد صرف مسيّر 2026-11 + اختبار Carryover مقسوم عبر مسيّرين
    const novPaidInv = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-NOV-CARRY-SRC",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      effectiveDate: new Date("2026-11-10T10:00:00Z"),
    });
    const novCreditInv = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-NOV-CREDIT-LATE",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "0.00",
      status: "PENDING",
      effectiveDate: new Date("2026-11-20T10:00:00Z"),
    });

    const novRun = await prepareMonthlySadaqahRun(
      { month: "2026-11" },
      ACCOUNTANT_ACTOR,
    );
    expect(novRun.netPayable).toBe("100.00");
    await approveMonthlySadaqahRun({ runId: novRun.runId }, OWNER_ACTOR);
    // مدير فرع 2 لا يستطيع قراءة أو إعادة اعتماد مسيّر الشركة المعتمد خارج نطاقه
    await expect(
      approveMonthlySadaqahRun(
        { runId: novRun.runId },
        { userId: 2, role: "manager", branchId: 2, isOwner: false },
      ),
    ).rejects.toThrow();
    await disburseMonthlySadaqahRun(
      {
        month: "2026-11",
        runId: novRun.runId,
        branchId: 1,
        beneficiaryName: "مصرف خيري معتمد",
        amount: "100.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "disb-nov-2026-1",
      },
      OWNER_ACTOR,
    );

    // عودة فاتورة 2026-11 بعد الصرف تولّد Carryover بقيمة 100.00 د.ع
    await withTx(async (tx) => {
      await tx
        .update(s.invoices)
        .set({ status: "RETURNED", returnedTotal: "2000.00" })
        .where(eq(s.invoices.id, novPaidInv));
      await syncInvoiceSadaqahInTx(tx, novPaidInv, OWNER_ACTOR.userId, {
        effectiveDate: new Date("2026-12-01T10:00:00Z"),
      });
    });

    // سداد الفاتورة الآجلة في 2026-12 (فرع 2، قاعدة 40.00 د.ع لتمثيل استهلاك جزئي 40 من أصل 100 Carryover!)
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "40.00",
        branchScopeId: null,
      },
      OWNER_ACTOR,
    );
    await withTx(async (tx) => {
      const decPayDate = new Date("2026-12-05T12:00:00Z");
      await tx
        .update(s.invoices)
        .set({
          status: "PAID",
          paidAmount: "2000.00",
          paymentDate: decPayDate,
        })
        .where(eq(s.invoices.id, novCreditInv));
      await syncInvoiceSadaqahInTx(tx, novCreditInv, OWNER_ACTOR.userId);
    });

    const [lateCreditAlloc] = await db()
      .select()
      .from(s.sadaqahInvoiceAllocations)
      .where(eq(s.sadaqahInvoiceAllocations.invoiceId, novCreditInv));
    expect(lateCreditAlloc?.accrualMonth).toBe("2026-12");
    expect(lateCreditAlloc?.allocatedAmount).toBe("40.00");

    // مسيّر 2026-12 يستهلك 40.00 من الـ 100.00 Carryover ويُغلق بصافي 0.00، ويبقى 60.00 لـ 2027-01
    const decRun = await prepareMonthlySadaqahRun(
      { month: "2026-12" },
      ACCOUNTANT_ACTOR,
    );
    expect(decRun.grossAllocated).toBe("40.00");
    expect(decRun.carryoverDeducted).toBe("40.00");
    expect(decRun.netPayable).toBe("0.00");
    expect(decRun.remainingCarryoverOut).toBe("60.00");
    await approveMonthlySadaqahRun({ runId: decRun.runId }, OWNER_ACTOR);

    // 4) مسيّر 2027-01 بقيمة 100.00 د.ع يخصم المتبقي 60.00 فقط -> صافي 40.00، وعند إعادة التجهيز قبل الدفع يحافظ على الـ 40 المستهلكة سابقاً!
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "100.00",
        branchScopeId: null,
      },
      OWNER_ACTOR,
    );
    const janInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-JAN-2027-1",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      effectiveDate: new Date("2027-01-10T10:00:00Z"),
    });

    const janRun1 = await prepareMonthlySadaqahRun(
      { month: "2027-01" },
      ACCOUNTANT_ACTOR,
    );
    expect(janRun1.grossAllocated).toBe("100.00");
    expect(janRun1.carryoverDeducted).toBe("60.00");
    expect(janRun1.netPayable).toBe("40.00");

    await approveMonthlySadaqahRun({ runId: janRun1.runId }, OWNER_ACTOR);

    // تحديث مسيّر 2027-01 قبل الدفع يجب ألا يخصم الـ 100 كاملة مرة ثانية، بل يحفظ صافي 40.00 د.ع!
    const janRunRefreshed = await prepareMonthlySadaqahRun(
      { month: "2027-01" },
      ACCOUNTANT_ACTOR,
    );
    expect(janRunRefreshed.carryoverDeducted).toBe("60.00");
    expect(janRunRefreshed.netPayable).toBe("40.00");

    // 5) إعادة اعتماد مسيّر 2027-01، ثم إرجاع الفاتورة قبل الصرف => يجب أن يرفض disburseMonthlySadaqahRun الصرف على مبلغ قديم!
    await approveMonthlySadaqahRun(
      { runId: janRunRefreshed.runId },
      OWNER_ACTOR,
    );
    await withTx(async (tx) => {
      await tx
        .update(s.invoices)
        .set({ status: "RETURNED", returnedTotal: "2000.00" })
        .where(eq(s.invoices.id, janInvId));
      await syncInvoiceSadaqahInTx(tx, janInvId, OWNER_ACTOR.userId, {
        effectiveDate: new Date("2027-01-20T10:00:00Z"),
      });
    });

    await expect(
      disburseMonthlySadaqahRun(
        {
          month: "2027-01",
          runId: janRunRefreshed.runId,
          branchId: 1,
          beneficiaryName: "مصرف خيري معتمد",
          amount: "40.00",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          clientRequestId: "disb-jan-2027-stale-blocked",
        },
        OWNER_ACTOR,
      ),
    ).rejects.toThrow();
  });

  it("blocks enabling Sadaqah on an unmapped legacy ACTIVE statutory profile and upgrades cleanly to v2 without mutating v1", async () => {
    await seedTestCompany("ACTIVE");

    // محاكاة منشأة قائمة قبل هجرة 0436: اعتماد الإصدار v1 قبل وجود حسابات الزكاة والصدقة الثلاثة في الدليل
    const legacyCodes = new Set(["2685", "2692", "5690"]);
    const savedCharityAccounts = await db()
      .select()
      .from(s.accounts)
      .where(eq(s.accounts.isActive, true));
    const charityAccountsOnly = savedCharityAccounts.filter((a) =>
      legacyCodes.has(a.code),
    );
    for (const acc of charityAccountsOnly) {
      await db()
        .update(s.accounts)
        .set({ isActive: false })
        .where(eq(s.accounts.id, acc.id));
    }

    const v1ProfileId = await withTx(async (tx) => {
      const seeded = await seedIraqiUnifiedProfile(tx, OWNER_ACTOR.userId);
      // إزالة الحسابات النظامية الثلاثة 2685/2692/381 لمحاكاة إصدار v1 قديم قبل الترقية
      for (const stCode of ["2685", "2692", "381"]) {
        await tx
          .delete(s.statutoryAccounts)
          .where(eq(s.statutoryAccounts.code, stCode));
      }
      await approveStatutoryProfile(
        tx,
        {
          profileId: seeded.profileId,
          accountantName: "مراقب الحسابات المعتمد",
          approvalReference: "LEGACY-UAS-V1",
        },
        OWNER_ACTOR.userId,
      );
      return seeded.profileId;
    });

    // تفعيل الحسابات التشغيلية الثلاثة كما تفعل هجرة 0436 على المنشأة القائمة
    for (const acc of charityAccountsOnly) {
      await db()
        .update(s.accounts)
        .set({ isActive: true })
        .where(eq(s.accounts.id, acc.id));
    }

    // بوابة الجاهزية ترفض تفعيل الصدقة قبل ترقية ربط الدليل النظامي لمنع فشل الفواتير اللاحقة
    await expect(
      upsertSadaqahRule(
        {
          isActive: true,
          mode: "FIXED_AMOUNT",
          minInvoiceAmount: "500.00",
          ratePercent: "0.00",
          fixedAmount: "50.00",
        },
        OWNER_ACTOR,
      ),
    ).rejects.toThrow();

    // ترقية الدليل النظامي تنشئ الإصدار v2 وتعتمد الربط الكامل مع بقاء بصمة v1 المتقاعد سليمة 100%
    const upgraded = await withTx((tx) =>
      upgradeIraqiUnifiedProfile(tx, OWNER_ACTOR.userId, {
        accountantName: "مراقب الحسابات المعتمد",
        approvalReference: "UPGRADE-UAS-V2-0436",
      }),
    );
    expect(upgraded.version).toBe(2);
    expect(upgraded.status).toBe("ACTIVE");
    expect(upgraded.upgraded).toBe(true);

    const verifiedBoth = await getVerifiedStatutoryProfileDetails(db(), [
      v1ProfileId,
      upgraded.profileId,
    ]);
    expect(verifiedBoth).toHaveLength(2);
    expect((await getStatutoryActivationReadiness()).ok).toBe(true);

    // بعد الترقية يعمل تفعيل الصدقة وترحيل المبيعات بسلاسة تامة
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "50.00",
      },
      OWNER_ACTOR,
    );
    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-POST-UPGRADE-OK",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      effectiveDate: new Date("2026-11-25T10:00:00Z"),
    });
    expect((await getFinancialPosition()).sadaqahPayable).toBe("50.00");
  });

  it("re-accrues Sadaqah after payment reversal and carries OFF-mode charity liabilities into SHADOW_OPENING", async () => {
    const { previewShadowOpening } = await import("../accounting/shadowOpening");

    // استحقاق صدقة وزكاة في وضع OFF ثم التحقق من حمل أرصدة 2685 و2692 في SHADOW_OPENING دون انحراف
    await seedTestCompany("OFF");
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "250.00",
      },
      OWNER_ACTOR,
    );

    // 1) فاتورة مسددة -> إلغاء تحصيلها (PENDING / NOT_COMPLETED) -> إعادة سدادها بنفـس المبالغ تعيد الاستحقاق 250.00!
    const bounceInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-PAY-REVERSAL-REACCRUE",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
    });
    expect((await getFinancialPosition()).sadaqahPayable).toBe("250.00");

    await withTx(async (tx) => {
      await tx
        .update(s.invoices)
        .set({ status: "PENDING", paidAmount: "0.00", paymentDate: null })
        .where(eq(s.invoices.id, bounceInvId));
      await syncInvoiceSadaqahInTx(tx, bounceInvId, OWNER_ACTOR.userId);
    });
    expect((await getFinancialPosition()).sadaqahPayable).toBe("0.00");

    await withTx(async (tx) => {
      await tx
        .update(s.invoices)
        .set({
          status: "PAID",
          paidAmount: "2000.00",
          paymentDate: new Date(),
        })
        .where(eq(s.invoices.id, bounceInvId));
      await syncInvoiceSadaqahInTx(tx, bounceInvId, OWNER_ACTOR.userId);
    });
    expect((await getFinancialPosition()).sadaqahPayable).toBe("250.00");

    // اعتماد شهادة زكاة في وضع OFF والانتقال للمعاينة الافتتاحية SHADOW_OPENING
    const offZakatDraft = await saveZakatAssessmentDraft(
      {
        label: "زكاة وضع OFF للقطع الافتتاحي",
        calendarType: "HIJRI",
        inventoryValuationMode: "SELLING_PRICE",
        equitySourceRole: "RETAINED_EARNINGS",
        goldPrice24kIqd: "100000.00",
      },
      ACCOUNTANT_ACTOR,
    );
    await approveZakatAssessment(
      { id: offZakatDraft.id },
      OWNER_ACTOR,
    );
    const offFinPos = await getFinancialPosition();
    expect(Number(offFinPos.zakatPayable)).toBeGreaterThan(0);

    const openingPreview = await previewShadowOpening({ cycleId: "cutover-0436" });
    const sadaqahOpeningLine = openingPreview.lines.find(
      (l) => l.role === "SADAQAH_PAYABLE" && l.branchId === 1,
    );
    const zakatOpeningLine = openingPreview.lines.find(
      (l) => l.role === "ZAKAT_PAYABLE" && l.branchId === null,
    );
    expect(sadaqahOpeningLine?.credit).toBe("250.00");
    expect(zakatOpeningLine?.credit).toBe(offFinPos.zakatPayable);
  });

  it("enforces post-disbursement fixed-amount profit guard, LOAN_PAYABLE Zakat deduction, and interbranch company-run settlement", async () => {
    const { reconcileDoubleEntryOperational } = await import(
      "../accounting/doubleEntryOperationalReconcile"
    );

    await seedTestCompany("ACTIVE");
    await db().insert(s.branches).values({
      id: 2,
      name: "فرع المنصور",
      code: "MNS",
      type: "SALES",
    });

    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "250.00",
      },
      OWNER_ACTOR,
    );

    // فاتورة في الفرع 2 (مبيعات 2000، كلفة 1000، ربح 1000 > 250 => صدقة ثابتة 250.00 د.ع على الفرع 2)
    const branch2InvId = await withTx(async (tx) => {
      const eff = new Date("2026-11-12T10:00:00Z");
      const [res] = await tx.insert(s.invoices).values({
        invoiceNumber: "INV-BR2-FIXED-GUARD",
        sourceType: "POS",
        branchId: 2,
        subtotal: "2000.00",
        total: "2000.00",
        costTotal: "1000.00",
        paidAmount: "2000.00",
        returnedTotal: "0.00",
        status: "PAID",
        invoiceDate: eff,
        paymentDate: eff,
        paymentMethod: "CASH",
      });
      const invId = extractInsertId(res);
      const src = {
        roleDebits: { AR: money("2000.00"), COGS: money("1000.00") },
        roleCredits: {
          SALES_STATIONERY: money("2000.00"),
          INVENTORY: money("1000.00"),
        },
      };
      await postEntry(tx, {
        entryType: "SALE",
        branchId: 2,
        invoiceId: invId,
        revenue: money("2000.00"),
        cost: money("1000.00"),
        profit: money("1000.00"),
        amount: money("2000.00"),
        entryDate: eff,
        dedupeKey: `SALE:${invId}`,
        postingIntent: createPostingIntent(
          "SALE_INVENTORY",
          "SALE",
          [
            debitLine("AR", money("2000.00")),
            creditLine("SALES_STATIONERY", money("2000.00")),
            debitLine("COGS", money("1000.00")),
            creditLine("INVENTORY", money("1000.00")),
          ],
          src,
        ),
        postingSourceComponents: src,
      });
      await syncInvoiceSadaqahInTx(tx, invId, OWNER_ACTOR.userId, {
        effectiveDate: eff,
      });
      return invId;
    });

    expect((await getFinancialPosition({ branchId: 2 })).sadaqahPayable).toBe(
      "250.00",
    );

    // صرف مسيّر الشركة الموحّد (250.00 د.ع) من خزينة الفرع 1 يصفّر التزام الفرع 2 عبر جاري الفروع ولا ينشئ أصل صدقة وهمي في الفرع 1!
    const novCoRun = await prepareMonthlySadaqahRun(
      { month: "2026-11" },
      ACCOUNTANT_ACTOR,
    );
    await approveMonthlySadaqahRun({ runId: novCoRun.runId }, OWNER_ACTOR);
    await disburseMonthlySadaqahRun(
      {
        month: "2026-11",
        runId: novCoRun.runId,
        branchId: 1,
        beneficiaryName: "مصرف خيري معتمد",
        amount: "250.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "disb-interbranch-co-run-1",
      },
      OWNER_ACTOR,
    );

    const posBr1 = await getFinancialPosition({ branchId: 1 });
    const posBr2 = await getFinancialPosition({ branchId: 2 });
    const posCo = await getFinancialPosition();
    expect(posBr1.sadaqahPayable).toBe("0.00");
    expect(posBr1.sadaqahPrepaidAsset).toBe("0.00");
    expect(posBr1.dueFromBranches).toBe("250.00");
    expect(posBr2.sadaqahPayable).toBe("0.00");
    expect(posBr2.dueToBranches).toBe("250.00");
    expect(posCo.sadaqahPayable).toBe("0.00");
    expect(posCo.dueFromBranches).toBe("0.00");
    expect(posCo.dueToBranches).toBe("0.00");

    const ovBr2 = await getZakatSadaqahOverview({
      month: "2026-11",
      branchId: 2,
      includeCompanyZakat: false,
    });
    expect(ovBr2.sadaqahKpi.totalUnpaidPoolAllMonths).toBe("0.00");

    // مرتجع جزئي (1400 مبيعات، 600 كلفة => ربح المرتجع -800) يبقي صافي الفاتورة 600 (>= 500) ويخفض الربح إلى 200 (<= 250) بعد الصرف
    // => صمام حماية الربح التاريخي (PROTECTED_ZERO) يسقط الاستحقاق إلى 0.00 بالكامل ويولّد ترحيلاً كاملاً 250.00 د.ع!
    await withTx(async (tx) => {
      const retDate = new Date("2026-11-28T12:00:00Z");
      await tx
        .update(s.invoices)
        .set({ returnedTotal: "1400.00" })
        .where(eq(s.invoices.id, branch2InvId));
      const retSrc = {
        roleDebits: {
          SALES_STATIONERY: money("1400.00"),
          INVENTORY: money("600.00"),
        },
        roleCredits: { AR: money("1400.00"), COGS: money("600.00") },
      };
      await postEntry(tx, {
        entryType: "RETURN",
        branchId: 2,
        invoiceId: branch2InvId,
        revenue: money("-1400.00"),
        cost: money("-600.00"),
        profit: money("-800.00"),
        amount: money("-1400.00"),
        entryDate: retDate,
        dedupeKey: `RET:BR2:${branch2InvId}:1`,
        postingIntent: createPostingIntent(
          "RETURN_SALE_INVENTORY",
          "RETURN",
          [
            debitLine("SALES_STATIONERY", money("1400.00")),
            creditLine("AR", money("1400.00")),
            debitLine("INVENTORY", money("600.00")),
            creditLine("COGS", money("600.00")),
          ],
          retSrc,
        ),
        postingSourceComponents: retSrc,
      });
      await syncInvoiceSadaqahInTx(tx, branch2InvId, OWNER_ACTOR.userId, {
        effectiveDate: retDate,
      });
    });

    const [updatedBr2Alloc] = await db()
      .select()
      .from(s.sadaqahInvoiceAllocations)
      .where(eq(s.sadaqahInvoiceAllocations.invoiceId, branch2InvId));
    expect(updatedBr2Alloc?.allocatedAmount).toBe("0.00");
    expect(updatedBr2Alloc?.status).toBe("PROTECTED_ZERO");

    const carries = await db().select().from(s.sadaqahCarryovers);
    expect(carries).toHaveLength(1);
    expect(carries[0]?.deltaAmount).toBe("250.00");

    // التحقق من عدم الأثر الرجعي عند تعديل نسبة القاعدة (10% -> 20% دون أثر رجعي) ثم حدوث مرتجع جزئي في شهر مفتوح،
    // وكذلك سقوط الاستحقاق عند مرتجع سلعة بسعر الكلفة يخفض صافي المبيعات دون العتبة رغم ثبات الربح!
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "PROFIT_PERCENTAGE",
        minInvoiceAmount: "1000.00",
        ratePercent: "10.00",
        fixedAmount: "0.00",
        retroactiveCurrentMonth: false,
      },
      OWNER_ACTOR,
    );
    const openHistInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-OPEN-HIST-RATE-10",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      effectiveDate: new Date("2026-12-05T10:00:00Z"),
    });
    const zeroMarginThrInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-ZERO-MARGIN-RET-THR",
      total: "1100.00",
      cost: "500.00",
      paidAmount: "1100.00",
      status: "PAID",
      effectiveDate: new Date("2026-12-06T10:00:00Z"),
    });

    // رفع النسبة إلى 20% بدون أثر رجعي، ثم مرتجع جزئي يخفض ربح فاتورة الـ 10% من 1000 إلى 900 => تظل 90.00 (10%) وليس 180.00 (20%)!
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "PROFIT_PERCENTAGE",
        minInvoiceAmount: "1000.00",
        ratePercent: "20.00",
        fixedAmount: "0.00",
        retroactiveCurrentMonth: false,
      },
      OWNER_ACTOR,
    );
    await withTx(async (tx) => {
      const retDate = new Date("2026-12-10T12:00:00Z");
      await tx
        .update(s.invoices)
        .set({ returnedTotal: "200.00" })
        .where(eq(s.invoices.id, openHistInvId));
      const retSrc = {
        roleDebits: {
          SALES_STATIONERY: money("200.00"),
          INVENTORY: money("100.00"),
        },
        roleCredits: { AR: money("200.00"), COGS: money("100.00") },
      };
      await postEntry(tx, {
        entryType: "RETURN",
        branchId: 1,
        invoiceId: openHistInvId,
        revenue: money("-200.00"),
        cost: money("-100.00"),
        profit: money("-100.00"),
        amount: money("-200.00"),
        entryDate: retDate,
        dedupeKey: `RET:HIST:${openHistInvId}:1`,
        postingIntent: createPostingIntent(
          "RETURN_SALE_INVENTORY",
          "RETURN",
          [
            debitLine("SALES_STATIONERY", money("200.00")),
            creditLine("AR", money("200.00")),
            debitLine("INVENTORY", money("100.00")),
            creditLine("COGS", money("100.00")),
          ],
          retSrc,
        ),
        postingSourceComponents: retSrc,
      });
      await syncInvoiceSadaqahInTx(tx, openHistInvId, OWNER_ACTOR.userId, {
        effectiveDate: retDate,
      });
    });
    const [openHistAlloc] = await db()
      .select()
      .from(s.sadaqahInvoiceAllocations)
      .where(eq(s.sadaqahInvoiceAllocations.invoiceId, openHistInvId));
    expect(openHistAlloc?.allocatedAmount).toBe("90.00");
    expect(openHistAlloc?.ratePercentSnapshot).toBe("10.00");

    // إيقاف القاعدة مؤقتاً ثم مرتجع بند مبيع بسعر الكلفة (200 مبيعات، 200 كلفة => ربح المرتجع 0) يخفض صافي المبيعات من 1100 إلى 900 (< 1000) => يسقط التخصيص إلى 0.00!
    await upsertSadaqahRule(
      {
        isActive: false,
        mode: "PROFIT_PERCENTAGE",
        minInvoiceAmount: "1000.00",
        ratePercent: "20.00",
        fixedAmount: "0.00",
        retroactiveCurrentMonth: false,
      },
      OWNER_ACTOR,
    );
    await withTx(async (tx) => {
      const retDate = new Date("2026-12-12T12:00:00Z");
      await tx
        .update(s.invoices)
        .set({ returnedTotal: "200.00" })
        .where(eq(s.invoices.id, zeroMarginThrInvId));
      const retSrc = {
        roleDebits: {
          SALES_STATIONERY: money("200.00"),
          INVENTORY: money("200.00"),
        },
        roleCredits: { AR: money("200.00"), COGS: money("200.00") },
      };
      await postEntry(tx, {
        entryType: "RETURN",
        branchId: 1,
        invoiceId: zeroMarginThrInvId,
        revenue: money("-200.00"),
        cost: money("-200.00"),
        profit: money("0.00"),
        amount: money("-200.00"),
        entryDate: retDate,
        dedupeKey: `RET:ZM:${zeroMarginThrInvId}:1`,
        postingIntent: createPostingIntent(
          "RETURN_SALE_INVENTORY",
          "RETURN",
          [
            debitLine("SALES_STATIONERY", money("200.00")),
            creditLine("AR", money("200.00")),
            debitLine("INVENTORY", money("200.00")),
            creditLine("COGS", money("200.00")),
          ],
          retSrc,
        ),
        postingSourceComponents: retSrc,
      });
      await syncInvoiceSadaqahInTx(tx, zeroMarginThrInvId, OWNER_ACTOR.userId, {
        effectiveDate: retDate,
      });
    });
    const [zmAlloc] = await db()
      .select()
      .from(s.sadaqahInvoiceAllocations)
      .where(eq(s.sadaqahInvoiceAllocations.invoiceId, zeroMarginThrInvId));
    expect(zmAlloc?.allocatedAmount).toBe("0.00");
    expect(zmAlloc?.status).toBe("BELOW_THRESHOLD");

    // قرض مستحق قصير الأجل (LOAN_PAYABLE = 300,000 د.ع) + التزام غير مدفوع قيد طلب تصحيح (CORRECTION_PENDING = 45,000 د.ع) + تحويل نقدي بالطريق (IN_TRANSIT = 250,000 د.ع)
    await db().insert(s.fixedAssets).values({
      id: 20,
      code: "AST-CORR-PEND-1",
      name: "طابعة فواتير",
      category: "computers",
      branchId: 1,
      purchaseDate: "2026-11-01",
      purchaseValue: "45000.00",
      usefulLifeYears: 5,
    });
    await db().insert(s.accrualObligations).values({
      kind: "ASSET_ACQUISITION_CASH",
      branchId: 1,
      assetId: 20,
      sourceKey: "ASSET:ACQ:CORR:20",
      recognizedAmount: "45000.00",
      status: "CORRECTION_PENDING",
      beneficiaryType: "OTHER",
      beneficiaryName: "مورد طابعات",
      evidenceReference: "EV-CORR-20",
      clientRequestId: "req-corr-pend-20",
      sourceHash: "e".repeat(64),
      recognizedBy: 1,
      recognizedAt: new Date(),
    });
    await withTx(async (tx) => {
      const loanInSrc = {
        roleDebits: { TREASURY_CASH: money("300000.00") },
        roleCredits: { LOAN_PAYABLE: money("300000.00") },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        branchId: 1,
        amount: money("300000.00"),
        createdBy: 1,
        dedupeKey: "LOAN_PAYABLE:TEST:1",
        postingIntent: createPostingIntent(
          "PAYMENT_IN_CATEGORY",
          "PAYMENT_IN",
          [
            debitLine("TREASURY_CASH", money("300000.00")),
            creditLine("LOAN_PAYABLE", money("300000.00")),
          ],
          loanInSrc,
        ),
        postingSourceComponents: loanInSrc,
      });

      // تحويل نقدي بالطريق (IN_TRANSIT = 250,000): إيصال OUT من خزينة الفرع 1 + صف cashTransfers بحالة IN_TRANSIT
      await tx.insert(s.receipts).values({
        branchId: 1,
        shiftId: null,
        cashBucket: "TREASURY",
        direction: "OUT",
        amount: "250000.00",
        paymentMethod: "CASH",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: 1,
        approvedAt: new Date(),
        executedBy: 1,
        executedAt: new Date(),
        createdBy: 1,
      });
      await tx.insert(s.cashTransfers).values({
        transferNumber: "CT-1-20261128-00001",
        fromBranchId: 1,
        toBranchId: 2,
        amount: "250000.00",
        status: "IN_TRANSIT",
        sentBy: 1,
      });
      await postEntry(tx, {
        entryType: "CASH_TRANSFER_OUT",
        branchId: 1,
        amount: money("250000.00"),
        createdBy: 1,
        dedupeKey: "CT:OUT:TEST:1",
        postingIntent: createPostingIntent(
          "CASH_TRANSFER_OUT_IN_TRANSIT",
          "CASH_TRANSFER_OUT",
          [
            debitLine("CASH_IN_TRANSIT", money("250000.00")),
            creditLine("TREASURY_CASH", money("250000.00")),
          ],
        ),
      });

      // حيازة نقد أجنبي فعلي مسحوب من الصيرفة (FOREIGN_CASH_USD = 145,000 د.ع لـ 100 دولار)
      await tx.insert(s.exchangeHouses).values({
        id: 1,
        name: "صيرفة الرافدين",
        balanceIqd: "0.00",
        balanceUsd: "0.00",
        balanceUsdCarryingIqd: "0.00",
        usdCostRate: "1450.0000",
      });
      await tx.insert(s.exchangeTransactions).values({
        txnNumber: "EX-1-20261128-0001",
        exchangeHouseId: 1,
        branchId: 1,
        type: "WITHDRAW",
        currency: "USD",
        iqdAmount: "145000.00",
        usdAmount: "100.00",
        exchangeRate: "1450.0000",
        status: "ACTIVE",
        createdBy: 1,
      });
      const fxWithSrc = {
        roleDebits: { FOREIGN_CASH_USD: money("145000.00") },
        roleCredits: { EXCHANGE_WALLET_USD: money("145000.00") },
      };
      await postEntry(tx, {
        entryType: "EXCHANGE_WITHDRAW",
        branchId: 1,
        exchangeHouseId: 1,
        amount: money("145000.00"),
        createdBy: 1,
        dedupeKey: "FX:USD:WITHDRAW:TEST:1",
        postingIntent: createPostingIntent(
          "EXCHANGE_WITHDRAW_USD_CASH",
          "EXCHANGE_WITHDRAW",
          [
            debitLine("FOREIGN_CASH_USD", money("145000.00")),
            creditLine("EXCHANGE_WALLET_USD", money("145000.00")),
          ],
          fxWithSrc,
        ),
        postingSourceComponents: fxWithSrc,
      });
    });

    const zakatPreviewWithLoan = await previewZakatWorksheet({
      calendarType: "HIJRI",
      goldPrice24kIqd: "100000.00",
    });
    expect(zakatPreviewWithLoan.snapshot.exchangeAndShortTermPayables).toBe(
      "300000.00",
    );
    expect(zakatPreviewWithLoan.snapshot.accruedUnpaidExpenses).toBe(
      "45000.00",
    );
    // خزينة الفرع 1 البدائية (20,000,000) ناقص صرف الصدقة (250) ناقص التحويل المرسل (250,000) زائد النقد بالطريق (250,000) زائد حيازة الدولار النقدية (145,000) = 20,144,750.00!
    expect(zakatPreviewWithLoan.snapshot.treasuryAndTransit).toBe(
      "20144750.00",
    );

    // اختبار ثبات استهلاك الترحيل (carryoverAllocationsJson) عند اختلاف ترتيب إنشاء المسيّر العام والفرعي عن ترتيب اعتمادهما:
    // لدينا ترحيل الفرع 2 (250.00)؛ نضيف ترحيلاً للفرع 1 (100.00)، ونجهّز مسيّر الشركة أولاً (2027-02) ثم نعتمد مسيّر الفرع 2 (2027-03) قبله!
    await db().insert(s.sadaqahCarryovers).values({
      invoiceId: openHistInvId,
      branchId: 1,
      originRunId: novCoRun.runId,
      originMonth: "2026-11",
      deltaAmount: "100.00",
      appliedAmount: "0.00",
      appliedInRunId: null,
      reason: "ترحيل اختباري للفرع 1",
      createdBy: 1,
    });
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "100.00",
      },
      OWNER_ACTOR,
    );
    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-FEB27-CO-A",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      effectiveDate: new Date("2027-02-10T10:00:00Z"),
    });
    // تجهيز مسيّر الشركة #1 أولاً كمسودة
    const coDraftFirst = await prepareMonthlySadaqahRun(
      { month: "2027-02" },
      ACCOUNTANT_ACTOR,
    );
    expect(coDraftFirst.status).toBe("PENDING_APPROVAL");

    // إنشاء فاتورة بالفرع 2 بقيمة صدقة 250.00 في 2027-03 واعتماد مسيّر الفرع 2 #2 قبل اعتماد مسيّر الشركة #1!
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "250.00",
        branchScopeId: 2,
      },
      { userId: 2, role: "manager", branchId: 2, isOwner: false },
    );
    await withTx(async (tx) => {
      const eff = new Date("2027-03-10T10:00:00Z");
      const [res] = await tx.insert(s.invoices).values({
        invoiceNumber: "INV-MAR27-BR2",
        sourceType: "POS",
        branchId: 2,
        subtotal: "2000.00",
        total: "2000.00",
        costTotal: "1000.00",
        paidAmount: "2000.00",
        returnedTotal: "0.00",
        status: "PAID",
        invoiceDate: eff,
        paymentDate: eff,
        paymentMethod: "CASH",
      });
      const invId = extractInsertId(res);
      const src = {
        roleDebits: { AR: money("2000.00"), COGS: money("1000.00") },
        roleCredits: {
          SALES_STATIONERY: money("2000.00"),
          INVENTORY: money("1000.00"),
        },
      };
      await postEntry(tx, {
        entryType: "SALE",
        branchId: 2,
        invoiceId: invId,
        revenue: money("2000.00"),
        cost: money("1000.00"),
        profit: money("1000.00"),
        amount: money("2000.00"),
        entryDate: eff,
        dedupeKey: `SALE:MAR27:${invId}`,
        postingIntent: createPostingIntent(
          "SALE_INVENTORY",
          "SALE",
          [
            debitLine("AR", money("2000.00")),
            creditLine("SALES_STATIONERY", money("2000.00")),
            debitLine("COGS", money("1000.00")),
            creditLine("INVENTORY", money("1000.00")),
          ],
          src,
        ),
        postingSourceComponents: src,
      });
      await syncInvoiceSadaqahInTx(tx, invId, OWNER_ACTOR.userId, {
        effectiveDate: eff,
      });
    });
    const br2RunSecond = await prepareMonthlySadaqahRun(
      { month: "2027-03", branchId: 2 },
      { userId: 2, role: "manager", branchId: 2, isOwner: false },
    );
    expect(br2RunSecond.carryoverDeducted).toBe("250.00");
    await approveMonthlySadaqahRun({ runId: br2RunSecond.runId }, OWNER_ACTOR);

    // تحديث واعتماد مسيّر الشركة #1 يستهلك ترحيل الفرع 1 المتبقي (100.00)، ثم مسيّر لاحق 2027-04 يجد الرصيد المرحّل 0.00 (لا خصم مزدوج)!
    const coRefreshed = await prepareMonthlySadaqahRun(
      { month: "2027-02" },
      ACCOUNTANT_ACTOR,
    );
    expect(coRefreshed.carryoverDeducted).toBe("100.00");
    await approveMonthlySadaqahRun({ runId: coRefreshed.runId }, OWNER_ACTOR);

    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-APR27-CHECK-ZERO-CARRY",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      effectiveDate: new Date("2027-04-10T10:00:00Z"),
    });
    const aprRun = await prepareMonthlySadaqahRun(
      { month: "2027-04" },
      ACCOUNTANT_ACTOR,
    );
    expect(aprRun.carryoverDeducted).toBe("0.00");
    expect(aprRun.netPayable).toBe("100.00");

    // التحقق من توازن قيود اليومية لفرعي الصدقة وجاري الفروع عبر reconcileDoubleEntryOperational
    const recon = await reconcileDoubleEntryOperational({
      cycleId: "zakat-sadaqah-cycle-1",
    });
    expect(recon.journalIntegrity.isBalanced).toBe(true);
    const charityOrIbDrift = recon.rows.filter(
      (r) =>
        (r.role === "SADAQAH_PAYABLE" ||
          r.role === "ZAKAT_PAYABLE" ||
          r.role === "INTERBRANCH_CLEARING") &&
        !r.matches,
    );
    expect(charityOrIbDrift).toHaveLength(0);
  });

  it("blocks unassigned viewer reads, protects charity receipts from generic cancellation, clears cross-branch carryovers, and retains damaged consignment costs", async () => {
    const { zakatSadaqahRouter } = await import(
      "../../routers/zakatSadaqahRouter"
    );
    const { cancelVoucher } = await import("../voucher/cancel");

    await seedTestCompany("ACTIVE");
    await db().insert(s.branches).values({
      id: 2,
      name: "فرع الكرادة",
      code: "KRD",
      type: "SALES",
    });
    await db().insert(s.receipts).values({
      branchId: 2,
      shiftId: null,
      cashBucket: "TREASURY",
      direction: "IN",
      amount: "5000000.00",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: 1,
      approvedAt: new Date(),
      executedBy: 1,
      executedAt: new Date(),
      createdBy: 1,
    });

    // 1) رفض قراءة الصدقة والزكاة لمستخدم غير مالك/مدير عام بلا فرع مسند (branchId: null)
    const unassignedCaller = zakatSadaqahRouter.createCaller({
      user: {
        id: 99,
        openId: "unassigned-viewer",
        name: "مستخدم بلا فرع",
        role: "accountant",
        branchId: null,
        isActive: true,
        isOwner: false,
      } as never,
      req: {} as never,
      res: {} as never,
    } as never);
    await expect(unassignedCaller.overview()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(unassignedCaller.listAllocations()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    // 2) مقاصة ترحيل عابرة للفروع (فرع 1 رصيد مقدم 100.00 -> يغطي 100.00 من استحقاق الفرع 2 البالغ 200.00) + حماية سند الصرف من cancelVoucher
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "100.00",
        ratePercent: "0.00",
        fixedAmount: "100.00",
      },
      OWNER_ACTOR,
    );
    const br1NovInv = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-CB-NOV-BR1",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      effectiveDate: new Date("2026-11-10T10:00:00Z"),
    });
    const novRun = await prepareMonthlySadaqahRun(
      { month: "2026-11" },
      ACCOUNTANT_ACTOR,
    );
    await approveMonthlySadaqahRun({ runId: novRun.runId }, OWNER_ACTOR);
    const novDisb = await disburseMonthlySadaqahRun(
      {
        month: "2026-11",
        runId: novRun.runId,
        branchId: 1,
        beneficiaryName: "مصرف خيري معتمد",
        amount: "100.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "disb-cb-nov-1",
      },
      OWNER_ACTOR,
    );

    // منع إلغاء سند صرف الصدقة عبر cancelVoucher العام
    await expect(
      cancelVoucher(novDisb.receiptId, OWNER_ACTOR),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // مرتجع فاتورة الفرع 1 بعد الصرف ينشئ رصيداً مقدماً (100.00) وترحيلاً باسم الفرع 1
    await withTx(async (tx) => {
      await tx
        .update(s.invoices)
        .set({ status: "RETURNED", returnedTotal: "2000.00" })
        .where(eq(s.invoices.id, br1NovInv));
      await syncInvoiceSadaqahInTx(tx, br1NovInv, OWNER_ACTOR.userId, {
        effectiveDate: new Date("2026-12-01T10:00:00Z"),
      });
    });
    expect(
      (await getFinancialPosition({ branchId: 1 })).sadaqahPrepaidAsset,
    ).toBe("100.00");

    // الفرع 2 يحقق استحقاق صدقة 200.00 في 2026-12، ثم مسيّر الشركة يخصم 100.00 (ترحيل الفرع 1) ويصرف الـ 100.00 المتبقية من الفرع 2!
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "100.00",
        ratePercent: "0.00",
        fixedAmount: "200.00",
      },
      OWNER_ACTOR,
    );
    await withTx(async (tx) => {
      const eff = new Date("2026-12-10T10:00:00Z");
      const [res] = await tx.insert(s.invoices).values({
        invoiceNumber: "INV-CB-DEC-BR2",
        sourceType: "POS",
        branchId: 2,
        subtotal: "2000.00",
        total: "2000.00",
        costTotal: "1000.00",
        paidAmount: "2000.00",
        returnedTotal: "0.00",
        status: "PAID",
        invoiceDate: eff,
        paymentDate: eff,
        paymentMethod: "CASH",
      });
      const invId = extractInsertId(res);
      const src = {
        roleDebits: { AR: money("2000.00"), COGS: money("1000.00") },
        roleCredits: {
          SALES_STATIONERY: money("2000.00"),
          INVENTORY: money("1000.00"),
        },
      };
      await postEntry(tx, {
        entryType: "SALE",
        branchId: 2,
        invoiceId: invId,
        revenue: money("2000.00"),
        cost: money("1000.00"),
        profit: money("1000.00"),
        amount: money("2000.00"),
        entryDate: eff,
        dedupeKey: `SALE:CBDEC:${invId}`,
        postingIntent: createPostingIntent(
          "SALE_INVENTORY",
          "SALE",
          [
            debitLine("AR", money("2000.00")),
            creditLine("SALES_STATIONERY", money("2000.00")),
            debitLine("COGS", money("1000.00")),
            creditLine("INVENTORY", money("1000.00")),
          ],
          src,
        ),
        postingSourceComponents: src,
      });
      await syncInvoiceSadaqahInTx(tx, invId, OWNER_ACTOR.userId, {
        effectiveDate: eff,
      });
    });

    const decRun = await prepareMonthlySadaqahRun(
      { month: "2026-12" },
      ACCOUNTANT_ACTOR,
    );
    expect(decRun.grossAllocated).toBe("200.00");
    expect(decRun.carryoverDeducted).toBe("100.00");
    expect(decRun.netPayable).toBe("100.00");
    await approveMonthlySadaqahRun({ runId: decRun.runId }, OWNER_ACTOR);
    await disburseMonthlySadaqahRun(
      {
        month: "2026-12",
        runId: decRun.runId,
        branchId: 2,
        beneficiaryName: "مصرف خيري معتمد",
        amount: "100.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "disb-cb-dec-br2",
      },
      OWNER_ACTOR,
    );

    const cbPosBr1 = await getFinancialPosition({ branchId: 1 });
    const cbPosBr2 = await getFinancialPosition({ branchId: 2 });
    const cbPosCo = await getFinancialPosition();
    expect(cbPosBr1.sadaqahPrepaidAsset).toBe("0.00");
    expect(cbPosBr1.sadaqahPayable).toBe("0.00");
    expect(cbPosBr1.dueFromBranches).toBe("100.00");
    expect(cbPosBr2.sadaqahPayable).toBe("0.00");
    expect(cbPosBr2.sadaqahPrepaidAsset).toBe("0.00");
    expect(cbPosBr2.dueToBranches).toBe("100.00");
    expect(cbPosCo.sadaqahPayable).toBe("0.00");
    expect(cbPosCo.dueFromBranches).toBe("0.00");
    expect(cbPosCo.dueToBranches).toBe("0.00");

    // 3) مرتجع بضاعة أمانة تالف (restock=false): بيع وحدتين أمانة (إيراد 200، كلفة مودع 180 => ربح 20) ثم إرجاع وحدة تالفة => خسارة -80 فيسقط استحقاق الصدقة!
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "PROFIT_PERCENTAGE",
        minInvoiceAmount: "50.00",
        ratePercent: "10.00",
        fixedAmount: "0.00",
      },
      OWNER_ACTOR,
    );
    const consignInvId = await withTx(async (tx) => {
      await tx.insert(s.suppliers).values({
        id: 50,
        name: "مودع بضاعة أمانة",
        supplierKind: "CONSIGNOR",
        currentBalance: "180.00",
      });
      await tx.insert(s.products).values({
        id: 50,
        name: "كتاب أمانة",
        isConsignment: true,
        consignorId: 50,
      });
      await tx.insert(s.productVariants).values({
        id: 50,
        productId: 50,
        sku: "CONSIG-BK-50-V1",
        costPrice: "90.00",
      });
      const eff = new Date("2027-01-10T10:00:00Z");
      const [invRes] = await tx.insert(s.invoices).values({
        invoiceNumber: "INV-CONSIG-DMG-1",
        sourceType: "POS",
        branchId: 1,
        subtotal: "200.00",
        total: "200.00",
        costTotal: "180.00",
        paidAmount: "200.00",
        returnedTotal: "100.00",
        status: "PAID",
        invoiceDate: eff,
        paymentDate: eff,
        paymentMethod: "CASH",
      });
      const invId = extractInsertId(invRes);
      await tx.insert(s.invoiceItems).values({
        invoiceId: invId,
        variantId: 50,
        quantity: "2.000",
        baseQuantity: 2,
        returnedBaseQuantity: 1,
        returnedRestockedBaseQuantity: 0,
        unitPrice: "100.00",
        unitCost: "90.00",
        lineCost: "180.00",
        total: "200.00",
      });
      // قيد البيع الأصلي (200) + قيد أمانة البيع (180) + قيد مرتجع المبيعات (-100) + عكس أمانة الفاتورة (-90) + قيد تلف الأمانة المستقل بلا invoiceId (+90)
      const saleSrc = {
        roleDebits: { AR: money("200.00") },
        roleCredits: { SALES_STATIONERY: money("200.00") },
      };
      await postEntry(tx, {
        entryType: "SALE",
        branchId: 1,
        invoiceId: invId,
        revenue: money("200.00"),
        cost: money("0.00"),
        profit: money("200.00"),
        amount: money("200.00"),
        entryDate: eff,
        dedupeKey: `SALE:CONSIG:${invId}`,
        postingIntent: createPostingIntent(
          "SALE_CONSIGNMENT",
          "SALE",
          [
            debitLine("AR", money("200.00")),
            creditLine("SALES_STATIONERY", money("200.00")),
          ],
          saleSrc,
        ),
        postingSourceComponents: saleSrc,
      });
      const purOrigSrc = {
        roleDebits: { COGS: money("180.00") },
        roleCredits: { CONSIGNMENT_PAYABLE: money("180.00") },
      };
      await postEntry(tx, {
        entryType: "PURCHASE",
        supplierId: 50,
        invoiceId: invId,
        branchId: 1,
        amount: money("180.00"),
        cost: money("180.00"),
        profit: money("-180.00"),
        entryDate: eff,
        dedupeKey: `CONSIG:${invId}:50`,
        postingIntent: createPostingIntent(
          "PURCHASE_CONSIGNMENT",
          "PURCHASE",
          [
            debitLine("COGS", money("180.00")),
            creditLine("CONSIGNMENT_PAYABLE", money("180.00")),
          ],
          purOrigSrc,
        ),
        postingSourceComponents: purOrigSrc,
      });
      const retSaleSrc = {
        roleDebits: { SALES_STATIONERY: money("100.00") },
        roleCredits: { AR: money("100.00") },
      };
      await postEntry(tx, {
        entryType: "RETURN",
        branchId: 1,
        invoiceId: invId,
        revenue: money("-100.00"),
        cost: money("0.00"),
        profit: money("-100.00"),
        amount: money("-100.00"),
        entryDate: eff,
        dedupeKey: `RET:CONSIG:${invId}:1`,
        postingIntent: createPostingIntent(
          "RETURN_SALE_CONSIGNMENT",
          "RETURN",
          [
            debitLine("SALES_STATIONERY", money("100.00")),
            creditLine("AR", money("100.00")),
          ],
          retSaleSrc,
        ),
        postingSourceComponents: retSaleSrc,
      });
      const purRevSrc = {
        roleDebits: { CONSIGNMENT_PAYABLE: money("90.00") },
        roleCredits: { COGS: money("90.00") },
      };
      await postEntry(tx, {
        entryType: "PURCHASE",
        supplierId: 50,
        invoiceId: invId,
        branchId: 1,
        amount: money("-90.00"),
        cost: money("-90.00"),
        profit: money("90.00"),
        entryDate: eff,
        postingIntent: createPostingIntent(
          "PURCHASE_CONSIGNMENT",
          "PURCHASE",
          [
            debitLine("CONSIGNMENT_PAYABLE", money("90.00")),
            creditLine("COGS", money("90.00")),
          ],
          purRevSrc,
        ),
        postingSourceComponents: purRevSrc,
      });
      await postEntry(tx, {
        entryType: "PURCHASE",
        supplierId: 50,
        invoiceId: null,
        branchId: 1,
        amount: money("90.00"),
        cost: money("90.00"),
        profit: money("-90.00"),
        entryDate: eff,
        postingIntent: createPostingIntent(
          "PURCHASE_CONSIGNMENT",
          "PURCHASE",
          [
            debitLine("COGS", money("90.00")),
            creditLine("CONSIGNMENT_PAYABLE", money("90.00")),
          ],
          {
            roleDebits: { COGS: money("90.00") },
            roleCredits: { CONSIGNMENT_PAYABLE: money("90.00") },
          },
        ),
        postingSourceComponents: {
          roleDebits: { COGS: money("90.00") },
          roleCredits: { CONSIGNMENT_PAYABLE: money("90.00") },
        },
      });
      await syncInvoiceSadaqahInTx(tx, invId, OWNER_ACTOR.userId, {
        effectiveDate: eff,
      });
      return invId;
    });

    const [consignAlloc] = await db()
      .select()
      .from(s.sadaqahInvoiceAllocations)
      .where(eq(s.sadaqahInvoiceAllocations.invoiceId, consignInvId));
    expect(consignAlloc?.realizedProfit).toBe("-80.00");
    expect(consignAlloc?.allocatedAmount).toBe("0.00");
    expect(consignAlloc?.status).toBe("PROTECTED_ZERO");
  });

  it("reconciles partially paid run returns, reverses reopened carryover clearing, validates replay scope, and applies retroactive rule to selected open month", async () => {
    await seedTestCompany("ACTIVE");
    await db().insert(s.branches).values({
      id: 2,
      name: "فرع البصرة",
      code: "BSR",
      type: "SALES",
    });

    // تمويل خزينة الفرع 2 لتمكين اختبار الصرف وتعارض clientRequestId
    await db().insert(s.receipts).values({
      branchId: 2,
      shiftId: null,
      cashBucket: "TREASURY",
      direction: "IN",
      amount: "20000000.00",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: 1,
      approvedAt: new Date(),
      executedBy: 1,
      executedAt: new Date(),
      createdBy: 1,
    });

    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "100.00",
      },
      OWNER_ACTOR,
    );

    // 1) مسيّر شركة لشهر 2026-11 يضم 100 د.ع من الفرع 1 و100 د.ع من الفرع 2، يُصرف منه 100 د.ع من الفرع 1 ثم تُلغى فاتورة الفرع 1!
    const invA = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-P8-PARTIAL-A",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      branchId: 1,
      effectiveDate: new Date("2026-11-10T10:00:00Z"),
    });
    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-P8-PARTIAL-B",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      branchId: 2,
      effectiveDate: new Date("2026-11-11T10:00:00Z"),
    });

    const novRun = await prepareMonthlySadaqahRun(
      { month: "2026-11" },
      ACCOUNTANT_ACTOR,
    );
    expect(novRun.netPayable).toBe("200.00");
    await approveMonthlySadaqahRun({ runId: novRun.runId }, OWNER_ACTOR);

    await disburseMonthlySadaqahRun(
      {
        month: "2026-11",
        runId: novRun.runId,
        branchId: 1,
        beneficiaryName: "مصرف خيري معتمد",
        amount: "100.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "disb-p8-shared-key-1",
      },
      OWNER_ACTOR,
    );

    // إلغاء فاتورة الفرع 1 أثناء الصرف الجزئي: يُغلق المسيّر DISBURSED وتُنقل التسوية تلقائياً لتبرئة الفرع 2 وتصفير الفرع 1!
    await withTx(async (tx) => {
      await tx
        .update(s.invoices)
        .set({ status: "RETURNED", returnedTotal: "2000.00" })
        .where(eq(s.invoices.id, invA));
      await syncInvoiceSadaqahInTx(tx, invA, OWNER_ACTOR.userId, {
        effectiveDate: new Date("2026-11-25T10:00:00Z"),
      });
    });

    const fpB1AfterCancel = await getFinancialPosition({ branchId: 1 });
    const fpB2AfterCancel = await getFinancialPosition({ branchId: 2 });
    const fpAllAfterCancel = await getFinancialPosition();
    expect(fpB1AfterCancel.sadaqahPayable).toBe("0.00");
    expect(fpB1AfterCancel.sadaqahPrepaidAsset).toBe("0.00");
    expect(fpB1AfterCancel.dueFromBranches).toBe("100.00");
    expect(fpB2AfterCancel.sadaqahPayable).toBe("0.00");
    expect(fpB2AfterCancel.dueToBranches).toBe("100.00");
    expect(fpAllAfterCancel.sadaqahPayable).toBe("0.00");
    expect(fpAllAfterCancel.sadaqahPrepaidAsset).toBe("0.00");

    // 2) رفض إعادة استخدام clientRequestId عبر فرع أو مسيّر مختلف (مع السماح بالإعادة المتطابقة تماماً)
    const retryExact = await disburseMonthlySadaqahRun(
      {
        month: "2026-11",
        runId: novRun.runId,
        branchId: 1,
        beneficiaryName: "مصرف خيري معتمد",
        amount: "100.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "disb-p8-shared-key-1",
      },
      OWNER_ACTOR,
    );
    expect(retryExact.replayed).toBe(true);

    // 3) إعادة فتح مسيّر شركة معتمد غير مدفوع استهلك ترحيلاً عابراً للفروع يجب أن يعكس قيد المقاصة البينية فوراً!
    const decInvB1 = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-P8-DEC-CARRY-SRC",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      branchId: 1,
      effectiveDate: new Date("2026-12-05T10:00:00Z"),
    });
    const decRun = await prepareMonthlySadaqahRun(
      { month: "2026-12" },
      ACCOUNTANT_ACTOR,
    );
    await approveMonthlySadaqahRun({ runId: decRun.runId }, OWNER_ACTOR);
    await disburseMonthlySadaqahRun(
      {
        month: "2026-12",
        runId: decRun.runId,
        branchId: 1,
        beneficiaryName: "مصرف خيري معتمد",
        amount: "100.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "disb-p8-dec-1",
      },
      OWNER_ACTOR,
    );

    // محاولة فرع 2 إعادة استخدام clientRequestId الخاص بالفرع 1 على مسيّر خاص به تُرفض بـ CONFLICT دون تسريب بيانات!
    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-P8-JAN-B2-1",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      branchId: 2,
      effectiveDate: new Date("2027-01-05T10:00:00Z"),
    });
    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-P8-JAN-B2-2",
      total: "2000.00",
      cost: "1000.00",
      paidAmount: "2000.00",
      status: "PAID",
      branchId: 2,
      effectiveDate: new Date("2027-01-06T10:00:00Z"),
    });

    await expect(
      disburseMonthlySadaqahRun(
        {
          month: "2027-01",
          branchId: 2,
          beneficiaryName: "مصرف فرع 2",
          amount: "100.00",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          clientRequestId: "disb-p8-shared-key-1",
        },
        { userId: 2, role: "manager", branchId: 2, isOwner: false },
      ),
    ).rejects.toThrow();

    // إرجاع فاتورة 2026-12 على الفرع 1 يولّد Carryover بقيمة 100.00 على الفرع 1
    await withTx(async (tx) => {
      await tx
        .update(s.invoices)
        .set({ status: "RETURNED", returnedTotal: "2000.00" })
        .where(eq(s.invoices.id, decInvB1));
      await syncInvoiceSadaqahInTx(tx, decInvB1, OWNER_ACTOR.userId, {
        effectiveDate: new Date("2027-01-07T10:00:00Z"),
      });
    });
    expect((await getFinancialPosition({ branchId: 1 })).sadaqahPrepaidAsset).toBe(
      "100.00",
    );

    // اعتماد مسيّر شركة لشهر 2027-01 (الإجمالي 200 على الفرع 2، يستهلك 100 ترحيل من الفرع 1 -> الصافي 100 غير مصروف بعد)
    const janRun = await prepareMonthlySadaqahRun(
      { month: "2027-01" },
      ACCOUNTANT_ACTOR,
    );
    expect(janRun.grossAllocated).toBe("200.00");
    expect(janRun.carryoverDeducted).toBe("100.00");
    expect(janRun.netPayable).toBe("100.00");
    await approveMonthlySadaqahRun({ runId: janRun.runId }, OWNER_ACTOR);

    // بعد الاعتماد تم تصفير الأصل المقدم للفرع 1 وتخفيض التزام الفرع 2 إلى 100.00
    expect((await getFinancialPosition({ branchId: 1 })).sadaqahPrepaidAsset).toBe(
      "0.00",
    );
    expect((await getFinancialPosition({ branchId: 2 })).sadaqahPayable).toBe(
      "100.00",
    );

    // إعادة فتح مسيّر 2027-01 غير المدفوع عبر prepareMonthlySadaqahRun يجب أن يعكس قيد المقاصة ويعيد أصل الفرع 1 والتزام الفرع 2!
    const janReopened = await prepareMonthlySadaqahRun(
      { month: "2027-01" },
      ACCOUNTANT_ACTOR,
    );
    expect(janReopened.status).toBe("PENDING_APPROVAL");
    expect((await getFinancialPosition({ branchId: 1 })).sadaqahPrepaidAsset).toBe(
      "100.00",
    );
    expect((await getFinancialPosition({ branchId: 2 })).sadaqahPayable).toBe(
      "200.00",
    );

    // 4) تعديل القاعدة بأثر رجعي لشهر مفتوح محدد (2027-01) يحدّث فواتير 2027-01 حصراً ويرفض الأشهر المصروفة (2026-12)
    await expect(
      upsertSadaqahRule(
        {
          isActive: true,
          mode: "FIXED_AMOUNT",
          minInvoiceAmount: "500.00",
          ratePercent: "0.00",
          fixedAmount: "150.00",
          retroactiveCurrentMonth: true,
          retroactiveMonth: "2026-12",
        },
        OWNER_ACTOR,
      ),
    ).rejects.toThrow();

    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "FIXED_AMOUNT",
        minInvoiceAmount: "500.00",
        ratePercent: "0.00",
        fixedAmount: "150.00",
        retroactiveCurrentMonth: true,
        retroactiveMonth: "2027-01",
      },
      OWNER_ACTOR,
    );
    const janAfterRetro = await prepareMonthlySadaqahRun(
      { month: "2027-01" },
      ACCOUNTANT_ACTOR,
    );
    expect(janAfterRetro.grossAllocated).toBe("300.00");
    expect(janAfterRetro.carryoverDeducted).toBe("100.00");
    expect(janAfterRetro.netPayable).toBe("200.00");
  });

  it("strictly excludes pre-2026-11-01 invoices paid/remitted later, rolls end-of-month unsettled courier parcels into the remittance month, and suspends/resumes prepaid dispatched invoices", async () => {
    await seedTestCompany("ACTIVE");

    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "PROFIT_PERCENTAGE",
        minInvoiceAmount: "50000.00",
        ratePercent: "5.00",
        fixedAmount: "0.00",
      },
      OWNER_ACTOR,
    );

    // 1) فاتورة آجلة صادرة قبل 2026-11-01 (في 2026-10-25) وسُددت في 2026-11-08 -> مستبعدة تماماً (0.00 د.ع)
    const octCreditInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-OCT-CREDIT-LATE-PAY",
      total: "100000.00",
      cost: "60000.00",
      paidAmount: "0.00",
      status: "PENDING",
      effectiveDate: new Date("2026-10-25T10:00:00Z"),
    });
    await withTx(async (tx) => {
      const paidAt = new Date("2026-11-08T12:00:00Z");
      await tx
        .update(s.invoices)
        .set({
          status: "PAID",
          paidAmount: "100000.00",
          paymentDate: paidAt,
        })
        .where(eq(s.invoices.id, octCreditInvId));
      await syncInvoiceSadaqahInTx(tx, octCreditInvId, OWNER_ACTOR.userId, {
        effectiveDate: paidAt,
      });
    });

    // وفاتورة توصيل صادرة في 2026-10-30 ووُرّد مبلغها في 2026-11-04 -> مستبعدة تماماً (0.00 د.ع)
    const octDeliveryInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-OCT-DELIVERY-LATE-REMIT",
      total: "100000.00",
      cost: "60000.00",
      paidAmount: "100000.00",
      status: "PAID",
      deliveryParcelStatus: "ASSIGNED",
      deliveryMoneyStatus: "UNSETTLED",
      effectiveDate: new Date("2026-10-30T18:00:00Z"),
    });
    await withTx(async (tx) => {
      const settledAt = new Date("2026-11-04T11:00:00Z");
      await tx
        .update(s.deliveryConsignments)
        .set({
          status: "DELIVERED",
          parcelStatus: "DELIVERED",
          moneyStatus: "SETTLED",
          collectedAmount: "100000.00",
          courierDeliveredAt: settledAt,
          settledAt,
        })
        .where(eq(s.deliveryConsignments.invoiceId, octDeliveryInvId));
      await syncInvoiceSadaqahInTx(tx, octDeliveryInvId, OWNER_ACTOR.userId, {
        effectiveDate: settledAt,
      });
    });

    const novOverviewAfterOct = await getZakatSadaqahOverview({
      month: "2026-11",
    });
    expect(novOverviewAfterOct.effectiveStartDate).toBe("2026-11-01");
    expect(novOverviewAfterOct.sadaqahKpi.monthNetPayable).toBe("0.00");
    expect(novOverviewAfterOct.sadaqahKpi.qualifiedInvoicesCount).toBe(0);

    // 2) طلب توصيل صادر في نهاية الشهر (2026-11-29) سُلّم للزبون في 2026-11-30 ولم يُورّد إلا في 2026-12-03
    const eomDeliveryInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-NOV-29-COURIER-EOM",
      total: "100000.00",
      cost: "60000.00",
      paidAmount: "100000.00",
      status: "PAID",
      deliveryParcelStatus: "ASSIGNED",
      deliveryMoneyStatus: "UNSETTLED",
      effectiveDate: new Date("2026-11-29T16:00:00Z"),
    });

    // سُلّم الطرد للعميل في 2026-11-30 لكن النقد ما يزال بعهدة شركة التوصيل (UNSETTLED)
    await withTx(async (tx) => {
      const deliveredAt = new Date("2026-11-30T19:00:00Z");
      await tx
        .update(s.deliveryConsignments)
        .set({
          parcelStatus: "DELIVERED",
          moneyStatus: "UNSETTLED",
          courierDeliveredAt: deliveredAt,
        })
        .where(eq(s.deliveryConsignments.invoiceId, eomDeliveryInvId));
      await syncInvoiceSadaqahInTx(tx, eomDeliveryInvId, OWNER_ACTOR.userId, {
        effectiveDate: deliveredAt,
      });
    });

    const novOverviewBeforeRemit = await getZakatSadaqahOverview({
      month: "2026-11",
    });
    expect(novOverviewBeforeRemit.sadaqahKpi.monthNetPayable).toBe("0.00");
    expect(novOverviewBeforeRemit.sadaqahKpi.inFlightDeliveriesCount).toBe(1);

    // عند توريد شركة التوصيل في بداية الشهر اللاحق (2026-12-03) تنتقل الصدقة (40,000 × 5% = 2,000 د.ع) تلقائياً إلى شهر 2026-12!
    await withTx(async (tx) => {
      const remittedAt = new Date("2026-12-03T10:30:00Z");
      await tx
        .update(s.deliveryConsignments)
        .set({
          status: "DELIVERED",
          parcelStatus: "DELIVERED",
          moneyStatus: "SETTLED",
          collectedAmount: "100000.00",
          settledAt: remittedAt,
        })
        .where(eq(s.deliveryConsignments.invoiceId, eomDeliveryInvId));
      await syncInvoiceSadaqahInTx(tx, eomDeliveryInvId, OWNER_ACTOR.userId, {
        effectiveDate: remittedAt,
      });
    });

    const novOverviewAfterRemit = await getZakatSadaqahOverview({
      month: "2026-11",
    });
    expect(novOverviewAfterRemit.sadaqahKpi.monthNetPayable).toBe("0.00");
    expect(novOverviewAfterRemit.sadaqahKpi.inFlightDeliveriesCount).toBe(0);

    const decOverview = await getZakatSadaqahOverview({ month: "2026-12" });
    expect(decOverview.sadaqahKpi.monthNetPayable).toBe("2000.00");
    expect(decOverview.sadaqahKpi.qualifiedInvoicesCount).toBe(1);
    expect(decOverview.sadaqahKpi.totalUnpaidPoolAllMonths).toBe("2000.00");

    const decPreview = await previewSadaqahRuleImpact({
      mode: "PROFIT_PERCENTAGE",
      minInvoiceAmount: "50000.00",
      ratePercent: "5.00",
      fixedAmount: "0.00",
      month: "2026-12",
    });
    expect(decPreview.monthSimulation.qualifyingInvoices).toBe(1);
    expect(decPreview.monthSimulation.estimatedMonthlySadaqah).toBe("2000.00");

    // 3) فاتورة مدفوعة مسبقاً (POS PAID) في 2026-11-12 ثم أُسندت للتوصيل: تُعلّق صدقتها أثناء الطريق وتعود فور التسليم
    const prepaidPosInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-NOV-12-PREPAID-DISPATCH",
      total: "80000.00",
      cost: "50000.00",
      paidAmount: "80000.00",
      status: "PAID",
      effectiveDate: new Date("2026-11-12T09:00:00Z"),
    });
    expect(
      (await getZakatSadaqahOverview({ month: "2026-11" })).sadaqahKpi
        .monthNetPayable,
    ).toBe("1500.00");

    let prepaidPartyId = 0;
    await withTx(async (tx) => {
      const [pRes] = await tx.insert(s.deliveryParties).values({
        name: "مندوب التوصيل المسبق",
        partyType: "INDIVIDUAL",
        phone: "07709998888",
      });
      prepaidPartyId = extractInsertId(pRes);
      await tx.insert(s.deliveryConsignments).values({
        consignmentNumber: "CN-PREPAID-1112",
        branchId: 1,
        partyId: prepaidPartyId,
        invoiceId: prepaidPosInvId,
        sourceType: "INVOICE",
        sourceId: prepaidPosInvId,
        codAmount: "0.00",
        collectedAmount: "0.00",
        parcelStatus: "ASSIGNED",
        moneyStatus: "NOT_APPLICABLE",
      });
      await syncInvoiceSadaqahInTx(tx, prepaidPosInvId, OWNER_ACTOR.userId, {
        effectiveDate: new Date("2026-11-12T10:00:00Z"),
      });
    });

    const novWhileInTransit = await getZakatSadaqahOverview({
      month: "2026-11",
    });
    expect(novWhileInTransit.sadaqahKpi.monthNetPayable).toBe("0.00");
    expect(novWhileInTransit.sadaqahKpi.inFlightDeliveriesCount).toBe(1);
    expect(novWhileInTransit.sadaqahKpi.totalUnpaidPoolAllMonths).toBe(
      "2000.00",
    );

    await withTx(async (tx) => {
      const delivDoneAt = new Date("2026-11-14T15:00:00Z");
      await tx
        .update(s.deliveryConsignments)
        .set({
          status: "DELIVERED",
          parcelStatus: "DELIVERED",
          moneyStatus: "NOT_APPLICABLE",
          courierDeliveredAt: delivDoneAt,
        })
        .where(eq(s.deliveryConsignments.invoiceId, prepaidPosInvId));
      await syncInvoiceSadaqahInTx(tx, prepaidPosInvId, OWNER_ACTOR.userId, {
        effectiveDate: delivDoneAt,
      });
    });

    const novAfterDelivered = await getZakatSadaqahOverview({
      month: "2026-11",
    });
    expect(novAfterDelivered.sadaqahKpi.monthNetPayable).toBe("1500.00");
    expect(novAfterDelivered.sadaqahKpi.inFlightDeliveriesCount).toBe(0);
    expect(novAfterDelivered.sadaqahKpi.totalUnpaidPoolAllMonths).toBe(
      "3500.00",
    );

    const fullPos = await getFinancialPosition();
    expect(fullPos.sadaqahPayable).toBe("3500.00");
  });

  it("backfills inactive-to-active rules including delivery completion months, self-heals legacy pre-2026-11-01 unpaid allocations, and deducts zero-refund damaged consignment returns", async () => {
    await seedTestCompany("OFF");

    // 1) حفظ القاعدة أولاً وهي غير مفعّلة (isActive: false)
    await upsertSadaqahRule(
      {
        isActive: false,
        mode: "PROFIT_PERCENTAGE",
        minInvoiceAmount: "50000.00",
        ratePercent: "5.00",
        fixedAmount: "0.00",
      },
      OWNER_ACTOR,
    );

    // 2) فاتورة مدفوعة مسبقاً في 2026-11-28 وسُلّمت عبر التوصيل في 2026-12-02 قبل تفعيل القاعدة
    const crossMonthPrepaidId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-NOV-PAID-DEC-DELIVERED",
      total: "100000.00",
      cost: "60000.00",
      paidAmount: "100000.00",
      status: "PAID",
      deliveryParcelStatus: "DELIVERED",
      deliveryMoneyStatus: "SETTLED",
      effectiveDate: new Date("2026-11-28T10:00:00Z"),
    });
    await db()
      .update(s.deliveryConsignments)
      .set({
        courierDeliveredAt: new Date("2026-12-02T14:00:00Z"),
        settledAt: new Date("2026-12-02T14:00:00Z"),
      })
      .where(eq(s.deliveryConsignments.invoiceId, crossMonthPrepaidId));

    // تفعيل القاعدة بدون تمرير retroactiveCurrentMonth يجب أن يملأ تلقائياً شهر التوريد الفعلي (2026-12)
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "PROFIT_PERCENTAGE",
        minInvoiceAmount: "50000.00",
        ratePercent: "5.00",
        fixedAmount: "0.00",
      },
      OWNER_ACTOR,
    );

    const decOv = await getZakatSadaqahOverview({ month: "2026-12" });
    expect(decOv.sadaqahKpi.monthNetPayable).toBe("2000.00");
    expect(decOv.sadaqahKpi.qualifiedInvoicesCount).toBe(1);

    // 3) محاكاة تخصيص قديم غير مصروف لفاتورة صادرة قبل 2026-11-01 (في 2026-10-20) ثم قراءة نظرة 2026-11 -> يُعكس تلقائياً إلى 0.00
    const legacyOctInvId = await createTestInvoiceWithLedger({
      invoiceNumber: "INV-LEGACY-OCT-UNPAID-ALLOC",
      total: "100000.00",
      cost: "60000.00",
      paidAmount: "100000.00",
      status: "PAID",
      effectiveDate: new Date("2026-10-20T10:00:00Z"),
    });
    await withTx(async (tx) => {
      const legacyEntryId = await postEntry(tx, {
        entryType: "ADJUST",
        branchId: 1,
        invoiceId: legacyOctInvId,
        revenue: money(0),
        cost: money(2000),
        profit: money(-2000),
        amount: money(2000),
        dedupeKey: `SADAQAH_ACCRUAL:INV:${legacyOctInvId}:R1`,
        notes: "تخصيص قديم قبل تحديث شرط تاريخ الإصدار",
      });
      await tx.insert(s.sadaqahInvoiceAllocations).values({
        invoiceId: legacyOctInvId,
        branchId: 1,
        accrualMonth: "2026-11",
        netSaleAmount: "100000.00",
        realizedProfit: "40000.00",
        allocatedAmount: "2000.00",
        status: "ELIGIBLE_ACCRUED",
        lastAccountingEntryId: legacyEntryId,
        revision: 1,
      });
    });

    const novOvCleaned = await getZakatSadaqahOverview({ month: "2026-11" });
    expect(novOvCleaned.sadaqahKpi.monthNetPayable).toBe("0.00");
    expect(novOvCleaned.sadaqahKpi.qualifiedInvoicesCount).toBe(0);
    expect(novOvCleaned.sadaqahKpi.totalUnpaidPoolAllMonths).toBe("2000.00");

    // 4) مرتجع تالف لبند أمانة مخصوم بالكامل (returnedTotal = 0.00) يُخصم تلفه من الربح الفعلي للفاتورة
    await withTx(async (tx) => {
      const [supRes] = await tx.insert(s.suppliers).values({
        name: "مودع أمانة",
        supplierKind: "CONSIGNOR",
      });
      const consignorId = extractInsertId(supRes);
      const [prodRes] = await tx.insert(s.products).values({
        name: "سلعة أمانة",
        isConsignment: true,
        consignorId,
      });
      const productId = extractInsertId(prodRes);
      const [varRes] = await tx.insert(s.productVariants).values({
        productId,
        sku: "CONS-ZERO-REF-V1",
        costPrice: "10000.00",
      });
      const variantId = extractInsertId(varRes);

      const invDate = new Date("2026-11-18T10:00:00Z");
      const [invRes] = await tx.insert(s.invoices).values({
        invoiceNumber: "INV-NOV-CONS-DAMAGED-ZERO-REF",
        sourceType: "POS",
        branchId: 1,
        subtotal: "100000.00",
        total: "100000.00",
        costTotal: "60000.00",
        paidAmount: "100000.00",
        returnedTotal: "0.00",
        status: "PAID",
        invoiceDate: invDate,
        paymentDate: invDate,
        paymentMethod: "CASH",
      });
      const consInvId = extractInsertId(invRes);

      await tx.insert(s.invoiceItems).values({
        invoiceId: consInvId,
        variantId,
        quantity: "1.000",
        baseQuantity: 1,
        returnedBaseQuantity: 1,
        returnedRestockedBaseQuantity: 0,
        unitPrice: "0.00",
        unitCost: "10000.00",
        lineCost: "10000.00",
        total: "0.00",
        isGift: false,
      });

      await postEntry(tx, {
        entryType: "SALE",
        branchId: 1,
        invoiceId: consInvId,
        revenue: money(100000),
        cost: money(60000),
        profit: money(40000),
        amount: money(100000),
        entryDate: invDate,
        dedupeKey: `SALE:CONS:${consInvId}`,
      });
      // قيد شراء الأمانة الأصلي ثم عكسه على الفاتورة عند المرتجع التالف (صافي PURCHASE على الفاتورة = 0، لكن التلف 10,000 تتحمله الشركة)
      await postEntry(tx, {
        entryType: "PURCHASE",
        branchId: 1,
        invoiceId: consInvId,
        supplierId: consignorId,
        cost: money(10000),
        amount: money(10000),
        entryDate: invDate,
        dedupeKey: `CONS_PUR:${consInvId}:1`,
      });
      await postEntry(tx, {
        entryType: "PURCHASE",
        branchId: 1,
        invoiceId: consInvId,
        supplierId: consignorId,
        cost: money(-10000),
        amount: money(-10000),
        entryDate: invDate,
        dedupeKey: `CONS_PUR_REV:${consInvId}:1`,
      });

      await syncInvoiceSadaqahInTx(tx, consInvId, OWNER_ACTOR.userId, {
        effectiveDate: invDate,
      });
    });

    // الربح الفعلي بعد خصم تلف الأمانة (40,000 - 10,000 = 30,000) × 5% = 1,500.00 د.ع (بدلاً من 2,000.00)
    const novOvAfterConsDamaged = await getZakatSadaqahOverview({
      month: "2026-11",
    });
    expect(novOvAfterConsDamaged.sadaqahKpi.monthNetPayable).toBe("1500.00");

    // 5) فاتورة دون العتبة الحالية (30,000 <= 50,000) ثم خفض العتبة إلى 20,000 بدون أثر رجعي (retroactiveCurrentMonth: false):
    // تبقى الفاتورة السابقة معفاة (0.00) حتى عند تجهيز المسيّر (prepareMonthlySadaqahRun)، بينما تُحتسب الفاتورة الجديدة فقط!
    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-NOV-BELOW-OLD-THRESHOLD",
      total: "30000.00",
      cost: "20000.00",
      paidAmount: "30000.00",
      status: "PAID",
      effectiveDate: new Date("2026-11-19T10:00:00Z"),
    });
    await upsertSadaqahRule(
      {
        isActive: true,
        mode: "PROFIT_PERCENTAGE",
        minInvoiceAmount: "20000.00",
        ratePercent: "5.00",
        fixedAmount: "0.00",
        retroactiveCurrentMonth: false,
      },
      OWNER_ACTOR,
    );
    await createTestInvoiceWithLedger({
      invoiceNumber: "INV-NOV-AFTER-LOWERED-THRESHOLD",
      total: "30000.00",
      cost: "20000.00",
      paidAmount: "30000.00",
      status: "PAID",
      effectiveDate: new Date("2026-11-22T10:00:00Z"),
    });

    const novPrepared = await prepareMonthlySadaqahRun(
      { month: "2026-11" },
      ACCOUNTANT_ACTOR,
    );
    // 1,500.00 (فاتورة الأمانة) + 500.00 (الفاتورة الجديدة فقط 10,000 × 5%) = 2,000.00 (الفاتورة السابقة 30,000 بقيت 0.00!)
    expect(novPrepared.grossAllocated).toBe("2000.00");
    expect(novPrepared.qualifiedInvoiceCount).toBe(2);
  });

  it("enforces annual October Zakat schedule (2.5775% Sunni/AAOIFI Gregorian rate), idempotent reminders, and no duplicate annual certificate", async () => {
    await seedTestCompany("ACTIVE");

    // 1) التحقق من كشف الجدولة السنوية على مستوى الشركة وإخفائها عن سياق الفرع المحدود
    const companyOv = await getZakatSadaqahOverview({
      month: "2026-11",
      includeCompanyZakat: true,
    });
    expect(companyOv.zakatKpi.annualSchedule).not.toBeNull();
    expect(companyOv.zakatKpi.annualSchedule?.dueMonth).toBe("2027-10");
    expect(companyOv.zakatKpi.annualSchedule?.defaultCalendarType).toBe(
      "GREGORIAN",
    );
    expect(companyOv.zakatKpi.annualSchedule?.defaultRatePercent).toBe("2.5775");

    const branchScopedOv = await getZakatSadaqahOverview({
      month: "2026-11",
      branchId: 1,
      includeCompanyZakat: false,
    });
    expect(branchScopedOv.zakatKpi.annualSchedule).toBeNull();

    // 2) منبه النبضة الصباحية: لا يرسل شيئاً قبل أواخر شهر 9 من عام 2027
    const earlyNoOp = await notifyAnnualZakatDue(new Date(), "2026-11-29");
    expect(earlyNoOp).toEqual({
      created: 0,
      skippedAlreadySent: 0,
      stage: null,
      cycleYear: 2027,
    });

    // 3) في 2027-09-25 يصدر تذكير تحضيري غير مكرر للمالك/الأدمن فقط (دون المحاسب الفرعي)
    const prepFirst = await notifyAnnualZakatDue(new Date(), "2027-09-25");
    expect(prepFirst).toEqual({
      created: 1,
      skippedAlreadySent: 0,
      stage: "PREP_SEPTEMBER",
      cycleYear: 2027,
    });
    const prepDuplicate = await notifyAnnualZakatDue(new Date(), "2027-09-26");
    expect(prepDuplicate).toEqual({
      created: 0,
      skippedAlreadySent: 1,
      stage: "PREP_SEPTEMBER",
      cycleYear: 2027,
    });

    const notifsAfterPrep = await db()
      .select()
      .from(s.appNotifications);
    expect(notifsAfterPrep).toHaveLength(1);
    expect(notifsAfterPrep[0]?.userId).toBe(OWNER_ACTOR.userId);
    expect(notifsAfterPrep[0]?.route).toBe("/zakat-sadaqah?tab=zakat");
    expect(notifsAfterPrep[0]?.requiresAction).toBe(true);

    // 4) عند دخول شهر 10 (2027-10-01) وفي نهايته (2027-10-26) تصدر إشعارات الاستحقاق غير المكررة
    const octOpen = await notifyAnnualZakatDue(new Date(), "2027-10-01");
    expect(octOpen.created).toBe(1);
    expect(octOpen.stage).toBe("OCTOBER_OPEN");

    const octClosing = await notifyAnnualZakatDue(new Date(), "2027-10-26");
    expect(octClosing.created).toBe(1);
    expect(octClosing.stage).toBe("OCTOBER_CLOSING");

    // 5) عند حلول شهر 10 لعام 2027 فعلياً: إصدار واعتماد شهادة الحول بالنسبة الشرعية الميلادية (2.5775%): 20,000,000 × 2.5775% = 515,500.00 د.ع
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2027-10-15T08:00:00Z"));

      const draft1 = await saveZakatAssessmentDraft(
        {
          label: "شهادة زكاة شهر 10 — 2027",
          asOfDate: "2027-10-15",
          calendarType: "GREGORIAN",
          inventoryValuationMode: "SELLING_PRICE",
          equitySourceRole: "RETAINED_EARNINGS",
          goldPrice24kIqd: "100000.00",
        },
        OWNER_ACTOR,
      );
      expect(draft1.assessmentNumber).toBe("ZK-2027-0001");
      expect(draft1.calculation.appliedRatePercent).toBe("2.5775");
      expect(draft1.calculation.zakatDueAmount).toBe("515500.00");

      // مسودة ثانية أنشئت قبل الاعتماد لاختبار حارس الاعتماد المزدوج أيضاً
      vi.setSystemTime(new Date("2027-10-16T08:00:00Z"));
      const draft2BeforeApprove = await saveZakatAssessmentDraft(
        {
          label: "مسودة موازية قبل الاعتماد",
          asOfDate: "2027-10-16",
          calendarType: "GREGORIAN",
          inventoryValuationMode: "SELLING_PRICE",
          equitySourceRole: "RETAINED_EARNINGS",
          goldPrice24kIqd: "100000.00",
        },
        OWNER_ACTOR,
      );
      expect(draft2BeforeApprove.assessmentNumber).toBe("ZK-2027-0002");

      // اختبار التزامن الفعلي لاعتماد مسودتين متوازيتين في نفس اللحظة: تنجح واحدة فقط وترفض الأخرى بـ CONFLICT نظيف بلا Deadlock
      const raceOutcomes = await Promise.allSettled([
        approveZakatAssessment({ id: draft2BeforeApprove.id }, OWNER_ACTOR),
        approveZakatAssessment({ id: draft1.id }, OWNER_ACTOR),
      ]);
      const fulfilled = raceOutcomes.filter((r) => r.status === "fulfilled");
      const rejected = raceOutcomes.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(
        (rejected[0] as PromiseRejectedResult).reason,
      ).toMatchObject({ code: "CONFLICT" });
      const winningCertId = (
        fulfilled[0] as PromiseFulfilledResult<{ id: number; status: string }>
      ).value.id;
      expect(
        (fulfilled[0] as PromiseFulfilledResult<{ id: number; status: string }>)
          .value.status,
      ).toBe("APPROVED");

      // 6) حارس «لا ثِنَى في الصدقة»: يُمنع حفظ مسودة جديدة لنفس الحول 2027 بعد الاعتماد
      vi.setSystemTime(new Date("2027-10-20T08:00:00Z"));
      await expect(
        saveZakatAssessmentDraft(
          {
            label: "محاولة تكرار زكاة 2027",
            asOfDate: "2027-10-20",
            calendarType: "GREGORIAN",
            inventoryValuationMode: "SELLING_PRICE",
            equitySourceRole: "RETAINED_EARNINGS",
            goldPrice24kIqd: "100000.00",
          },
          OWNER_ACTOR,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // 7) إتمام صرف الشهادة بالكامل يُسكت التذكير بقية عام 2027 وحتى حلول تذكير أيلول 2028
      const fullPaid = await disburseZakatAssessment(
        {
          assessmentId: winningCertId,
          branchId: 1,
          beneficiaryName: "مستحقو زكاة دورة تشرين الأول 2027",
          amount: "515500.00",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          clientRequestId: "zakat-oct-2027-full",
        },
        OWNER_ACTOR,
      );
      expect(fullPaid.status).toBe("PAID");

      // 8) حتى مع تراكم > 55 مسودة لاحقة في مطلع 2028، لا تسقط شهادة 2027 المؤداة (PAID) ولا تتحول خطأً إلى OVERDUE
      vi.setSystemTime(new Date("2028-02-10T08:00:00Z"));
      for (let i = 1; i <= 55; i += 1) {
        await saveZakatAssessmentDraft(
          {
            label: `مسودة تجريبية 2028 رقم ${i}`,
            asOfDate: "2028-02-10",
            calendarType: "GREGORIAN",
            inventoryValuationMode: "SELLING_PRICE",
            equitySourceRole: "RETAINED_EARNINGS",
            goldPrice24kIqd: "100000.00",
          },
          OWNER_ACTOR,
        );
      }
      const ovWithManyDrafts = await getZakatSadaqahOverview({
        month: "2028-02",
        includeCompanyZakat: true,
      });
      expect(ovWithManyDrafts.zakatKpi.annualSchedule?.cycleYear).toBe(2028);
      expect(ovWithManyDrafts.zakatKpi.annualSchedule?.cycleState).toBe(
        "UPCOMING",
      );
      const reminderFeb2028 = await notifyAnnualZakatDue(
        new Date(),
        "2028-02-10",
      );
      expect(reminderFeb2028.stage).toBeNull();
      expect(reminderFeb2028.created).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    const silencedAfterPay = await notifyAnnualZakatDue(
      new Date(),
      "2027-11-10",
    );
    expect(silencedAfterPay).toEqual({
      created: 0,
      skippedAlreadySent: 0,
      stage: null,
      cycleYear: 2027,
    });

    const nextYearPrep = await notifyAnnualZakatDue(new Date(), "2028-09-25");
    expect(nextYearPrep).toEqual({
      created: 1,
      skippedAlreadySent: 0,
      stage: "PREP_SEPTEMBER",
      cycleYear: 2028,
    });
  });
});
