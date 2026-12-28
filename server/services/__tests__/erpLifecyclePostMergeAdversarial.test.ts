import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { truncateAllTables } from "./__testUtils__";
import { waiveSystemShortageAdvance } from "../advances";
import { approveRun as approvePayrollRun, cancelRun as cancelPayrollRun, generatePayroll } from "../payrollService";
import {
  reconcileCustomerBalances,
  reconcileDeliveryFloat,
  reconcileDoubleEntry,
  reconcileEmployeeAdvances,
} from "../reconcileService";
import {
  confirmExternalPaymentAttempt,
  createConfirmedPosSale,
  initiateExternalPaymentAttempt,
} from "../posExternalPayment";
import { dispatchInvoiceToDelivery } from "../delivery/dispatchInvoice";
import { cancelDeliveryAssignment } from "../delivery/cancellation";
import { confirmConsignmentDelivery } from "../delivery/courier";
import { recordDeliveryRemittance, reverseDeliveryRemittance } from "../delivery/remittance";
import { settleDeliveryBalance } from "../delivery/settle";
import { getCardSummary } from "../cardAccountService";
import { previewExcessFeeRefund, requestExcessFeeRefund } from "../delivery/excessFeeRefund";
import {
  approveDeliveryPaymentRefund,
  createPendingDeliveryRefundTx,
  listDeliveryPaymentRefunds,
  rejectDeliveryPaymentRefund,
  settleDeliveryPaymentRefundAlternativeCash,
} from "../delivery/paymentRefunds";
import { createStorefrontQuoteRequest } from "../storefrontQuoteRequestService";
import {
  getStorefrontQuoteRequestForOfficialQuotation,
  updateStorefrontQuoteRequestStatus,
} from "../storeAdmin/storefrontQuoteRequestAdminService";
import { createQuotation } from "../quotationService";
import { postRecoveryItem } from "../offline/recovery";
import {
  approveStockAdjustment,
  requestStockAdjustment,
} from "../inventory/adjustmentApproval";
import { assignPlan, createPlan, updatePlan } from "../commissions/plans";
import { computeCommissionRun } from "../commissions/engine";
import { getRun as getCommissionRun } from "../commissions/runs";
import { saveTargets } from "../commissions/targets";
import { postEntry } from "../ledgerService";
import { openShift } from "../shiftService";
import {
  ACTIVATION_REQUIRED_ACCOUNT_ROLES,
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { money } from "../money";
import { withTx } from "../tx";

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL required");
  return d;
}

const OWNER = { userId: 1, branchId: 1, role: "admin", isOwner: true };
const MGR1 = { userId: 2, branchId: 1, role: "manager", isOwner: false };
const CASHIER1 = { userId: 3, branchId: 1, role: "cashier", isOwner: false };
let activeShiftId = 1;

const ALL_TEST_ROLES = Array.from(
  new Set([
    ...ACTIVATION_REQUIRED_ACCOUNT_ROLES,
    "CASH",
    "TREASURY_CASH",
    "CARD_BANK",
    "PAYMENT_WALLET",
    "CHECKS_RECEIVABLE",
    "EMPLOYEE_ADVANCES",
    "DELIVERY_FLOAT",
    "COURIER_PAYABLE",
    "SALARIES",
    "SALES_FLEX",
    "SALES_PRINT",
    "SALES_STATIONERY",
    "DELIVERY_REVENUE",
    "WORK_IN_PROGRESS",
    "COGS",
    "INVENTORY",
    "LOSSES",
    "DELIVERY_EXPENSE",
    "ROUNDING_DIFF",
    "OTHER_LIABILITY",
    "OTHER_EXPENSE",
    "OTHER_REVENUE",
    "OWNER_EQUITY",
    "CAPITAL",
    "RETAINED_EARNINGS",
    "AR",
    "AP",
  ]),
);

function accountTypeForRole(
  role: string,
): "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE" {
  if (
    role === "CASH" ||
    role === "TREASURY_CASH" ||
    role === "CARD_BANK" ||
    role === "PAYMENT_WALLET" ||
    role === "CHECKS_RECEIVABLE" ||
    role === "EMPLOYEE_ADVANCES" ||
    role === "DELIVERY_FLOAT" ||
    role === "WORK_IN_PROGRESS" ||
    role === "INVENTORY" ||
    role === "AR" ||
    role.startsWith("EXCHANGE_WALLET") ||
    role.startsWith("EXCHANGE_RECEIVABLE")
  ) {
    return "ASSET";
  }
  if (role === "CAPITAL" || role === "RETAINED_EARNINGS" || role === "OWNER_EQUITY") {
    return "EQUITY";
  }
  if (
    role === "OTHER_REVENUE" ||
    role === "SALES_FLEX" ||
    role === "SALES_PRINT" ||
    role === "SALES_STATIONERY" ||
    role === "DELIVERY_REVENUE"
  ) {
    return "REVENUE";
  }
  if (
    role === "SALARIES" ||
    role === "SOCIAL_SECURITY_EXPENSE" ||
    role === "EOS_EXPENSE" ||
    role === "OTHER_EXPENSE" ||
    role === "COGS" ||
    role === "LOSSES" ||
    role === "DELIVERY_EXPENSE" ||
    role === "ROUNDING_DIFF"
  ) {
    return "EXPENSE";
  }
  return "LIABILITY";
}

async function seedStandardCore() {
  const d = db();
  await d.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
    { id: 2, name: "فرع الكرخ", code: "BR2", type: "SALES" },
  ]);
  await d.insert(s.accounts).values(
    ALL_TEST_ROLES.map((role, idx) => ({
      code: `ACC-${idx + 1}`,
      name: role,
      type: accountTypeForRole(role),
      systemRole: role,
      isActive: true,
    })),
  );
  await d.insert(s.users).values([
    {
      id: 1,
      openId: "adv-owner",
      name: "المالك",
      role: "admin",
      branchId: 1,
      isOwner: true,
      isActive: true,
    },
    {
      id: 2,
      openId: "adv-mgr-1",
      name: "مدير الرئيسي",
      role: "manager",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
    {
      id: 3,
      openId: "adv-cashier-1",
      name: "كاشير الرئيسي",
      role: "cashier",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
    {
      id: 4,
      openId: "adv-mgr-2",
      name: "مدير الكرخ",
      role: "manager",
      branchId: 2,
      isOwner: false,
      isActive: true,
    },
    {
      id: 5,
      openId: "adv-custom-ops",
      name: "مشرف توصيل مخصص",
      role: "warehouse",
      branchId: 1,
      isOwner: false,
      isActive: true,
      operationPolicy: {
        version: 1,
        grants: {
          "operation.delivery.reverseRemittance": true,
        },
      },
    },
  ]);
  await withTx(async (tx) => {
    const [r] = await tx.insert(s.receipts).values({
      branchId: 1,
      shiftId: null,
      direction: "IN",
      cashBucket: "TREASURY",
      amount: "2000000.00",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: 1,
      approvedAt: new Date(),
      referenceNumber: "SEED-TREASURY-1",
      createdBy: 1,
    });
    const amt = money("2000000.00");
    const src = {
      roleDebits: { TREASURY_CASH: "2000000.00" },
      roleCredits: { CAPITAL: "2000000.00" },
    };
    await postEntry(tx, {
      entryType: "TREASURY_FUNDING",
      branchId: 1,
      receiptId: Number((r as unknown as { insertId: number }).insertId),
      amount: amt,
      paymentMethod: "CASH",
      dedupeKey: "SEED-TREASURY-1",
      createdBy: 1,
      postingIntent: createPostingIntent(
        "TREASURY_FUNDING_CAPITAL",
        "TREASURY_FUNDING",
        [debitLine("TREASURY_CASH", amt), creditLine("CAPITAL", amt)],
        src,
      ),
      postingSourceComponents: src,
    });
  });
  const opened = await openShift(
    { branchId: 1, openingBalance: "500000.00", shiftType: "RETAIL" },
    CASHIER1,
  );
  activeShiftId = Number(opened.shiftId);
  await d
    .insert(s.doubleEntrySettings)
    .values({
      id: 1,
      mode: "SHADOW",
      shadowCycleId: "CYCLE-ADV-1",
    })
    .onDuplicateKeyUpdate({
      set: {
        mode: "SHADOW",
        shadowCycleId: "CYCLE-ADV-1",
      },
    });
}

describe("Adversarial post-merge verification across Waves 1–5", () => {
  beforeEach(async () => {
    await truncateAllTables();
    await seedStandardCore();
  });

  it("1. waiveSystemShortageAdvance zeroes remaining, recomputes open draft payroll, and preserves 0 GL drift across prior-payroll reversal and re-waiver", async () => {
    const d = db();
    await d.insert(s.employees).values({
      id: 10,
      firstName: "أحمد",
      lastName: "الصندوق",
      branchId: 1,
      payType: "monthly",
      salary: "40000.00",
      allowances: "0.00",
      hireDate: "2026-01-01",
      isActive: true,
      employmentStatus: "active",
      attendanceExempt: true,
    });

    // Post a real 100,000 IQD shift shortage (SV-101) into GL & employeeAdvances
    let advanceId = 0;
    await withTx(async (tx) => {
      const [rec] = await tx.insert(s.receipts).values({
        branchId: 1,
        shiftId: activeShiftId,
        direction: "OUT",
        cashBucket: "DRAWER",
        amount: "100000.00",
        paymentMethod: "CASH",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        referenceNumber: "SV-101",
        createdBy: 3,
      });
      const receiptId = Number((rec as unknown as { insertId: number }).insertId);
      const amt = money("100000.00");
      const src = {
        roleDebits: { EMPLOYEE_ADVANCES: "100000.00" },
        roleCredits: { CASH: "100000.00" },
      };
      const entryId = await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId: 1,
        receiptId,
        amount: amt,
        paymentMethod: "CASH",
        dedupeKey: "SHIFT_VARIANCE:SV-101",
        createdBy: 3,
        postingIntent: createPostingIntent(
          "PAYMENT_OUT_EMPLOYEE_ADVANCE",
          "PAYMENT_OUT",
          [debitLine("EMPLOYEE_ADVANCES", amt), creditLine("CASH", amt)],
          src,
        ),
        postingSourceComponents: src,
      });
      const [advRes] = await tx.insert(s.employeeAdvances).values({
        employeeId: 10,
        branchId: 1,
        amount: "100000.00",
        remaining: "100000.00",
        installmentsCount: 1,
        monthlyDeduction: "100000.00",
        sourceType: "OTHER_DEDUCTION",
        payrollPeriod: null,
        status: "ACTIVE",
        receiptId,
        sourceEntryId: entryId,
        note: "عجز وردية SV-101",
        createdBy: 3,
      });
      advanceId = Number((advRes as unknown as { insertId: number }).insertId);
    });

    expect(await reconcileEmployeeAdvances()).toEqual([]);

    // October payroll (salary 40,000) absorbs 40,000 of the 100,000 shortage -> remaining becomes 60,000 (or carryover child)
    const octDraft = await generatePayroll("2026-10", OWNER);
    const octApproved = await approvePayrollRun(Number(octDraft!.id), OWNER);
    expect(await reconcileEmployeeAdvances()).toEqual([]);

    // Find active advance holding the remaining 60,000 (either original advance or carryover if SALARY_ADVANCE; OTHER_DEDUCTION keeps remaining=60,000 on same advanceId)
    const [afterOct] = await d.select().from(s.employeeAdvances).where(eq(s.employeeAdvances.id, advanceId));
    expect(afterOct!.remaining).toBe("60000.00");
    expect(afterOct!.status).toBe("ACTIVE");

    // Raise salary to 200,000 and generate an open November DRAFT payroll run (which captures the 60,000 deduction!)
    await d.update(s.employees).set({ salary: "200000.00" }).where(eq(s.employees.id, 10));
    const novDraft = await generatePayroll("2026-11", OWNER);
    const [novItemBefore] = await d.select().from(s.payrollItems).where(eq(s.payrollItems.runId, Number(novDraft!.id)));
    expect(novItemBefore!.advanceDeduction).toBe("60000.00");

    // Owner waives the remaining 60,000 on SV-101
    await waiveSystemShortageAdvance(
      { advanceId, reason: "إعفاء مالك لباقي عجز الصندوق" },
      OWNER,
    );

    const [waivedRow] = await d.select().from(s.employeeAdvances).where(eq(s.employeeAdvances.id, advanceId));
    expect(waivedRow!.remaining).toBe("0.00");
    expect(await reconcileEmployeeAdvances()).toEqual([]);

    // Open November draft payroll MUST have been recomputed immediately to 0.00 advanceDeduction
    const [novItemAfter] = await d.select().from(s.payrollItems).where(eq(s.payrollItems.runId, Number(novDraft!.id)));
    expect(novItemAfter!.advanceDeduction).toBe("0.00");
    expect(novItemAfter!.net).toBe("200000.00");

    // Delete November draft, then reopen/cancel October approved payroll run -> restores ONLY the 40,000 unwaived portion!
    await cancelPayrollRun(Number(novDraft!.id), OWNER);
    await cancelPayrollRun(Number(octApproved!.id), OWNER);

    const [afterReopen] = await d.select().from(s.employeeAdvances).where(eq(s.employeeAdvances.id, advanceId));
    expect(afterReopen!.status).toBe("ACTIVE");
    expect(afterReopen!.remaining).toBe("40000.00");
    expect(await reconcileEmployeeAdvances()).toEqual([]);

    // Waiving the restored 40,000 a second time must post a distinct GL entry and keep 0 drift
    await waiveSystemShortageAdvance(
      { advanceId, reason: "إعفاء الجزء المستعاد بعد فتح مسيّر تشرين الأول" },
      OWNER,
    );
    const [finalAdv] = await d.select().from(s.employeeAdvances).where(eq(s.employeeAdvances.id, advanceId));
    expect(finalAdv!.remaining).toBe("0.00");
    expect(finalAdv!.status).toBe("CANCELLED");
    expect(await reconcileEmployeeAdvances()).toEqual([]);
  });

  it("2. reverseDeliveryRemittance keeps CARD_BANK subledger 1:1 with GL, blocks reversing already-settled shortfalls, preserves zero-COD DELIVERED status, and honors custom-role operation grants", async () => {
    const d = db();
    await d.insert(s.customers).values({ id: 1, name: "زبون التوصيل", phone: "07701112233" });
    await d.insert(s.deliveryParties).values({
      id: 1,
      partyType: "COMPANY",
      name: "شركة البرق",
      branchId: 1,
      isActive: true,
      currentBalance: "0.00",
    });
    await d.insert(s.products).values({ id: 1, name: "قرطاسية" });
    await d.insert(s.productVariants).values({ id: 1, productId: 1, sku: "SKU-DEL-1", costPrice: "20000.00" });
    await d.insert(s.productUnits).values({ id: 1, variantId: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true, barcode: "BC-DEL-1" });
    await d.insert(s.productPrices).values({ productUnitId: 1, priceTier: "RETAIL", price: "50000.00" });
    await d.insert(s.branchStock).values({ branchId: 1, variantId: 1, quantity: 20 });

    // (2a) CARD remittance reversal parity
    const sale1 = await createConfirmedPosSale(
      {
        branchId: 1,
        customerId: 1,
        sourceType: "POS",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        clientRequestId: "adv-remit-sale-1",
      },
      CASHIER1,
    );
    const disp1 = await dispatchInvoiceToDelivery(
      {
        invoiceId: sale1.invoiceId,
        partyId: 1,
        deliveryFee: "0",
        feeCollection: "SHOP",
        recipientName: "زبون التوصيل",
        recipientPhone: "07701112233",
        deliveryAddress: "بغداد المنصور",
        externalTrackingRef: "TRK-BRQ-1",
        clientRequestId: "adv-remit-disp-1",
      },
      MGR1,
    );
    await confirmConsignmentDelivery(
      {
        consignmentId: disp1.consignmentId,
        clientRequestId: "adv-remit-confirm-1",
        statementWitness: {
          partyId: 1,
          statementNumber: "STMT-CARD-1",
          kind: "STAFF_CONFIRMED",
          collectedAmount: "50000.00",
        },
      },
      MGR1,
    );

    const cardAtt = await initiateExternalPaymentAttempt(
      {
        branchId: 1,
        channel: "SALES_COLLECTION",
        method: "CARD",
        amount: "50000.00",
        reference: "TERM-REMIT-50K",
        requestId: "remit-card-att-1",
        deviceId: "DEV-REMIT-1",
      },
      MGR1,
    );
    await confirmExternalPaymentAttempt(
      {
        attemptId: cardAtt.attemptId,
        branchId: 1,
        channel: "SALES_COLLECTION",
        deviceId: "DEV-REMIT-1",
      },
      MGR1,
    );

    const cardRemit = await recordDeliveryRemittance(
      {
        branchId: 1,
        partyId: 1,
        countedCash: "0",
        payments: [
          {
            method: "CARD",
            amount: "50000.00",
            reference: "TERM-REMIT-50K",
            externalPaymentAttemptId: cardAtt.attemptId,
            externalPaymentDeviceId: "DEV-REMIT-1",
          },
        ],
        lines: [{ consignmentId: disp1.consignmentId, collectedAmount: "50000.00" }],
        clientRequestId: "adv-card-remit-1",
      },
      MGR1,
    );

    expect((await getCardSummary({ accountKind: "CARD" }, OWNER)).balance).toBe("50000.00");

    // Reverse using custom role user #5 granted operation.delivery.reverseRemittance
    const CUSTOM_OPS = { userId: 5, branchId: 1, role: "warehouse", isOwner: false };
    await reverseDeliveryRemittance(
      {
        remittanceId: cardRemit.remittanceId,
        reason: "إدخال خاطئ لكشف البطاقة",
        clientRequestId: "adv-card-remit-rev-1",
      },
      CUSTOM_OPS,
    );

    // CARD subledger MUST net back to 0.00 matching GL CARD_BANK!
    expect((await getCardSummary({ accountKind: "CARD" }, OWNER)).balance).toBe("0.00");
    const monthNow = new Date().toISOString().slice(0, 7);
    const glRec = await reconcileDoubleEntry({ month: monthNow });
    expect({
      ok: glRec.ok,
      drift: glRec.drift,
      gapCount: glRec.gapCount,
      missingCount: glRec.missingCount,
      unreconstructableCount: glRec.unreconstructableCount,
      sourceMismatchCount: glRec.sourceMismatchCount,
      imbalancedJournalCount: glRec.imbalancedJournalCount,
    }).toEqual({
      ok: true,
      drift: "0.00",
      gapCount: 0,
      missingCount: 0,
      unreconstructableCount: 0,
      sourceMismatchCount: 0,
      imbalancedJournalCount: 0,
    });

    // (2b) Shortfall remittance followed by downstream settleDeliveryBalance MUST block remittance reversal
    const mgrShift = await openShift(
      { branchId: 1, openingBalance: "0", shiftType: "RETAIL" },
      MGR1,
    );
    const mgrShiftId = Number(mgrShift.shiftId);
    const cashShortRemit = await recordDeliveryRemittance(
      {
        branchId: 1,
        partyId: 1,
        shiftType: "RETAIL",
        countedCash: "35000.00",
        shortfall: { reason: "OTHER", notes: "نقص 15 ألف" },
        lines: [{ consignmentId: disp1.consignmentId, collectedAmount: "50000.00" }],
        clientRequestId: "adv-shortfall-remit-1",
      },
      MGR1,
    );
    await settleDeliveryBalance(
      {
        branchId: 1,
        partyId: 1,
        amount: "15000.00",
        targetShiftId: mgrShiftId,
        shiftType: "RETAIL",
        clientRequestId: "adv-settle-shortfall-1",
      },
      MGR1,
    );
    await expect(
      reverseDeliveryRemittance(
        {
          remittanceId: cashShortRemit.remittanceId,
          reason: "محاولة عكس توريد بعد تسوية عجزه",
          clientRequestId: "adv-shortfall-remit-rev-blocked",
        },
        MGR1,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // (2c) Zero-COD DELIVERED consignment (fee offset) in a remittance -> reversal preserves DELIVERED + NOT_APPLICABLE
    const prepaidSale = await createConfirmedPosSale(
      {
        branchId: 1,
        customerId: 1,
        shiftId: activeShiftId,
        sourceType: "POS",
        payment: { method: "CASH", amount: "50000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        clientRequestId: "adv-zero-cod-sale-1",
      },
      CASHIER1,
    );
    const zeroCodDisp = await dispatchInvoiceToDelivery(
      {
        invoiceId: prepaidSale.invoiceId,
        partyId: 1,
        deliveryFee: "5000.00",
        feeCollection: "SHOP",
        recipientName: "زبون التوصيل",
        recipientPhone: "07701112233",
        deliveryAddress: "بغداد المنصور",
        externalTrackingRef: "TRK-ZERO-COD-1",
        clientRequestId: "adv-zero-cod-disp-1",
      },
      MGR1,
    );
    const codSale2 = await createConfirmedPosSale(
      {
        branchId: 1,
        customerId: 1,
        sourceType: "POS",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        clientRequestId: "adv-cod-sale-2",
      },
      CASHIER1,
    );
    const codDisp2 = await dispatchInvoiceToDelivery(
      {
        invoiceId: codSale2.invoiceId,
        partyId: 1,
        deliveryFee: "0",
        feeCollection: "SHOP",
        recipientName: "زبون التوصيل",
        recipientPhone: "07701112233",
        deliveryAddress: "بغداد المنصور",
        externalTrackingRef: "TRK-COD-2",
        clientRequestId: "adv-cod-disp-2",
      },
      MGR1,
    );
    await confirmConsignmentDelivery(
      {
        consignmentId: zeroCodDisp.consignmentId,
        clientRequestId: "adv-zero-cod-confirm-1",
        statementWitness: {
          partyId: 1,
          statementNumber: "STMT-ZCOD-1",
          kind: "STAFF_CONFIRMED",
          collectedAmount: "0.00",
        },
      },
      MGR1,
    );
    await confirmConsignmentDelivery(
      {
        consignmentId: codDisp2.consignmentId,
        clientRequestId: "adv-cod-confirm-2",
        statementWitness: {
          partyId: 1,
          statementNumber: "STMT-COD-2",
          kind: "STAFF_CONFIRMED",
          collectedAmount: "50000.00",
        },
      },
      MGR1,
    );
    const mixedRemit = await recordDeliveryRemittance(
      {
        branchId: 1,
        partyId: 1,
        shiftType: "RETAIL",
        countedCash: "45000.00",
        lines: [
          { consignmentId: zeroCodDisp.consignmentId, collectedAmount: "0.00" },
          { consignmentId: codDisp2.consignmentId, collectedAmount: "50000.00" },
        ],
        clientRequestId: "adv-mixed-remit-1",
      },
      MGR1,
    );
    await reverseDeliveryRemittance(
      {
        remittanceId: mixedRemit.remittanceId,
        reason: "عكس لتصحيح مقاصة الأجرة",
        clientRequestId: "adv-mixed-remit-rev-1",
      },
      MGR1,
    );
    const [restoredZeroCod] = await d
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, zeroCodDisp.consignmentId));
    expect(restoredZeroCod!.status).toBe("DELIVERED");
    expect(restoredZeroCod!.moneyStatus).toBe("NOT_APPLICABLE");
    expect(restoredZeroCod!.feeSettledAt).toBeNull();
    expect(await reconcileDeliveryFloat()).toEqual([]);
    expect(await reconcileCustomerBalances()).toEqual([]);
    const finalGlRec = await reconcileDoubleEntry({ month: monthNow });
    expect(finalGlRec).toMatchObject({ ok: true, drift: "0.00" });
  });

  it("3. settleDeliveryPaymentRefundAlternativeCash enforces source/cap guards and recovers externally-rejected non-cash delivery refunds", async () => {
    const d = db();
    await d.insert(s.customers).values({ id: 1, name: "زبون الرد", phone: "07709998877" });
    await d.insert(s.deliveryParties).values({
      id: 1,
      partyType: "INDIVIDUAL",
      name: "مندوب الرد",
      branchId: 1,
      isActive: true,
      currentBalance: "0.00",
    });
    await d.insert(s.products).values({ id: 1, name: "كتاب" });
    await d.insert(s.productVariants).values({ id: 1, productId: 1, sku: "SKU-REF-1", costPrice: "10000.00" });
    await d.insert(s.productUnits).values({ id: 1, variantId: 1, unitName: "نسخة", conversionFactor: "1", isBaseUnit: true });
    await d.insert(s.productPrices).values({ productUnitId: 1, priceTier: "RETAIL", price: "25000.00" });
    await d.insert(s.branchStock).values({ branchId: 1, variantId: 1, quantity: 10 });

    const att = await initiateExternalPaymentAttempt(
      {
        branchId: 1,
        channel: "POS",
        method: "CARD",
        amount: "30000.00",
        reference: "CARD-SALE-30K",
        requestId: "ref-sale-att-1",
        deviceId: "DEV-REF-1",
      },
      CASHIER1,
    );
    await confirmExternalPaymentAttempt(
      { attemptId: att.attemptId, branchId: 1, channel: "POS", deviceId: "DEV-REF-1" },
      CASHIER1,
    );
    const sale = await createConfirmedPosSale(
      {
        branchId: 1,
        customerId: 1,
        shiftId: activeShiftId,
        deviceId: "DEV-REF-1",
        sourceType: "POS",
        deliveryFeeHeld: "5000.00",
        deliveryFeeTender: { method: "CARD", combinedWithPaymentIndex: 0 },
        delivery: {
          partyId: 1,
          fee: "5000.00",
          feeCollection: "COUNTER",
          externalTrackingRef: "TRK-REF-1",
          recipientPhone: "07709998877",
        },
        payment: {
          method: "CARD",
          amount: "25000.00",
          externalPaymentAttemptId: att.attemptId,
        },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        clientRequestId: "adv-ref-sale-1",
      },
      CASHIER1,
    );

    const [firstCn] = await d
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, sale.invoiceId));
    await cancelDeliveryAssignment(
      {
        consignmentId: firstCn!.id,
        reason: "إلغاء قبل الخروج",
        clientRequestId: "adv-ref-cancel-1",
        physicalHeldConfirmed: true,
      },
      MGR1,
    );

    const [invRow] = await d
      .select({ invoiceNumber: s.invoices.invoiceNumber })
      .from(s.invoices)
      .where(eq(s.invoices.id, sale.invoiceId));
    const feePrev = await previewExcessFeeRefund(
      { documentNumber: invRow!.invoiceNumber },
      CASHIER1,
    );
    if (!feePrev.eligible || !feePrev.receipt) {
      throw new Error("expected eligible excess fee preview");
    }
    const feeReq = await requestExcessFeeRefund(
      {
        sourceKind: "INVOICE",
        sourceId: sale.invoiceId,
        expectedReceiptId: feePrev.receipt.id,
        expectedAmount: feePrev.receipt.amount,
        reason: "رد أجرة التوصيل المدفوعة بالبطاقة",
        clientRequestId: "adv-excess-fee-req-1",
      },
      CASHIER1,
    );
    const pendingFeeReceiptId = Number(feeReq.receiptId);

    // Rejecting the external card refund first marks the receipt FAILED/REJECTED
    await rejectDeliveryPaymentRefund(
      {
        branchId: 1,
        receiptId: pendingFeeReceiptId,
        reason: "البطاقة البنكية منتهية وتعذر الاسترداد الآلي",
        clientRequestId: "adv-ext-reject-1",
      },
      OWNER,
    );

    // Re-dispatching the invoice now consumes the held fee again -> alternative cash payout MUST reject!
    const disp2 = await dispatchInvoiceToDelivery(
      {
        invoiceId: sale.invoiceId,
        partyId: 1,
        deliveryFee: "5000.00",
        feeCollection: "COUNTER",
        externalTrackingRef: "TRK-REF-2",
        recipientName: "زبون الرد",
        recipientPhone: "07709998877",
        deliveryAddress: "بغداد الكرادة",
        clientRequestId: "adv-ref-disp-2",
      },
      MGR1,
    );
    await expect(
      settleDeliveryPaymentRefundAlternativeCash(
        {
          branchId: 1,
          receiptId: pendingFeeReceiptId,
          reason: "محاولة صرف نقد بديل مع وجود إرسالية نشطة",
          alternativeBucket: "TREASURY",
          clientRequestId: "adv-alt-cash-blocked",
        },
        OWNER,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Cancel assignment again so the held fee is genuinely refundable -> settle the FAILED/REJECTED row via alternative cash!
    await cancelDeliveryAssignment(
      {
        consignmentId: disp2.consignmentId,
        reason: "إلغاء نهائي",
        clientRequestId: "adv-ref-cancel-2",
        physicalHeldConfirmed: true,
      },
      MGR1,
    );
    const altRes = await settleDeliveryPaymentRefundAlternativeCash(
      {
        branchId: 1,
        receiptId: pendingFeeReceiptId,
        reason: "تسليم الزبون النقد البديل بعد تعذر بطاقة البنك",
        alternativeBucket: "TREASURY",
        clientRequestId: "adv-alt-cash-after-reject",
      },
      OWNER,
    );
    expect(altRes.replacementReceiptId).toBeGreaterThan(0);
    // A subsequent refund that fails externally AND is explicitly dismissed closes permanently without staying actionable
    const feeReqDismiss = await requestExcessFeeRefund(
      {
        sourceKind: "INVOICE",
        sourceId: sale.invoiceId,
        expectedReceiptId: feePrev.receipt.id,
        expectedAmount: feePrev.receipt.amount,
        reason: "اختبار إغلاق طلب رد متعذر خارجياً",
        clientRequestId: "adv-excess-fee-req-dismiss",
      },
      CASHIER1,
    ).catch(() => null);
    // Since fee was already refunded via altRes above, requestExcessFeeRefund rightly rejects; test dismiss on an independent pending refund row
    expect(feeReqDismiss).toBeNull();
    let dismissTargetId = 0;
    await withTx(async (tx) => {
      dismissTargetId = await createPendingDeliveryRefundTx(
        tx,
        {
          invoiceSource: {
            invoiceId: sale.invoiceId,
            branchId: 1,
            sourceNumber: invRow!.invoiceNumber,
          },
          kind: "FEE",
          method: "WALLET",
          amount: "2000.00",
          sourceReceiptIds: [feePrev.receipt.id],
          customerId: 1,
        },
        CASHIER1,
      );
    });
    // Step 1: external failure keeps row actionable
    await rejectDeliveryPaymentRefund(
      {
        branchId: 1,
        receiptId: dismissTargetId,
        reason: "فشل استرداد المحفظة خارجياً",
        clientRequestId: "adv-dismiss-step-1",
      },
      OWNER,
    );
    // Step 2: explicit dismiss closes the FAILED/REJECTED row permanently (:DISMISSED)
    await rejectDeliveryPaymentRefund(
      {
        branchId: 1,
        receiptId: dismissTargetId,
        reason: "إغلاق نهائي للطلب بعد التسوية",
        dismiss: true,
        clientRequestId: "adv-dismiss-step-2",
      },
      OWNER,
    );
    const listedAfterDismiss = await listDeliveryPaymentRefunds(
      { branchId: 1 },
      OWNER,
    );
    const dismissedRow = listedAfterDismiss.pending.find(
      (r) => r.id === dismissTargetId,
    );
    expect(dismissedRow?.providerReference).toBe(":DISMISSED");
    await expect(
      settleDeliveryPaymentRefundAlternativeCash(
        {
          branchId: 1,
          receiptId: dismissTargetId,
          reason: "محاولة صرف نقد لطلب مغلق نهائياً",
          alternativeBucket: "TREASURY",
          clientRequestId: "adv-alt-after-dismiss-blocked",
        },
        OWNER,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const monthNow = new Date().toISOString().slice(0, 7);
    const glRec = await reconcileDoubleEntry({ month: monthNow });
    expect({
      ok: glRec.ok,
      drift: glRec.drift,
      gapCount: glRec.gapCount,
      missingCount: glRec.missingCount,
      unreconstructableCount: glRec.unreconstructableCount,
      sourceMismatchCount: glRec.sourceMismatchCount,
      imbalancedJournalCount: glRec.imbalancedJournalCount,
    }).toEqual({
      ok: true,
      drift: "0.00",
      gapCount: 0,
      missingCount: 0,
      unreconstructableCount: 0,
      sourceMismatchCount: 0,
      imbalancedJournalCount: 0,
    });
  });

  it("4. getStorefrontQuoteRequestForOfficialQuotation rejects active QUOTED requests consistently with createQuotation until reopened to CONTACTED", async () => {
    const d = db();
    await d.insert(s.products).values({ id: 1, name: "ورق طباعة", showInStore: true });
    await d.insert(s.productVariants).values({ id: 1, productId: 1, sku: "SKU-SRQ-1", costPrice: "3000.00" });
    await d.insert(s.productUnits).values({ id: 1, variantId: 1, unitName: "رزمة", conversionFactor: "1", isBaseUnit: true, isStoreSaleUnit: true });
    await d.insert(s.productPrices).values({ productUnitId: 1, priceTier: "RETAIL", price: "5000.00" });
    await d.insert(s.branchStock).values({ branchId: 1, variantId: 1, quantity: 50 });
    await d.insert(s.storeSettings).values({ id: 1, fulfillmentBranchId: 1, isOpen: false });

    const req = await createStorefrontQuoteRequest({
      customerName: "شركة الرافدين",
      customerPhone: "07801234567",
      companyName: "شركة الرافدين",
      contactPreference: "WHATSAPP",
      requestType: "BUSINESS",
      note: "طلب تسعير 10 رزم ورق طباعة",
      clientRequestId: "adv-srq-create-1",
      lines: [{ productUnitId: 1, quantity: 10 }],
    });
    await updateStorefrontQuoteRequestStatus({
      requestId: req.requestId,
      status: "CONTACTED",
      scopedBranchId: 1,
    });
    const prep1 = await getStorefrontQuoteRequestForOfficialQuotation({
      requestId: req.requestId,
      scopedBranchId: 1,
    });
    await createQuotation(
      {
        branchId: 1,
        customerId: prep1.customerId!,
        storefrontQuoteRequestId: req.requestId,
        clientRequestId: "adv-srq-q1",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "10", unitPriceOverride: "4800.00" }],
      },
      MGR1,
    );

    // While still QUOTED with an active DRAFT quote, loading for official quotation MUST reject upfront (matching createQuotation)
    await expect(
      getStorefrontQuoteRequestForOfficialQuotation({
        requestId: req.requestId,
        scopedBranchId: 1,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Reopening to CONTACTED unlocks both preparation and creation, superseding the first quote cleanly
    await updateStorefrontQuoteRequestStatus({
      requestId: req.requestId,
      status: "CONTACTED",
      scopedBranchId: 1,
    });
    const prep2 = await getStorefrontQuoteRequestForOfficialQuotation({
      requestId: req.requestId,
      scopedBranchId: 1,
    });
    expect(prep2.requestNumber).toBe(req.requestNumber);
    const q2 = await createQuotation(
      {
        branchId: 1,
        customerId: prep2.customerId!,
        storefrontQuoteRequestId: req.requestId,
        clientRequestId: "adv-srq-q2",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "10", unitPriceOverride: "4600.00" }],
      },
      MGR1,
    );
    expect(q2.quotationId).toBeGreaterThan(0);
  });

  it("5. postRecoveryItem blocks cross-branch DB manager from approving price overrides on another branch's quarantined offline sale", async () => {
    const d = db();
    await d.insert(s.products).values({ id: 1, name: "دفتر جامعي" });
    await d.insert(s.productVariants).values({ id: 1, productId: 1, sku: "SKU-OFF-1", costPrice: "5000.00" });
    await d.insert(s.productUnits).values({ id: 1, variantId: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true });
    await d.insert(s.productPrices).values({ productUnitId: 1, priceTier: "RETAIL", price: "7000.00" });
    await d.insert(s.branchStock).values({ branchId: 1, variantId: 1, quantity: 10 });

    const payload = {
      branchId: 1,
      lines: [{ variantId: 1, productUnitId: 1, quantity: "1", unitPriceOverride: "3000.00" }],
      payment: { amount: "3000.00", method: "CASH" },
      clientRequestId: "adv-off-below-cost-1",
      capturedAt: new Date(Date.now() - 3600_000).toISOString(),
      offlineReceiptNumber: "OFF-1-DEV1-99",
      deviceId: "DEV1",
      shiftId: activeShiftId,
      quarantineClassification: "UNVERIFIED_PRICE_OVERRIDE",
      cryptoProofVerifiedAtQuarantine: false,
    };
    const [ins] = await d.insert(s.offlineRecoveryItems).values({
      branchId: 1,
      channel: "RETAIL",
      offlineReceiptNumber: "OFF-1-DEV1-99",
      clientRequestId: "adv-off-below-cost-1",
      submittedByUserId: 3,
      capturedAt: new Date(Date.now() - 3600_000),
      rejectCode: "FORBIDDEN",
      rejectReason: "بيع تحت التكلفة يحتاج موافقة مدير",
      payload: JSON.stringify(payload),
    });
    const itemId = Number((ins as unknown as { insertId: number }).insertId);

    // User #4 is a manager of Branch 2 in DB (`users.branchId = 2, role = 'manager'`), even if caller passes stale actor
    await expect(
      postRecoveryItem(
        itemId,
        activeShiftId,
        { userId: 4, branchId: 1, role: "manager", isOwner: false },
        undefined,
        { approvePriceOverride: true },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("6. computeCommissionRun preserves [PLAN_UPDATED_NEEDS_RECOMPUTE] across partial branch recomputations until company-wide recompute", async () => {
    const d = db();
    await d.insert(s.employees).values([
      {
        id: 11,
        userId: 3,
        firstName: "موظف",
        lastName: "فرع1",
        branchId: 1,
        payType: "monthly",
        salary: "500000.00",
        hireDate: "2026-01-01",
        isActive: true,
        employmentStatus: "active",
      },
      {
        id: 12,
        userId: 4,
        firstName: "موظف",
        lastName: "فرع2",
        branchId: 2,
        payType: "monthly",
        salary: "500000.00",
        hireDate: "2026-01-01",
        isActive: true,
        employmentStatus: "active",
      },
    ]);

    const { planId } = await createPlan(
      {
        name: "خطة الشركة الموحدة",
        tierMode: "TARGET_PCT",
        basis: "NET_SALES",
        tiers: [{ threshold: "80", ratePct: "2", fixedBonus: "0" }],
      },
      OWNER,
    );
    await assignPlan({ employeeId: 11, planId, effectiveFrom: "2026-01" }, OWNER);
    await assignPlan({ employeeId: 12, planId, effectiveFrom: "2026-01" }, OWNER);
    await saveTargets(
      {
        period: "2026-08",
        rows: [
          { employeeId: 11, target: "1000000" },
          { employeeId: 12, target: "1000000" },
        ],
      },
      OWNER,
    );

    const draft = await computeCommissionRun("2026-08", OWNER);
    await updatePlan(
      {
        planId,
        name: "خطة الشركة الموحدة المحدثة",
        tierMode: "TARGET_PCT",
        basis: "NET_SALES",
        tiers: [{ threshold: "80", ratePct: "3", fixedBonus: "0" }],
      },
      OWNER,
    );

    expect((await getCommissionRun(draft.runId))?.planUpdatedNeedsRecompute).toBe(true);

    // Partial recompute for Branch 1 ONLY -> Branch 2 is still stale, so planUpdatedNeedsRecompute MUST stay true!
    await computeCommissionRun("2026-08", MGR1, 1);
    expect((await getCommissionRun(draft.runId))?.planUpdatedNeedsRecompute).toBe(true);

    // Full company-wide recompute clears planUpdatedNeedsRecompute
    await computeCommissionRun("2026-08", OWNER, null);
    expect((await getCommissionRun(draft.runId))?.planUpdatedNeedsRecompute).toBe(false);
  });

  it("7. concurrent requestStockAdjustment with rejectDuplicatePending serializes cleanly on parent variant row without gap-lock deadlock", async () => {
    const d = db();
    await d.insert(s.products).values({ id: 1, name: "قلم رصاص" });
    await d.insert(s.productVariants).values({ id: 1, productId: 1, sku: "SKU-ADJ-RACE-1", costPrice: "500.00" });
    await d.insert(s.productUnits).values({ id: 1, variantId: 1, unitName: "قطعة", conversionFactor: "1", isBaseUnit: true });
    await d.insert(s.branchStock).values({ branchId: 1, variantId: 1, quantity: 10 });

    const results = await Promise.allSettled([
      requestStockAdjustment(
        {
          branchId: 1,
          variantId: 1,
          targetQuantity: 15,
          reason: "STOCK_TAKE",
          notes: "جرد صباحي متوازٍ 1",
          clientRequestId: "adv-adj-race-1",
          rejectDuplicatePending: true,
        },
        MGR1,
      ),
      requestStockAdjustment(
        {
          branchId: 1,
          variantId: 1,
          targetQuantity: 14,
          reason: "STOCK_TAKE",
          notes: "جرد صباحي متوازٍ 2",
          clientRequestId: "adv-adj-race-2",
          rejectDuplicatePending: true,
        },
        CASHIER1,
      ),
    ]);

    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<{ requestId: number; status: "PENDING_APPROVAL" | "APPROVED" }> =>
        r.status === "fulfilled",
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ code: "CONFLICT" });

    // Concurrent approval of the pending request vs a new creation request must serialize without deadlock
    const pendingReqId = fulfilled[0]!.value.requestId;
    const overlapResults = await Promise.allSettled([
      approveStockAdjustment(pendingReqId, OWNER),
      requestStockAdjustment(
        {
          branchId: 1,
          variantId: 1,
          targetQuantity: 16,
          reason: "STOCK_TAKE",
          notes: "جرد متداخل مع الاعتماد",
          clientRequestId: "adv-adj-race-overlap-approve",
          rejectDuplicatePending: true,
        },
        CASHIER1,
      ),
    ]);
    // Approval must succeed (no ER_LOCK_DEADLOCK), and the overlapping creation either saw PENDING_APPROVAL (CONFLICT) or serialized after approval (fulfilled)
    expect(overlapResults[0]!.status).toBe("fulfilled");
    if (overlapResults[1]!.status === "rejected") {
      expect(overlapResults[1]!.reason).toMatchObject({ code: "CONFLICT" });
    }
  });

  it("8. multi-method EXTRA_CHARGE refunds preserve per-source-pool attribution across external approval and alternative cash settlement", async () => {
    const d = db();
    await d.insert(s.customers).values({ id: 1, name: "زبون متعدد الوسائل", phone: "07705554433" });
    await d.insert(s.deliveryParties).values({
      id: 1,
      partyType: "INDIVIDUAL",
      name: "مندوب متعدد الوسائل",
      branchId: 1,
      isActive: true,
      currentBalance: "0.00",
    });
    await d.insert(s.products).values({ id: 1, name: "ملزمة" });
    await d.insert(s.productVariants).values({ id: 1, productId: 1, sku: "SKU-MULTI-EC-1", costPrice: "4000.00" });
    await d.insert(s.productUnits).values({ id: 1, variantId: 1, unitName: "نسخة", conversionFactor: "1", isBaseUnit: true });
    await d.insert(s.productPrices).values({ productUnitId: 1, priceTier: "RETAIL", price: "10000.00" });
    await d.insert(s.branchStock).values({ branchId: 1, variantId: 1, quantity: 10 });

    const sale = await createConfirmedPosSale(
      {
        branchId: 1,
        customerId: 1,
        shiftId: activeShiftId,
        sourceType: "POS",
        payment: { method: "CASH", amount: "10000.00" },
        lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
        clientRequestId: "adv-multi-ec-sale-1",
      },
      CASHIER1,
    );
    const disp = await dispatchInvoiceToDelivery(
      {
        invoiceId: sale.invoiceId,
        partyId: 1,
        deliveryFee: "0",
        feeCollection: "SHOP",
        recipientName: "زبون متعدد الوسائل",
        recipientPhone: "07705554433",
        deliveryAddress: "بغداد زيونة",
        externalTrackingRef: "TRK-MULTI-EC-1",
        clientRequestId: "adv-multi-ec-disp-1",
      },
      MGR1,
    );
    await cancelDeliveryAssignment(
      {
        consignmentId: disp.consignmentId,
        reason: "إلغاء قبل الخروج",
        clientRequestId: "adv-multi-ec-cancel-1",
        physicalHeldConfirmed: true,
      },
      MGR1,
    );

    let cardRefundId = 0;
    let walletRefundId = 0;
    let cardSourceId = 0;
    await withTx(async (tx) => {
      const [cn] = await tx
        .select()
        .from(s.deliveryConsignments)
        .where(eq(s.deliveryConsignments.id, disp.consignmentId));
      const [cIn] = await tx.insert(s.receipts).values({
        branchId: 1,
        invoiceId: sale.invoiceId,
        direction: "IN",
        amount: "3000.00",
        paymentMethod: "CARD",
        cashBucket: null,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        referenceNumber: "EC-CARD-IN-1",
        createdBy: 3,
      });
      cardSourceId = Number((cIn as unknown as { insertId: number }).insertId);
      const [wIn] = await tx.insert(s.receipts).values({
        branchId: 1,
        invoiceId: sale.invoiceId,
        direction: "IN",
        amount: "3000.00",
        paymentMethod: "WALLET",
        cashBucket: null,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        referenceNumber: "EC-WALLET-IN-1",
        createdBy: 3,
      });
      const walletSourceId = Number((wIn as unknown as { insertId: number }).insertId);
      cardRefundId = await createPendingDeliveryRefundTx(
        tx,
        {
          cn: cn!,
          kind: "EXTRA_CHARGE",
          method: "CARD",
          amount: "3000.00",
          sourceReceiptIds: [cardSourceId],
          customerId: 1,
        },
        CASHIER1,
      );
      walletRefundId = await createPendingDeliveryRefundTx(
        tx,
        {
          cn: cn!,
          kind: "EXTRA_CHARGE",
          method: "WALLET",
          amount: "3000.00",
          sourceReceiptIds: [walletSourceId],
          customerId: 1,
        },
        CASHIER1,
      );
    });

    // Settling the CARD extra-charge refund via alternative CASH consumes ONLY the CARD source pool
    const cardAlt = await settleDeliveryPaymentRefundAlternativeCash(
      {
        branchId: 1,
        receiptId: cardRefundId,
        reason: "تسوية نقدية بديلة للأجر الإضافي بالبطاقة",
        alternativeBucket: "TREASURY",
        clientRequestId: "adv-multi-ec-card-alt",
      },
      OWNER,
    );
    expect(cardAlt.replacementReceiptId).toBeGreaterThan(0);

    // The sibling WALLET extra-charge refund MUST still succeed against its own 3,000 IQD WALLET source pool!
    const walletExec = await approveDeliveryPaymentRefund(
      {
        receiptId: walletRefundId,
        providerReference: "WALLET-REF-3000",
        clientRequestId: "adv-multi-ec-wallet-approve",
      },
      OWNER,
    );
    expect(walletExec.receiptId).toBe(walletRefundId);

    // A duplicate refund attempting to draw again from the already-settled CARD source pool MUST reject!
    let dupCardRefundId = 0;
    await withTx(async (tx) => {
      const [cn] = await tx
        .select()
        .from(s.deliveryConsignments)
        .where(eq(s.deliveryConsignments.id, disp.consignmentId));
      dupCardRefundId = await createPendingDeliveryRefundTx(
        tx,
        {
          cn: cn!,
          kind: "EXTRA_CHARGE",
          method: "CARD",
          amount: "3000.00",
          sourceReceiptIds: [cardSourceId],
          customerId: 1,
        },
        CASHIER1,
      );
    });
    await expect(
      approveDeliveryPaymentRefund(
        {
          receiptId: dupCardRefundId,
          providerReference: "CARD-DUP-REF-3000",
          clientRequestId: "adv-multi-ec-card-dup-blocked",
        },
        OWNER,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
