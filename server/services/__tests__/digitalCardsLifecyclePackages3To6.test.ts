import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { cancelExpense, createExpense, getExpenseTrace, listExpenses } from "../expenseService";
import { getGiftVoucher } from "../gifts/list";
import { approveGift, cancelOutboundGift, createDigitalOutboundGift, reverseGift } from "../gifts/outbound";
import { createConfirmedExternalPaymentAttemptTx } from "../posExternalPayment";
import {
  digitalPricingBigChangeSource,
  digitalPricingMismatchSource,
} from "../decisions/sources/operationalExtended";
import type { DecisionActor } from "../decisions/types";
import { getFinancialPosition, plSnapshot } from "../reportsFinancialService";
import { closeShift } from "../shiftService";
import { createSupplier } from "../supplierService";
import { withTx } from "../tx";
import { approveVoucher } from "../voucher/approval";
import {
  finalizeService,
  intentService,
  offeringService,
  posCardsService,
  pricingService,
  providerService,
  reviewResolutionService,
  reversalService,
  walletOpsService,
  walletService,
} from "../digitalCards";
import { truncateTables } from "./__testUtils__";

const cashier = { userId: 1, branchId: 1, role: "cashier" as const };
const mgrA = { userId: 2, branchId: 1, role: "manager" as const };
const mgrB = { userId: 3, branchId: 1, role: "manager" as const };
const accountant = { userId: 4, branchId: 1, role: "accountant" as const };
const owner = { userId: 5, branchId: 1, role: "admin" as const, isOwner: true };

const TABLES = [
  "deliveryConsignments",
  "fulfillmentRequestItems",
  "fulfillmentRequests",
  "deliveryParties",
  "externalPaymentAttempts",
  "digitalRefundItems",
  "digitalRefundPayments",
  "digitalIntentSettlements",
  "digitalSaleReviewResolutionItems",
  "digitalSaleReviewResolutions",
  "digitalSaleExecutionClaims",
  "digitalSaleDetails",
  "digitalSaleIntentItems",
  "digitalWalletReservations",
  "digitalSaleIntents",
  "digitalWalletReconciliations",
  "digitalWalletTransactions",
  "digitalPriceChangeReports",
  "digitalCurrentPrices",
  "digitalPriceVersions",
  "digitalPriceBatches",
  "digitalOfferingBranches",
  "digitalOfferings",
  "digitalWallets",
  "digitalProviders",
  "expenseStockItems",
  "expenses",
  "expenseCategories",
  "giftVoucherLines",
  "giftVouchers",
  "giftCampaigns",
  "receipts",
  "inventoryMovements",
  "invoiceItems",
  "invoices",
  "idempotencyKeys",
  "accountingEntries",
  "branchStock",
  "shifts",
  "productPrices",
  "productUnitBarcodes",
  "productUnits",
  "productVariants",
  "productImages",
  "products",
  "auditLogs",
  "studentProfiles",
  "customers",
  "suppliers",
  "categories",
  "users",
  "branches",
];

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set for tests");
  return d;
}

let seq = 0;
const rid = (prefix = "dc-pkg") =>
  `${prefix}-${++seq}-${Math.random().toString(36).slice(2, 10)}`;

async function seedBase() {
  await db().insert(s.branches).values({
    id: 1,
    name: "الفرع الرئيسي",
    code: "MAIN",
    type: "MAIN",
  });
  await db().insert(s.users).values([
    { id: 1, openId: "u-cashier", name: "كاشير", role: "cashier", branchId: 1, loginMethod: "local" },
    { id: 2, openId: "u-mgr-a", name: "مدير أ", role: "manager", branchId: 1, loginMethod: "local" },
    { id: 3, openId: "u-mgr-b", name: "مدير ب", role: "manager", branchId: 1, loginMethod: "local" },
    { id: 4, openId: "u-acc", name: "محاسب", role: "accountant", branchId: 1, loginMethod: "local" },
    { id: 5, openId: "u-owner", name: "المالك", role: "admin", branchId: 1, loginMethod: "local", isOwner: true },
  ]);
  await db().insert(s.shifts).values([
    {
      id: 1,
      branchId: 1,
      userId: 1,
      shiftType: "RETAIL",
      status: "OPEN",
      openingBalance: "500000.00",
    },
    {
      id: 2,
      branchId: 1,
      userId: 1,
      shiftType: "RECEPTION",
      status: "OPEN",
      openingBalance: "500000.00",
    },
  ]);
  // تمويل خزينة الفرع ودرج الوردية لإجراء الفحوص النقدية الحقيقية
  await db().insert(s.receipts).values([
    {
      branchId: 1,
      direction: "IN",
      amount: "50000000.00",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      referenceNumber: "SEED-TREASURY",
      createdBy: 5,
    },
    {
      branchId: 1,
      shiftId: 1,
      direction: "IN",
      amount: "500000.00",
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      referenceNumber: "SEED-DRAWER",
      createdBy: 1,
    },
  ]);
  await db().insert(s.customers).values({
    id: 1,
    name: "عميل معتمد",
    phone: "+9647701234567",
    currentBalance: "0.00",
    creditLimit: "50000.00",
  });
  await db().insert(s.deliveryParties).values({
    id: 1,
    partyType: "COMPANY",
    name: "شركة توصيل بغداد",
    phone: "+9647801112233",
    defaultFee: "5000.00",
    isActive: true,
  });
  // صنف مخزني مادي لاختبار السلة المختلطة في الاستقبال مع التوصيل
  await db().insert(s.products).values({
    id: 500,
    name: "ملزمة فيزياء سادس",
    isActive: true,
    isService: false,
    isBundle: false,
    isConsignment: false,
  });
  await db().insert(s.productVariants).values({
    id: 500,
    productId: 500,
    sku: "PHY-6",
    costPrice: "8000.00",
    isActive: true,
  });
  await db().insert(s.productUnits).values({
    id: 500,
    variantId: 500,
    unitName: "نسخة",
    conversionFactor: "1.0000",
    isBaseUnit: true,
    isActive: true,
  });
  await db().insert(s.productPrices).values({
    productUnitId: 500,
    priceTier: "RETAIL",
    price: "15000.00",
  });
  await db().insert(s.branchStock).values({
    branchId: 1,
    variantId: 500,
    quantity: 20,
  });
}

async function seedPrepaidDigitalCatalog() {
  const { supplierId } = await createSupplier({ name: "مزوّد آسياسيل" }, mgrA);
  const { providerId } = await withTx((tx) =>
    providerService.createProvider(
      tx,
      {
        supplierId,
        providerType: "TELECOM",
        settlementMode: "PREPAID",
        recognitionMode: "PRINCIPAL_GROSS",
        referencePolicy: "OPTIONAL",
        settlementCycle: "ON_DEMAND",
      },
      owner,
    ),
  );
  const { walletId } = await withTx((tx) =>
    walletService.createWallet(
      tx,
      { providerId, branchId: 1, code: "W-MAIN", name: "محفظة الجهاز ١" },
      mgrA,
    ),
  );
  const card = await withTx((tx) =>
    offeringService.createOffering(
      tx,
      {
        providerId,
        offeringType: "TELECOM_CARD",
        name: "كارت 10000",
        requiresStudentData: false,
        pricingMode: "FIXED_MARGIN",
        fixedMargin: "500",
        roundingStep: "250",
        branches: [{ branchId: 1, walletId, isFavorite: true }],
      },
      owner,
    ),
  );
  const sub = await withTx((tx) =>
    offeringService.createOffering(
      tx,
      {
        providerId,
        offeringType: "EDUCATIONAL_SUBSCRIPTION",
        name: "اشتراك منصة تعليمية شهري",
        requiresStudentData: true,
        subscriptionDurationDays: 30,
        pricingMode: "FIXED_MARGIN",
        fixedMargin: "2000",
        roundingStep: "250",
        branches: [{ branchId: 1, walletId, isFavorite: false }],
      },
      owner,
    ),
  );
  const today = new Date().toISOString().slice(0, 10);
  const { batchId } = await withTx((tx) =>
    pricingService.createOrGetDraft(
      tx,
      { branchId: 1, providerId, businessDate: today },
      mgrA,
    ),
  );
  await withTx((tx) =>
    pricingService.saveDraft(
      tx,
      {
        batchId,
        lines: [
          { offeringId: card.offeringId, providerShare: "9500" },
          { offeringId: sub.offeringId, providerShare: "18000" },
        ],
      },
      mgrA,
    ),
  );
  await withTx((tx) => pricingService.publish(tx, { batchId }, mgrA));

  const cards = await posCardsService.listCards(db(), { branchId: 1, providerId });
  const telecomCard = cards.find((c) => c.offeringId === card.offeringId)!;
  const eduCard = cards.find((c) => c.offeringId === sub.offeringId)!;
  return { supplierId, providerId, walletId, telecomCard, eduCard, today };
}

beforeEach(async () => {
  await truncateTables(TABLES);
  seq = 0;
  await seedBase();
});

describe.sequential("Packages 3–6 — دورة الحياة المتكاملة للبطاقات والاشتراكات الرقمية", () => {
  it("Package 3: يدعم شحن المحفظة بمسارات التمويل الأربعة وتعدد المطابقات اليومية وحل قفل #2 وتطابق P&L بصفر انحراف", async () => {
    const { supplierId, walletId, today } = await seedPrepaidDigitalCatalog();

    // 1) شحن آجل على ذمّة المزوّد (CREDIT -> DR DIGITAL_WALLET / CR AP + رصيد المورّد)
    const creditDep = await withTx((tx) =>
      walletOpsService.deposit(
        tx,
        {
          walletId,
          amount: "100000.00",
          fundingSource: "CREDIT",
          paymentMethod: "CREDIT",
          clientRequestId: rid("dep-credit"),
        },
        mgrA,
      ),
    );
    expect(creditDep.pendingApproval).toBe(false);
    expect(creditDep.balanceAfter).toBe("100000.00");
    const [supAfterCredit] = await db()
      .select()
      .from(s.suppliers)
      .where(eq(s.suppliers.id, supplierId));
    expect(supAfterCredit.currentBalance).toBe("100000.00");

    // 2) شحن من درج الوردية المفتوحة (DRAWER)
    const drawerDep = await withTx((tx) =>
      walletOpsService.deposit(
        tx,
        {
          walletId,
          amount: "25000.00",
          fundingSource: "DRAWER",
          cashBucket: "DRAWER",
          shiftId: 1,
          clientRequestId: rid("dep-drawer"),
        },
        mgrA,
      ),
    );
    expect(drawerDep.pendingApproval).toBe(false);
    expect(drawerDep.balanceAfter).toBe("125000.00");

    // 3) شحن من الخزينة (TREASURY)
    const treasuryDep = await withTx((tx) =>
      walletOpsService.deposit(
        tx,
        {
          walletId,
          amount: "30000.00",
          fundingSource: "TREASURY",
          paymentMethod: "CASH",
          clientRequestId: rid("dep-treasury"),
        },
        mgrA,
      ),
    );
    expect(treasuryDep.pendingApproval).toBe(true);
    await approveVoucher(treasuryDep.receiptId!, owner);

    // 4) شحن بتحويل/بطاقة (TRANSFER — تنفيذ فوري بمرجع الحوالة)
    const transferDep = await withTx((tx) =>
      walletOpsService.deposit(
        tx,
        {
          walletId,
          amount: "45000.00",
          fundingSource: "TRANSFER",
          paymentMethod: "TRANSFER",
          referenceNumber: "TR-2026-001",
          clientRequestId: rid("dep-transfer"),
        },
        mgrA,
      ),
    );
    expect(transferDep.pendingApproval).toBe(false);
    expect(transferDep.balanceAfter).toBe("200000.00");

    const [wAfter4] = await db()
      .select()
      .from(s.digitalWallets)
      .where(eq(s.digitalWallets.id, walletId));
    expect(wAfter4.currentBalance).toBe("200000.00");

    // 5) أكثر من مطابقة في نفس اليوم (تبديل شفت / إعادة عدّ) + منع أكثر من VARIANCE_OPEN متزامنة
    const rec1 = await withTx((tx) =>
      walletOpsService.reconcile(
        tx,
        { walletId, businessDate: today, actualBalance: "200000.00", notes: "شفت صباحي مطابق" },
        mgrA,
      ),
    );
    expect(rec1.status).toBe("MATCHED");

    const rec2 = await withTx((tx) =>
      walletOpsService.reconcile(
        tx,
        { walletId, businessDate: today, actualBalance: "198000.00", notes: "شفت مسائي — فرق 2000" },
        mgrA,
      ),
    );
    expect(rec2.status).toBe("VARIANCE_OPEN");
    expect(rec2.variance).toBe("-2000.00");

    await expect(
      withTx((tx) =>
        walletOpsService.reconcile(
          tx,
          { walletId, businessDate: today, actualBalance: "197000.00" },
          mgrB,
        ),
      ),
    ).rejects.toThrow(/فرق مطابقة مفتوح/);

    // 6) سيناريو قفل #2: طلب تصحيح معلّق بمبلغ مختلف يحجز المحفظة، يظهر في listPendingAdjustments، ويسحبه صاحبه أو يرفضه مدير آخر مع حفظ السبب
    const blockingAdj = await withTx((tx) =>
      walletOpsService.requestAdjustment(
        tx,
        {
          walletId,
          amount: "500.00",
          direction: "IN",
          reason: "طلب قديم غير مطابق",
          clientRequestId: rid("adj-block"),
        },
        mgrA,
      ),
    );
    const pendingList = await walletOpsService.listPendingAdjustments(db(), { walletId });
    expect(pendingList).toHaveLength(1);
    expect(pendingList[0].id).toBe(blockingAdj.transactionId);

    // سحب الطلب من قِبل المنشئ نفسه يفكّ القفل
    await withTx((tx) =>
      walletOpsService.withdrawAdjustment(
        tx,
        { transactionId: blockingAdj.transactionId },
        mgrA,
      ),
    );
    expect(await walletOpsService.listPendingAdjustments(db(), { walletId })).toHaveLength(0);

    // طلب آخر يُرفض من مدير ثانٍ مع حفظ سبب الرفض في السجل
    const rejectedAdj = await withTx((tx) =>
      walletOpsService.requestAdjustment(
        tx,
        {
          walletId,
          amount: "750.00",
          direction: "OUT",
          reason: "طلب خاطئ",
          clientRequestId: rid("adj-rej"),
        },
        mgrA,
      ),
    );
    await withTx((tx) =>
      walletOpsService.rejectAdjustment(
        tx,
        { transactionId: rejectedAdj.transactionId, reason: "المبلغ الصحيح في التقرير هو 2000" },
        mgrB,
      ),
    );
    const [rejRow] = await db()
      .select()
      .from(s.digitalWalletTransactions)
      .where(eq(s.digitalWalletTransactions.id, rejectedAdj.transactionId));
    expect(rejRow.status).toBe("REVERSED");
    expect(rejRow.notes).toContain("المبلغ الصحيح في التقرير هو 2000");

    // 7) اعتماد وتصحيح الرصيد وإغلاق المطابقة بخطوة ذرية واحدة للمالك (isOwner)
    const ownerFix = await withTx((tx) =>
      walletOpsService.requestAdjustment(
        tx,
        {
          walletId,
          amount: "2000.00",
          direction: "OUT",
          reason: "تصحيح فرق تقرير الجهاز المسائي",
          clientRequestId: rid("adj-owner"),
          reconciliationId: rec2.reconciliationId,
        },
        owner,
      ),
    );
    expect(ownerFix.autoApproved).toBe(true);
    expect(ownerFix.balanceAfter).toBe("198000.00");

    const [closedRec] = await db()
      .select()
      .from(s.digitalWalletReconciliations)
      .where(eq(s.digitalWalletReconciliations.id, rec2.reconciliationId));
    expect(closedRec.status).toBe("RESOLVED");

    // 8) تطابق P&L (LEGACY_DERIVED) مع الميزانية العمومية ورصيد أصل المحفظة بصفر انحراف (0.00)
    const pl = await plSnapshot("2020-01-01", "2030-12-31", 1);
    const bs = await getFinancialPosition({ branchId: 1, verify: true });
    expect(Number(pl.netProfit).toFixed(2)).toBe("-2000.00");
    expect(Number(bs.digitalWalletAsset).toFixed(2)).toBe("198000.00");
    expect(Number(bs.apCredit).toFixed(2)).toBe("100000.00");
    expect(bs.apReconciled).toBe(true);
  });

  it("Package 4: يدعم البيع بالآجل بلا وردية والعكس بإشعار دائن للعميل وتعديل بيانات المشترك وسجل الاشتراكات", async () => {
    const { walletId, eduCard } = await seedPrepaidDigitalCatalog();
    await db()
      .update(s.digitalWallets)
      .set({ currentBalance: "100000.00" })
      .where(eq(s.digitalWallets.id, walletId));

    // preflight يتحقق من حد الائتمان (creditLimit = 50,000) ويرفض ما يتجاوزه
    await expect(
      posCardsService.preflightSale(db(), {
        branchId: 1,
        paymentMethod: "CREDIT",
        customerId: 1,
        expectedTotal: "60000.00",
        lines: [
          {
            offeringId: eduCard.offeringId,
            priceVersionId: eduCard.priceVersionId!,
            expectedSellPrice: "60000.00",
            providerReference: "SUB-OVER",
          },
        ],
      }),
    ).rejects.toThrow();

    // بيع اشتراك تعليمي بالآجل بدون وردية مفتوحة (shiftId: null) لعميل معتمد
    const reqKey = rid("credit-sub");
    const prep = await withTx((tx) =>
      intentService.prepare(
        tx,
        {
          clientRequestId: reqKey,
          branchId: 1,
          shiftId: null,
          paymentMethod: "CREDIT",
          cartFingerprint: "fp-credit-sub",
          customerId: 1,
          sourceType: "POS",
          lines: [
            {
              lineKey: "sub-1",
              offeringId: eduCard.offeringId,
              priceVersionId: eduCard.priceVersionId!,
              expectedSellPrice: eduCard.sellPrice!,
              providerReference: "SUB-REF-100",
              student: {
                studentName: "أحمد علي",
                studentPhone: "07701112233",
              },
            },
          ],
        },
        accountant,
      ),
    );
    const [item] = await db()
      .select()
      .from(s.digitalSaleIntentItems)
      .where(eq(s.digitalSaleIntentItems.intentId, prep.intentId));
    const claim = await withTx((tx) =>
      intentService.claimExecution(
        tx,
        { intentId: prep.intentId, intentItemId: Number(item.id), claimToken: rid("claim") },
        accountant,
      ),
    );
    await withTx((tx) =>
      intentService.markExecution(
        tx,
        {
          intentId: prep.intentId,
          intentItemId: Number(item.id),
          claimToken: claim.claimToken,
          status: "SUCCESS",
          providerReference: "SUB-REF-100",
        },
        accountant,
      ),
    );
    const fin = await withTx((tx) =>
      finalizeService.finalize(
        tx,
        {
          intentId: prep.intentId,
          clientRequestId: reqKey,
          paymentAmount: "0.00",
          paymentMethod: "CREDIT",
          customerId: 1,
        },
        accountant,
      ),
    );
    expect(fin.invoiceId).toBeGreaterThan(0);

    const [custAfterSale] = await db()
      .select()
      .from(s.customers)
      .where(eq(s.customers.id, 1));
    expect(custAfterSale.currentBalance).toBe("20000.00");

    // سجل الاشتراكات والتجديد يعيد الاشتراك بحالة ACTIVE وتاريخ الانتهاء
    const subs = await finalizeService.listSubscriptions(db(), {
      branchId: 1,
      q: "SUB-REF-100",
    });
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      invoiceId: fin.invoiceId,
      offeringId: eduCard.offeringId,
      studentName: "أحمد علي",
      status: "ACTIVE",
    });
    expect(subs[0].expiresAt).not.toBeNull();

    // تعديل غير مالي لبيانات المشترك والرقم المرجعي مع حفظ سجل التدقيق وتحديث refKey
    await withTx((tx) =>
      finalizeService.updateDetailMetadata(
        tx,
        {
          detailId: subs[0].detailId,
          invoiceId: fin.invoiceId,
          studentName: "أحمد علي حسن",
          studentPhone: "07809998877",
          providerReference: "SUB-REF-101",
          reason: "تصحيح رقم هاتف المشترك والمرجع",
        },
        mgrA,
        1,
      ),
    );
    const subsUpdated = await finalizeService.listSubscriptions(db(), {
      branchId: 1,
      q: "SUB-REF-101",
    });
    expect(subsUpdated).toHaveLength(1);
    expect(subsUpdated[0].studentName).toBe("أحمد علي حسن");

    // عكس الاشتراك الآجل عبر CUSTOMER_CREDIT يصفّر ذمّة العميل ويعيد رصيد المحفظة
    await withTx((tx) =>
      reversalService.approveReversal(
        tx,
        {
          invoiceId: fin.invoiceId,
          detailIds: [subs[0].detailId],
          reason: "إلغاء الاشتراك من المزوّد وإعادة الحصة",
          refund: { method: "CUSTOMER_CREDIT" },
        },
        mgrB,
      ),
    );
    const [custAfterRev] = await db()
      .select()
      .from(s.customers)
      .where(eq(s.customers.id, 1));
    expect(custAfterRev.currentBalance).toBe("0.00");
    const [wAfterRev] = await db()
      .select()
      .from(s.digitalWallets)
      .where(eq(s.digitalWallets.id, walletId));
    expect(wAfterRev.currentBalance).toBe("100000.00");
  });

  it("Package 4: يدعم بيع الاستقبال بالدفع عند الاستلام والتوصيل بشرط (العربون >= قيمة الكروت) وعكس النقدي من درج الوردية المفتوحة", async () => {
    const { walletId, telecomCard } = await seedPrepaidDigitalCatalog();
    await db()
      .update(s.digitalWallets)
      .set({ currentBalance: "100000.00" })
      .where(eq(s.digitalWallets.id, walletId));

    // 1) يرفض الاستقبال COD حين يكون العربون المدفوع مقدماً (5,000) أقل من سعر بيع الكارت (10,000)
    await expect(
      withTx((tx) =>
        intentService.prepare(
          tx,
          {
            clientRequestId: rid("rec-cod-low"),
            branchId: 1,
            shiftId: 2,
            paymentMethod: "CASH",
            cartFingerprint: "fp-cod-low",
            customerId: 1,
            sourceType: "RECEPTION",
            sourcePayload: {
              version: 1,
              contactName: "عميل معتمد",
              contactPhone: "+9647701234567",
              paymentMode: "COD",
              depositAmount: "5000.00",
              delivery: {
                partyId: 1,
                fee: "5000",
                feeCollection: "COURIER",
                recipientName: "عميل معتمد",
                recipientPhone: "+9647701234567",
                address: "بغداد - المنصور",
              },
            },
            regularLines: [
              {
                lineKey: "reg-book-1",
                variantId: 500,
                productUnitId: 500,
                quantity: "1",
                unitPriceOverride: "15000.00",
              },
            ],
            lines: [
              {
                lineKey: "dig-card-1",
                offeringId: telecomCard.offeringId,
                priceVersionId: telecomCard.priceVersionId!,
                expectedSellPrice: telecomCard.sellPrice!,
                providerReference: "COD-LOW-1",
              },
            ],
          },
          cashier,
        ),
      ),
    ).rejects.toThrow(/عربون|مقدماً/);

    // 2) ينجح الاستقبال COD مع إسناد شحنة التوصيل حين يغطي العربون (10,000) قيمة الكارت بالكامل والباقي (15,000) عند الاستلام
    const codKey = rid("rec-cod-ok");
    const prepCod = await withTx((tx) =>
      intentService.prepare(
        tx,
        {
          clientRequestId: codKey,
          branchId: 1,
          shiftId: 2,
          paymentMethod: "CASH",
          cartFingerprint: "fp-cod-ok",
          customerId: 1,
          sourceType: "RECEPTION",
          sourcePayload: {
            version: 1,
            contactName: "عميل معتمد",
            contactPhone: "+9647701234567",
            paymentMode: "COD",
            depositAmount: "10000.00",
            delivery: {
              partyId: 1,
              fee: "5000",
              feeCollection: "COURIER",
              recipientName: "عميل معتمد",
              recipientPhone: "+9647701234567",
              address: "بغداد - المنصور",
              externalTrackingRef: "WB-2026-999",
            },
          },
          regularLines: [
            {
              lineKey: "reg-book-1",
              variantId: 500,
              productUnitId: 500,
              quantity: "1",
              unitPriceOverride: "15000.00",
            },
          ],
          lines: [
            {
              lineKey: "dig-card-1",
              offeringId: telecomCard.offeringId,
              priceVersionId: telecomCard.priceVersionId!,
              expectedSellPrice: telecomCard.sellPrice!,
              providerReference: "COD-OK-1",
            },
          ],
        },
        cashier,
      ),
    );
    const [codItem] = await db()
      .select()
      .from(s.digitalSaleIntentItems)
      .where(eq(s.digitalSaleIntentItems.intentId, prepCod.intentId));
    const codClaim = await withTx((tx) =>
      intentService.claimExecution(
        tx,
        { intentId: prepCod.intentId, intentItemId: Number(codItem.id), claimToken: rid("claim-cod") },
        cashier,
      ),
    );
    await withTx((tx) =>
      intentService.markExecution(
        tx,
        {
          intentId: prepCod.intentId,
          intentItemId: Number(codItem.id),
          claimToken: codClaim.claimToken,
          status: "SUCCESS",
          providerReference: "COD-OK-1",
        },
        cashier,
      ),
    );
    const finCod = await withTx((tx) =>
      finalizeService.finalize(
        tx,
        {
          intentId: prepCod.intentId,
          clientRequestId: codKey,
          paymentAmount: "10000.00",
          paymentMethod: "CASH",
          customerId: 1,
        },
        cashier,
      ),
    );
    expect(finCod.consignmentId).toBeGreaterThan(0);
    expect(finCod.consignmentNumber).toBeTruthy();

    const [invCod] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, finCod.invoiceId));
    expect(invCod.total).toBe("25000.00");
    expect(invCod.paidAmount).toBe("10000.00");
    expect(invCod.hasDelivery).toBe(true);

    const [consignment] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, finCod.consignmentId!));
    expect(consignment.invoiceId).toBe(finCod.invoiceId);

    // 3) عكس الكرت النقدي يصرف من درج الوردية المفتوحة (DRAWER) لا من الخزينة
    const [codDetail] = await db()
      .select()
      .from(s.digitalSaleDetails)
      .where(eq(s.digitalSaleDetails.invoiceId, finCod.invoiceId));
    const revView = await reversalService.reversibleDetails(db(), finCod.invoiceId, 1, {
      detailIds: [Number(codDetail.id)],
      kind: "REVERSED",
      actor: mgrA,
    });
    expect(revView[0]?.refundQuote?.openDrawerShiftId).toBe(2);

    await withTx((tx) =>
      reversalService.approveReversal(
        tx,
        {
          invoiceId: finCod.invoiceId,
          detailIds: [Number(codDetail.id)],
          reason: "عكس الكرت مع رد من الدرج",
          refund: { method: "CASH", cashBucket: "DRAWER", shiftId: 2 },
        },
        mgrA,
      ),
    );
    const outReceipts = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.invoiceId, finCod.invoiceId));
    const refundReceipt = outReceipts.find((r) => r.direction === "OUT");
    expect(refundReceipt).toBeDefined();
    expect(refundReceipt?.cashBucket).toBe("DRAWER");
    expect(Number(refundReceipt?.shiftId)).toBe(2);
  });

  it("Packages 5 & 6: يدعم صرف الهدايا والنثرية التشغيلية (محاسب فما فوق) وعكسهما وحجب التكلفة وإغلاق الوردية بعد تسليم المراجعة", async () => {
    const { walletId, telecomCard } = await seedPrepaidDigitalCatalog();
    await db()
      .update(s.digitalWallets)
      .set({ currentBalance: "100000.00" })
      .where(eq(s.digitalWallets.id, walletId));
    await db().insert(s.expenseCategories).values({
      id: 1,
      name: "اشتراكات واتصالات تشغيلية",
      bucket: "SUPPLIES",
      isActive: true,
      sortOrder: 1,
    });

    // 1) الهدايا الرقمية: الكاشير ممنوع، والمحاسب مخوّل وتُخصم حصة المزوّد (9,500) ذرياً وتُحجب التكلفة عن غير المخوّلين
    await expect(
      createDigitalOutboundGift(
        {
          branchId: 1,
          reason: "محاولة كاشير",
          clientRequestId: rid("gift-cashier"),
          digitalLines: [
            {
              offeringId: telecomCard.offeringId,
              priceVersionId: telecomCard.priceVersionId!,
              providerReference: "GFT-BLOCKED",
            },
          ],
        },
        cashier,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const giftRes = await createDigitalOutboundGift(
      {
        branchId: 1,
        customerId: 1,
        reason: "هدية ترويجية لعميل مميز",
        clientRequestId: rid("gift-acc"),
        digitalLines: [
          {
            offeringId: telecomCard.offeringId,
            priceVersionId: telecomCard.priceVersionId!,
            providerReference: "GFT-OK-1",
          },
        ],
      },
      accountant,
    );
    expect(giftRes.status).toBe("DELIVERED");

    const [wAfterGift] = await db()
      .select()
      .from(s.digitalWallets)
      .where(eq(s.digitalWallets.id, walletId));
    expect(wAfterGift.currentBalance).toBe("90500.00");

    // حجب التكلفة في getGiftVoucher عند redactCost: true مع إبقاء الرقم المرجعي للكرت ظاهراً للطباعة
    const redactedVoucher = await getGiftVoucher(
      { scopedBranchId: 1, redactCost: true },
      giftRes.giftVoucherId,
    );
    expect(redactedVoucher).not.toBeNull();
    expect(redactedVoucher?.totalCost).toBeUndefined();
    expect("lineCost" in (redactedVoucher?.lines[0] ?? {})).toBe(false);
    expect(redactedVoucher?.lines[0]?.providerReference).toBe("GFT-OK-1");

    // 2) النثرية الرقمية (source = DIGITAL): الكاشير ممنوع، والمحاسب يصرفها بصفر حركة نقدية وبصفر تحذيرات تدقيق
    await expect(
      createExpense(
        {
          branchId: 1,
          category: "SUPPLIES",
          expenseCategoryId: 1,
          amount: "0",
          paymentMethod: "CASH",
          source: "DIGITAL",
          stockReason: "INTERNAL_USE",
          digitalItems: [
            {
              offeringId: telecomCard.offeringId,
              priceVersionId: telecomCard.priceVersionId!,
              providerReference: "EXP-BLOCKED",
            },
          ],
          clientRequestId: rid("exp-cashier"),
        },
        cashier,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const expRes = await createExpense(
      {
        branchId: 1,
        category: "SUPPLIES",
        expenseCategoryId: 1,
        amount: "0",
        paymentMethod: "CASH",
        source: "DIGITAL",
        stockReason: "INTERNAL_USE",
        description: "شحن خط إنترنت الفرع",
        payee: "إدارة الفرع",
        digitalItems: [
          {
            offeringId: telecomCard.offeringId,
            priceVersionId: telecomCard.priceVersionId!,
            providerReference: "EXP-OK-1",
          },
        ],
        clientRequestId: rid("exp-acc"),
      },
      accountant,
    );
    expect(expRes.receiptId).toBeNull();

    const [wAfterExp] = await db()
      .select()
      .from(s.digitalWallets)
      .where(eq(s.digitalWallets.id, walletId));
    expect(wAfterExp.currentBalance).toBe("81000.00");

    const listedFull = await listExpenses({ branchId: 1, source: "DIGITAL", canSeeCost: true });
    expect(listedFull.rows).toHaveLength(1);
    expect(listedFull.rows[0]).toMatchObject({
      id: expRes.expenseId,
      source: "DIGITAL",
      fundingKind: "DIGITAL",
      amount: "9500.00",
      needsAudit: false,
      integrityWarnings: [],
    });

    // حجب الكلفة لمن لا يملك purchaseCost
    const listedRedacted = await listExpenses({ branchId: 1, source: "DIGITAL", canSeeCost: false });
    expect(listedRedacted.rows[0].amount).toBe("0.00");
    const traceRedacted = await getExpenseTrace(expRes.expenseId, { branchId: 1, canSeeCost: false });
    expect(traceRedacted?.expense.amount).toBe("0.00");
    expect(traceRedacted?.ledgerEntries).toHaveLength(0);

    // تطابق P&L بعد الهدية (-9,500) والنثرية الرقمية (-9,500) = -19,000 دون ازدواج احتساب
    const plMid = await plSnapshot("2020-01-01", "2030-12-31", 1);
    expect(Number(plMid.netProfit).toFixed(2)).toBe("-19000.00");

    // عكس الهدية وإلغاء النثرية يعيدان رصيد المحفظة إلى 100,000 وصافي الربح إلى 0.00
    await reverseGift({ giftId: giftRes.giftVoucherId, reason: "عكس هدية الكرت" }, mgrA);
    await cancelExpense(expRes.expenseId, mgrB);

    const [wRestored] = await db()
      .select()
      .from(s.digitalWallets)
      .where(eq(s.digitalWallets.id, walletId));
    expect(wRestored.currentBalance).toBe("100000.00");
    const plRestored = await plSnapshot("2020-01-01", "2030-12-31", 1);
    expect(Number(plRestored.netProfit).toFixed(2)).toBe("0.00");

    // 3) فك تعليق إغلاق الوردية: عملية غير محسومة تمنع الإغلاق قبل التسليم للمراجعة، وتسمح بالإغلاق بعد تسجيل طلب قرار المراجعة
    const stuckPrep = await withTx((tx) =>
      intentService.prepare(
        tx,
        {
          clientRequestId: rid("stuck-shift"),
          branchId: 1,
          shiftId: 1,
          paymentMethod: "CASH",
          cartFingerprint: "fp-stuck",
          lines: [
            {
              lineKey: "stuck-1",
              offeringId: telecomCard.offeringId,
              priceVersionId: telecomCard.priceVersionId!,
              expectedSellPrice: telecomCard.sellPrice!,
              providerReference: "STUCK-REF-1",
            },
          ],
        },
        cashier,
      ),
    );
    const [stuckItem] = await db()
      .select()
      .from(s.digitalSaleIntentItems)
      .where(eq(s.digitalSaleIntentItems.intentId, stuckPrep.intentId));
    const stuckClaim = await withTx((tx) =>
      intentService.claimExecution(
        tx,
        { intentId: stuckPrep.intentId, intentItemId: Number(stuckItem.id), claimToken: rid("claim-stuck") },
        cashier,
      ),
    );
    await withTx((tx) =>
      intentService.markExecution(
        tx,
        {
          intentId: stuckPrep.intentId,
          intentItemId: Number(stuckItem.id),
          claimToken: stuckClaim.claimToken,
          status: "UNKNOWN",
        },
        cashier,
      ),
    );

    // قبل رفع طلب قرار المراجعة: يُرفض إغلاق الوردية
    await expect(
      closeShift({ shiftId: 1, countedCash: "1000000.00" }, cashier),
    ).rejects.toThrow(/بيع رقمي/);

    // بعد رفع طلب قرار المراجعة وتوثيق العهدة: يُسمح بإغلاق الوردية دون شلل
    await withTx((tx) =>
      reviewResolutionService.requestResolution(
        tx,
        {
          intentId: stuckPrep.intentId,
          decision: "CANCEL_NO_ISSUE",
          reason: "طوبق تقرير جهاز المزوّد ولم يصدر الكرت",
          items: [{ intentItemId: Number(stuckItem.id), outcome: "NOT_ISSUED" }],
        },
        mgrA,
      ),
    );

    await closeShift(
      { shiftId: 1, countedCash: "1000000.00" },
      cashier,
    );
    const [closedShiftRow] = await db()
      .select({ status: s.shifts.status })
      .from(s.shifts)
      .where(eq(s.shifts.id, 1));
    expect(closedShiftRow.status).toBe("CLOSED");
  });

  it("Adversarial Edge Cases: POSTPAID هدايا/نثرية، مناعة الهدايا المعلّقة (>50k) من expireStaleIntents/cancelIntent، حجب التكلفة في MyWork، وفك تعليق الوردية بعد انتهاء مطالبة التنفيذ، واستقبال COD بعربون بطاقة", async () => {
    const { walletId, telecomCard, eduCard, today } = await seedPrepaidDigitalCatalog();
    await db()
      .update(s.digitalWallets)
      .set({ currentBalance: "200000.00" })
      .where(eq(s.digitalWallets.id, walletId));
    await db().insert(s.expenseCategories).values({
      id: 1,
      name: "قرطاسية واتصالات",
      bucket: "SUPPLIES",
      isActive: true,
      sortOrder: 1,
    });

    // (أ) مزوّد POSTPAID: صرف هدية ونثرية رقمية ثم عكسهما يُصفّر ذمة المورّد والربح/الخسارة
    const { supplierId: postSupId } = await createSupplier({ name: "مزوّد آجل اشتراكات" }, mgrA);
    const { providerId: postProvId } = await withTx((tx) =>
      providerService.createProvider(
        tx,
        {
          supplierId: postSupId,
          providerType: "EDUCATIONAL",
          settlementMode: "POSTPAID",
          recognitionMode: "PRINCIPAL_GROSS",
          referencePolicy: "REQUIRED",
          settlementCycle: "MONTHLY",
        },
        owner,
      ),
    );
    const postOff = await withTx((tx) =>
      offeringService.createOffering(
        tx,
        {
          providerId: postProvId,
          offeringType: "EDUCATIONAL_SUBSCRIPTION",
          name: "اشتراك آجل",
          requiresStudentData: true,
          subscriptionDurationDays: 30,
          pricingMode: "FIXED_MARGIN",
          fixedMargin: "2000",
          roundingStep: "250",
          branches: [{ branchId: 1, walletId: null, isFavorite: false }],
        },
        owner,
      ),
    );
    const { batchId: postBatchId } = await withTx((tx) =>
      pricingService.createOrGetDraft(tx, { branchId: 1, providerId: postProvId, businessDate: today }, mgrA),
    );
    await withTx((tx) =>
      pricingService.saveDraft(
        tx,
        { batchId: postBatchId, lines: [{ offeringId: postOff.offeringId, providerShare: "12000" }] },
        mgrA,
      ),
    );
    await withTx((tx) => pricingService.publish(tx, { batchId: postBatchId }, mgrA));
    const [postCard] = await posCardsService.listCards(db(), { branchId: 1, providerId: postProvId });

    const postGift = await createDigitalOutboundGift(
      {
        branchId: 1,
        customerId: 1,
        reason: "تجربة منصة آجلة",
        digitalLines: [
          {
            offeringId: postCard.offeringId,
            priceVersionId: postCard.priceVersionId!,
            providerReference: "POST-GFT-1",
            student: {
              studentName: "طالب منحة",
              studentPhone: "+9647710001122",
            },
          },
        ],
      },
      accountant,
    );
    expect(postGift.status).toBe("DELIVERED");

    const postExp = await createExpense(
      {
        branchId: 1,
        category: "SUPPLIES",
        expenseCategoryId: 1,
        amount: "0",
        paymentMethod: "CASH",
        source: "DIGITAL",
        stockReason: "INTERNAL_USE",
        description: "اشتراك آجل تشغيلي",
        digitalItems: [
          {
            offeringId: postCard.offeringId,
            priceVersionId: postCard.priceVersionId!,
            providerReference: "POST-EXP-1",
            student: {
              studentName: "مشرف فرع",
              studentPhone: "+9647710003344",
            },
          },
        ],
        clientRequestId: rid("post-exp"),
      },
      accountant,
    );

    const [supMid] = await db().select().from(s.suppliers).where(eq(s.suppliers.id, postSupId));
    expect(supMid.currentBalance).toBe("24000.00");

    await reverseGift({ giftId: postGift.giftVoucherId, reason: "عكس هدية آجلة" }, mgrA);
    await cancelExpense(postExp.expenseId, mgrB);

    const [supZero] = await db().select().from(s.suppliers).where(eq(s.suppliers.id, postSupId));
    expect(supZero.currentBalance).toBe("0.00");

    // (ب) هدية رقمية PREPAID فوق حد الاعتماد (> 50,000 د.ع): محصّنة ضد expireStaleIntents و cancelIntent
    const pendingGift = await createDigitalOutboundGift(
      {
        branchId: 1,
        customerId: 1,
        reason: "هدية فوق سقف الاعتماد الفوري",
        digitalLines: Array.from({ length: 6 }, (_, idx) => ({
          offeringId: telecomCard.offeringId,
          priceVersionId: telecomCard.priceVersionId!,
          providerReference: `BIG-GFT-${idx + 1}`,
        })),
      },
      accountant,
    );
    expect(pendingGift.status).toBe("PENDING_APPROVAL");
    const [pendingIntentRow] = await db()
      .select()
      .from(s.digitalSaleIntents)
      .where(eq(s.digitalSaleIntents.clientRequestId, `GIFT_VOUCHER:${pendingGift.giftVoucherId}`));
    const pendingIntentId = Number(pendingIntentRow.id);

    // تقديم وقت انتهاء النية إلى الماضي ومحاولة كنسها أو إلغائها مباشرة من POS
    await db()
      .update(s.digitalSaleIntents)
      .set({ expiresAt: new Date("2020-01-01T00:00:00.000Z") })
      .where(eq(s.digitalSaleIntents.id, pendingIntentId));

    const sweepRes = await withTx((tx) => intentService.expireStaleIntents(tx, new Date()));
    expect(sweepRes.expired).toBe(0);

    await expect(
      withTx((tx) =>
        intentService.cancelIntent(tx, { intentId: pendingIntentId, reason: "محاولة إلغاء POS" }, mgrA),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const [wReserved] = await db().select().from(s.digitalWallets).where(eq(s.digitalWallets.id, walletId));
    expect(wReserved.reservedBalance).toBe("57000.00");

    // اعتماد الهدية يستهلك الحجز ويُبقي مخزون GL متطابقاً مع المخزون المادي فقط (160,000.00 = 20 × 8,000)
    const approvedGift = await approveGift(pendingGift.giftVoucherId, owner);
    expect(approvedGift.status).toBe("DELIVERED");

    const [wAfterApprove] = await db().select().from(s.digitalWallets).where(eq(s.digitalWallets.id, walletId));
    expect(wAfterApprove.currentBalance).toBe("143000.00");
    expect(wAfterApprove.reservedBalance).toBe("0.00");

    const bsAfterApprove = await getFinancialPosition({ branchId: 1, verify: true });
    expect(Number(bsAfterApprove.inventory).toFixed(2)).toBe("160000.00");

    // هدية معلّقة ثانية تُلغى عبر cancelOutboundGift وتسجّل هوية الملغي الحقيقية (وليس 1)
    const pendingGift2 = await createDigitalOutboundGift(
      {
        branchId: 1,
        customerId: 1,
        reason: "هدية ستُلغى قبل التسليم",
        digitalLines: Array.from({ length: 6 }, (_, idx) => ({
          offeringId: telecomCard.offeringId,
          priceVersionId: telecomCard.priceVersionId!,
          providerReference: `CANCEL-GFT-${idx + 1}`,
        })),
      },
      accountant,
    );
    expect(pendingGift2.status).toBe("PENDING_APPROVAL");
    const [pendingIntent2Row] = await db()
      .select()
      .from(s.digitalSaleIntents)
      .where(eq(s.digitalSaleIntents.clientRequestId, `GIFT_VOUCHER:${pendingGift2.giftVoucherId}`));
    await cancelOutboundGift(pendingGift2.giftVoucherId, mgrB, "عدول قبل التسليم");

    const [releasedItemRow] = await db()
      .select()
      .from(s.digitalSaleIntentItems)
      .where(eq(s.digitalSaleIntentItems.intentId, Number(pendingIntent2Row.id)));
    expect(releasedItemRow.confirmedBy).toBe(mgrB.userId);

    // (ج) حجب التكلفة في مصادر القرار (MyWork) عند منع purchaseCost
    await withTx((tx) =>
      pricingService.reportMismatch(
        tx,
        {
          branchId: 1,
          offeringId: telecomCard.offeringId,
          reportedProviderShare: "9700",
          notes: "فرق في خصم جهاز المزوّد",
        },
        cashier,
      ),
    );
    const { batchId: bigBatchId } = await withTx((tx) =>
      pricingService.createOrGetDraft(
        tx,
        { branchId: 1, providerId: telecomCard.providerId, businessDate: today },
        mgrA,
      ),
    );
    await withTx((tx) =>
      pricingService.saveDraft(
        tx,
        {
          batchId: bigBatchId,
          lines: [
            { offeringId: telecomCard.offeringId, providerShare: "19000" },
            { offeringId: eduCard.offeringId, providerShare: "18000" },
          ],
        },
        mgrA,
      ),
    );

    const decisionScope = { branchIds: [1], now: new Date() };
    const redactedDecisionActor: DecisionActor = {
      userId: mgrB.userId,
      branchId: 1,
      role: "manager",
      isOwner: false,
      permissionsOverride: { reports: "NONE", digital_cards: "FULL" },
      crossBranch: false,
    };
    const mismatchRedacted = await digitalPricingMismatchSource.list(redactedDecisionActor, decisionScope);
    expect(mismatchRedacted).toHaveLength(1);
    expect(JSON.stringify(mismatchRedacted[0])).not.toContain("9700");
    expect(JSON.stringify(mismatchRedacted[0])).not.toContain("9500");

    const bigChangeRedacted = await digitalPricingBigChangeSource.list(redactedDecisionActor, decisionScope);
    expect(bigChangeRedacted).toHaveLength(1);
    expect(JSON.stringify(bigChangeRedacted[0])).not.toContain("19000");
    expect(JSON.stringify(bigChangeRedacted[0])).not.toContain('"9500.00"');
    expect(bigChangeRedacted[0]?.summaryItems?.[0]?.unitPrice).toBe("19500.00");
    expect(bigChangeRedacted[0]?.summaryItems?.[0]?.label).toContain("95.00%");

    // (د) استقبال COD بعربون بطاقة (externalPaymentAttempts على قناة PRINT_POS) >= قيمة الكرت
    const cardReqId = rid("rec-cod-card");
    const deviceId = "REC-TERM-1";
    const cardProof = await withTx((tx) =>
      createConfirmedExternalPaymentAttemptTx(
        tx,
        {
          branchId: 1,
          channel: "PRINT_POS",
          method: "CARD",
          amount: "12000.00",
          reference: "POS-AUTH-9988",
          requestId: `${cardReqId}:card`,
          deviceId,
        },
        cashier,
      ),
    );
    const codCardPrep = await withTx((tx) =>
      intentService.prepare(
        tx,
        {
          clientRequestId: cardReqId,
          branchId: 1,
          shiftId: 2,
          paymentMethod: "CARD",
          externalPaymentAttemptId: Number(cardProof.id),
          externalPaymentDeviceId: deviceId,
          capturedDigitalPayment: {
            confirmed: true,
            amount: "12000.00",
            deviceId,
          },
          cartFingerprint: "fp-rec-card-cod",
          customerId: 1,
          sourceType: "RECEPTION",
          sourcePayload: {
            version: 1,
            contactName: "عميل توصيل بطاقة",
            contactPhone: "+9647701234567",
            paymentMode: "COD",
            depositAmount: "12000.00",
            delivery: {
              partyId: 1,
              fee: "5000",
              feeCollection: "COURIER",
              recipientName: "عميل توصيل بطاقة",
              recipientPhone: "+9647701234567",
              address: "بغداد - المنصور",
              externalTrackingRef: "WB-CARD-2026-1",
            },
          },
          regularLines: [
            {
              lineKey: "phy-card-cod",
              variantId: 500,
              productUnitId: 500,
              quantity: "1",
              unitPriceOverride: "15000.00",
            },
          ],
          lines: [
            {
              lineKey: "dig-card-cod",
              offeringId: telecomCard.offeringId,
              priceVersionId: telecomCard.priceVersionId!,
              expectedSellPrice: telecomCard.sellPrice!,
              providerReference: "COD-CARD-REF-1",
            },
          ],
        },
        cashier,
      ),
    );
    const [codCardItem] = await db()
      .select()
      .from(s.digitalSaleIntentItems)
      .where(eq(s.digitalSaleIntentItems.intentId, codCardPrep.intentId));
    const codCardClaim = await withTx((tx) =>
      intentService.claimExecution(
        tx,
        { intentId: codCardPrep.intentId, intentItemId: Number(codCardItem.id), claimToken: rid("claim-cod-card") },
        cashier,
      ),
    );
    await withTx((tx) =>
      intentService.markExecution(
        tx,
        {
          intentId: codCardPrep.intentId,
          intentItemId: Number(codCardItem.id),
          claimToken: codCardClaim.claimToken,
          status: "SUCCESS",
          providerReference: "COD-CARD-REF-1",
        },
        cashier,
      ),
    );
    const codCardFin = await withTx((tx) =>
      finalizeService.finalize(
        tx,
        {
          intentId: codCardPrep.intentId,
          clientRequestId: cardReqId,
          paymentMethod: "CARD",
          paymentAmount: "12000.00",
          customerId: 1,
        },
        cashier,
      ),
    );
    const [codCardInv] = await db()
      .select()
      .from(s.invoices)
      .where(eq(s.invoices.id, codCardFin.invoiceId));
    expect(codCardInv.paymentMethod).toBe("CARD");
    expect(codCardInv.total).toBe("25000.00");
    expect(codCardInv.paidAmount).toBe("12000.00");
    expect(codCardInv.hasDelivery).toBe(true);
    expect(codCardFin.consignmentId).toBeGreaterThan(0);

    const [codCardDetail] = await db()
      .select()
      .from(s.digitalSaleDetails)
      .where(eq(s.digitalSaleDetails.invoiceId, codCardFin.invoiceId));
    const revCardView = await reversalService.reversibleDetails(db(), codCardFin.invoiceId, 1, {
      detailIds: [Number(codCardDetail.id)],
      kind: "REVERSED",
      actor: mgrA,
    });
    expect(revCardView[0]?.refundQuote?.originalMethod).toBe("CARD");
    expect(revCardView[0]?.refundQuote?.amount).toBe("10000.00");

    // (هـ) فك تعليق إغلاق الوردية حين تتوقف العملية بعد claimExecution (completedAt IS NULL) ثم تُسلّم للمراجعة
    const crashPrep = await withTx((tx) =>
      intentService.prepare(
        tx,
        {
          clientRequestId: rid("crash-claim"),
          branchId: 1,
          shiftId: 1,
          paymentMethod: "CASH",
          cartFingerprint: "fp-crash-claim",
          lines: [
            {
              lineKey: "crash-1",
              offeringId: telecomCard.offeringId,
              priceVersionId: telecomCard.priceVersionId!,
              expectedSellPrice: telecomCard.sellPrice!,
              providerReference: "CRASH-REF-1",
            },
          ],
        },
        cashier,
      ),
    );
    const [crashItem] = await db()
      .select()
      .from(s.digitalSaleIntentItems)
      .where(eq(s.digitalSaleIntentItems.intentId, crashPrep.intentId));
    await withTx((tx) =>
      intentService.claimExecution(
        tx,
        { intentId: crashPrep.intentId, intentItemId: Number(crashItem.id), claimToken: rid("claim-crash") },
        cashier,
      ),
    );
    // قبل تسليم المراجعة: إغلاق الوردية محجوب
    await expect(closeShift({ shiftId: 1, countedCash: "1000000.00" }, cashier)).rejects.toThrow(/بيع رقمي/);

    // انتهاء مهلة القفل الزمني للمطالبة دون استلام ردّ من الجهاز ثم تحرير واجهة الكاشير للمراجعة
    await db().execute(
      sql`UPDATE digitalSaleExecutionClaims SET expiresAt = '2020-01-01 00:00:00.000' WHERE intentItemId = ${Number(crashItem.id)}`,
    );
    const handover = await withTx((tx) =>
      intentService.cancelIntent(
        tx,
        {
          intentId: crashPrep.intentId,
          reason: "انقطاع المتصفح بعد مطالبة الإصدار",
          approvedBy: mgrA.userId,
          releaseWorkspaceAfterReview: true,
        },
        cashier,
      ),
    );
    expect(handover.outcome).toBe("NEEDS_REVIEW");
    expect(handover.releasedToReview).toBe(true);

    await closeShift({ shiftId: 1, countedCash: "1000000.00" }, cashier);
    const [closedRetailShift] = await db()
      .select({ status: s.shifts.status })
      .from(s.shifts)
      .where(eq(s.shifts.id, 1));
    expect(closedRetailShift.status).toBe("CLOSED");
  });

  it("Spec-Kit Bug Fix: يكسر قفل الطلبين التاريخيين المعلقين (#2 و #29) خلف حد كشف الحساب ويحسم مطابقة اليوم أو إعادة العد بخطوة ذرية واحدة", async () => {
    const { walletId, today } = await seedPrepaidDigitalCatalog();

    // شحن المحفظة إلى 122,090 د.ع لمحاكاة جهاز العربية 1 الفعلي
    await withTx((tx) =>
      walletOpsService.deposit(
        tx,
        {
          walletId,
          amount: "122090",
          fundingSource: "CREDIT",
          clientRequestId: rid("dep-122090"),
        },
        mgrA,
      ),
    );

    // إدراج طلبَي تصحيح تاريخيين معلّقين (#2 و #29) على نفس المحفظة كما في بيانات الإنتاج قبل الحارس
    const [staleA] = await db().insert(s.digitalWalletTransactions).values({
      walletId,
      branchId: 1,
      type: "ADJUSTMENT",
      direction: "OUT",
      amount: "179244.00",
      balanceAfter: "122090.00",
      transactionNumber: `DWA-${walletId}-STALE-A`,
      clientRequestId: rid("stale-adj-a"),
      status: "PENDING_APPROVAL",
      createdBy: mgrA.userId,
      notes: "مطابقة تاريخية قديمة 1",
    });
    const [staleB] = await db().insert(s.digitalWalletTransactions).values({
      walletId,
      branchId: 1,
      type: "ADJUSTMENT",
      direction: "IN",
      amount: "393845.00",
      balanceAfter: "122090.00",
      transactionNumber: `DWA-${walletId}-STALE-B`,
      clientRequestId: rid("stale-adj-b"),
      status: "PENDING_APPROVAL",
      createdBy: owner.userId,
      notes: "مطابقة تاريخية قديمة 2",
    });

    // إدراج حركات أحدث حتى يقع الطلبان المعلقان خارج limit: 3 في كشف الحساب
    for (let i = 0; i < 4; i += 1) {
      await withTx((tx) =>
        walletOpsService.deposit(
          tx,
          {
            walletId,
            amount: "1000",
            fundingSource: "CREDIT",
            clientRequestId: rid(`dep-pad-${i}`),
          },
          mgrA,
        ),
      );
      await withTx((tx) =>
        walletOpsService.withdraw(
          tx,
          {
            walletId,
            amount: "1000",
            paymentMethod: "TRANSFER",
            referenceNumber: `WDR-PAD-${i}`,
            clientRequestId: rid(`wdr-pad-${i}`),
          },
          mgrA,
        ),
      );
    }

    // 1) كشف الحساب مع limit صغير ما زال يعيد الطلبين المعلقين القديمين ولا يخفيهما
    const cappedStmt = await walletOpsService.statement(db(), { walletId, limit: 3 });
    const stmtPendingIds = cappedStmt
      .filter((r) => r.status === "PENDING_APPROVAL")
      .map((r) => Number(r.id));
    expect(stmtPendingIds).toEqual(
      expect.arrayContaining([Number(staleA.insertId), Number(staleB.insertId)]),
    );

    // 2) تسجيل مطابقة يومية برصيد فعلي 0 (فرق -122,090) ثم حسم المالك للمطابقة بخطوة ذرية واحدة
    const rec = await withTx((tx) =>
      walletOpsService.reconcile(
        tx,
        { walletId, businessDate: today, actualBalance: "0" },
        owner,
      ),
    );
    expect(rec.status).toBe("VARIANCE_OPEN");
    expect(rec.variance).toBe("-122090.00");

    const fixed = await withTx((tx) =>
      walletOpsService.requestAdjustment(
        tx,
        {
          walletId,
          amount: "122090.00",
          direction: "OUT",
          reason: "تصحيح فرق رصيد: تجريبي",
          clientRequestId: rid("owner-supersede-fix"),
          reconciliationId: rec.reconciliationId,
          supersedePending: true,
        },
        owner,
      ),
    );
    expect(fixed.autoApproved).toBe(true);
    expect(fixed.reconciliationClosed).toBe(true);
    expect(fixed.balanceAfter).toBe("0.00");

    // التأكد من إلغاء الطلبين التاريخيين المعلقين معاً وعدم بقاء أي طلب معلق على المحفظة
    const remainingPending = await walletOpsService.listPendingAdjustments(db(), { walletId });
    expect(remainingPending).toHaveLength(0);

    const [closedRec] = await db()
      .select()
      .from(s.digitalWalletReconciliations)
      .where(eq(s.digitalWalletReconciliations.id, rec.reconciliationId));
    expect(closedRec.status).toBe("RESOLVED");

    // 3) التحقق من أن dismissVariance مع cancelPendingAdjustment: true يلغي أكثر من طلب معلق واحد دفعة واحدة
    await db().insert(s.digitalWalletTransactions).values([
      {
        walletId,
        branchId: 1,
        type: "ADJUSTMENT",
        direction: "IN",
        amount: "5000.00",
        balanceAfter: "0.00",
        transactionNumber: `DWA-${walletId}-STALE-C`,
        clientRequestId: rid("stale-adj-c"),
        status: "PENDING_APPROVAL",
        createdBy: mgrA.userId,
        notes: "طلب معلق ج",
      },
      {
        walletId,
        branchId: 1,
        type: "ADJUSTMENT",
        direction: "IN",
        amount: "7000.00",
        balanceAfter: "0.00",
        transactionNumber: `DWA-${walletId}-STALE-D`,
        clientRequestId: rid("stale-adj-d"),
        status: "PENDING_APPROVAL",
        createdBy: mgrB.userId,
        notes: "طلب معلق د",
      },
    ]);
    const recTypo = await withTx((tx) =>
      walletOpsService.reconcile(
        tx,
        { walletId, businessDate: today, actualBalance: "50000" },
        mgrA,
      ),
    );
    const dismissed = await walletOpsService.dismissVarianceWithTx(
      {
        reconciliationId: recTypo.reconciliationId,
        reason: "خطأ مطبعي في إدخال الرقم الفعلي على الجهاز",
        allowRecount: true,
        cancelPendingAdjustment: true,
      },
      owner,
    );
    expect(dismissed.mode).toBe("VOIDED");
    const afterDismissPending = await walletOpsService.listPendingAdjustments(db(), { walletId });
    expect(afterDismissPending).toHaveLength(0);
  });
});
