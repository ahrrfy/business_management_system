import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { canActivate } from "../accounting/activationGate";
import {
  approveDoubleEntryPolicy,
  prepareDoubleEntryShadowOpening,
  startDoubleEntryShadow,
} from "../accounting/doubleEntrySettings";
import {
  ACTIVATION_REQUIRED_ACCOUNT_ROLES,
  POSTING_POLICY_HASH,
  createPostingIntent,
  creditLine,
  debitLine,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import {
  approveStatutoryProfile,
  createStatutoryProfile,
  replaceStatutoryAccounts,
  replaceStatutoryMappings,
} from "../accounting/statutoryAccounting";
import { baghdadToday, todayUtcDate } from "../businessDay";
import { computeNetSalesByUser } from "../commissions/base";
import { recordStaffDeliveryConfirmation } from "../delivery/companyStatement";
import { dispatchToDelivery } from "../delivery/dispatch";
import { recordDeliveryRemittance } from "../delivery/remittance";
import * as deliverySettleSvc from "../delivery/settle";
import * as spotBonusSvc from "../employeeSpotBonusService";
import { postEntry } from "../ledgerService";
import { money } from "../money";
import { generatePayroll } from "../payrollService";
import {
  reconcileCustomerBalances,
  reconcileDeliveryFloat,
  reconcileDoubleEntry,
  reconcileEmployeeAdvances,
} from "../reconcileService";
import { plSnapshot } from "../reportsFinancialService";
import { openShift } from "../shiftService";
import { withTx } from "../tx";
import { computeSignature } from "../voucher/helpers";
import {
  approveWorkOrderControlRequest,
  requestWorkOrderControl,
} from "../workOrder/controlRequests";
import { createWorkOrder } from "../workOrder/create";
import { deliverWorkOrder } from "../workOrder/deliver";
import { markWorkOrderReady, startWorkOrder } from "../workOrder/lifecycle";
import { getWorkOrderReverseDeliveryPreflight } from "../workOrder/reverseDelivery";
import { truncateTables } from "./__testUtils__";
import {
  decideWorkOrderDesignApproval,
  requestWorkOrderDesignApproval,
} from "./helpers/legacyDesignApprovalFixture";

const BRANCH_MAIN = 1;
const OWNER = {
  userId: 1,
  branchId: BRANCH_MAIN,
  role: "admin" as const,
  isOwner: true,
};
const MAKER = {
  userId: 2,
  branchId: BRANCH_MAIN,
  role: "manager" as const,
  isOwner: false,
};
const CHECKER = {
  userId: 3,
  branchId: BRANCH_MAIN,
  role: "manager" as const,
  isOwner: false,
};
const CASHIER = {
  userId: 4,
  branchId: BRANCH_MAIN,
  role: "cashier" as const,
  isOwner: false,
};
const COURIER_USER = {
  userId: 5,
  branchId: BRANCH_MAIN,
  role: "courier" as const,
  isOwner: false,
};
const RECEPTIONIST = {
  userId: 6,
  branchId: BRANCH_MAIN,
  role: "cashier" as const,
  isOwner: false,
};
const CANCEL_ONLY_USER = {
  userId: 7,
  branchId: BRANCH_MAIN,
  role: "user" as const,
  isOwner: false,
};
const APPROVE_ONLY_USER = {
  userId: 8,
  branchId: BRANCH_MAIN,
  role: "user" as const,
  isOwner: false,
};

const ALL_ROLES = Array.from(
  new Set([
    ...ACTIVATION_REQUIRED_ACCOUNT_ROLES,
    "CASH",
    "TREASURY_CASH",
    "CARD_BANK",
    "PAYMENT_WALLET",
    "EMPLOYEE_ADVANCES",
    "DELIVERY_FLOAT",
    "COURIER_PAYABLE",
    "SALARIES",
    "SALES_FLEX",
    "WORK_IN_PROGRESS",
    "COGS",
    "INVENTORY",
    "LOSSES",
    "OTHER_LIABILITY",
    "OTHER_EXPENSE",
    "OTHER_REVENUE",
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
  if (role === "CAPITAL" || role === "RETAINED_EARNINGS") return "EQUITY";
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
    role === "DELIVERY_EXPENSE"
  ) {
    return "EXPENSE";
  }
  return "LIABILITY";
}

function db() {
  const value = getDb();
  if (!value) throw new Error("DATABASE_URL not set for tests");
  return value;
}

let checkerShiftId = 0;
let cashierReceptionShiftId = 0;

async function resetAndSeed() {
  await truncateTables([
    "documentEffects",
    "deliveryOutbox",
    "deliveryEvents",
    "deliveryLedgerEntries",
    "deliveryRemittanceLines",
    "deliveryRemittances",
    "deliveryShipmentMembers",
    "deliveryConsignments",
    "deliveryPartyMembers",
    "deliveryParties",
    "workOrderControlRequests",
    "workOrderDesignRevisions",
    "workOrderEvents",
    "workOrderMaterials",
    "workOrderImages",
    "workOrders",
    "invoiceAttributions",
    "invoiceItems",
    "invoices",
    "inventoryMovements",
    "branchStock",
    "productPrices",
    "productUnits",
    "productVariants",
    "products",
    "serviceTypes",
    "customers",
    "auditLogs",
    "journalLines",
    "journalEntries",
    "statutoryAccountMappings",
    "statutoryAccounts",
    "statutoryAccountingProfiles",
    "payrollObligationAllocations",
    "payrollRemittanceRequests",
    "payrollAccountingEvents",
    "payrollObligations",
    "payrollPenaltyAllocations",
    "payrollItems",
    "payrollRuns",
    "payrollLegalSettings",
    "employeeAdvanceRepaymentAllocations",
    "employeeAdvanceRepaymentRequests",
    "advanceSettlements",
    "employeeSpotBonuses",
    "employeeAdvances",
    "cashCustodyCounts",
    "cashDailyReconciliations",
    "accountingEntries",
    "idempotencyKeys",
    "doubleEntrySettings",
    "expenses",
    "receipts",
    "voucherCategories",
    "shifts",
    "financialPeriods",
    "monthCloseSequence",
    "employees",
    "accounts",
    "roles",
    "branches",
    "users",
  ]);

  const runner = db();
  await runner.insert(s.branches).values({
    id: BRANCH_MAIN,
    name: "الفرع الرئيسي",
    code: "MAIN",
    type: "MAIN",
  });

  await runner.insert(s.users).values([
    {
      id: OWNER.userId,
      openId: "t3-owner",
      name: "المالك العام",
      role: "admin",
      branchId: BRANCH_MAIN,
      isOwner: true,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: MAKER.userId,
      openId: "t3-maker",
      name: "مدير الموارد أ",
      role: "manager",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: CHECKER.userId,
      openId: "t3-checker",
      name: "مدير الموارد ب",
      role: "manager",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: CASHIER.userId,
      openId: "t3-cashier",
      name: "كاشير التسليم",
      role: "cashier",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: COURIER_USER.userId,
      openId: "t3-courier",
      name: "مندوب التوصيل الداخلي",
      role: "courier",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      permissionsOverride: { store: "FULL", hr: "FULL" },
      loginMethod: "local",
    },
    {
      id: RECEPTIONIST.userId,
      openId: "t3-receptionist",
      name: "موظفة الاستقبال",
      role: "cashier",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: CANCEL_ONLY_USER.userId,
      openId: "t3-cancel-only",
      name: "مفوض إلغاء مكافأة فقط",
      role: "user",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      permissionsOverride: { hr: "NONE" },
      operationPolicy: {
        version: 1,
        grants: {
          "operation.hrEnterprise.spotBonuses.cancel": true,
          "operation.hrEnterprise.spotBonuses.approve": false,
        },
      },
      loginMethod: "local",
    },
    {
      id: APPROVE_ONLY_USER.userId,
      openId: "t3-approve-only",
      name: "مفوض اعتماد مكافأة فقط",
      role: "user",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      permissionsOverride: { hr: "NONE" },
      operationPolicy: {
        version: 1,
        grants: {
          "operation.hrEnterprise.spotBonuses.approve": true,
          "operation.hrEnterprise.spotBonuses.cancel": false,
        },
      },
      loginMethod: "local",
    },
  ]);

  await runner.insert(s.accounts).values(
    ALL_ROLES.map((role, idx) => ({
      code: `ACC-${idx + 1}`,
      name: role,
      type: accountTypeForRole(role),
      systemRole: role,
      isActive: true,
    })),
  );

  await runner.insert(s.employees).values([
    {
      id: 10,
      branchId: BRANCH_MAIN,
      userId: MAKER.userId,
      firstName: "أحمد",
      lastName: "المدير",
      payType: "monthly",
      salary: "1200000.00",
      allowances: "0.00",
      employmentStatus: "active",
      isActive: true,
      hireDate: "2025-01-01",
    },
    {
      id: 11,
      branchId: BRANCH_MAIN,
      userId: COURIER_USER.userId,
      firstName: "حيدر",
      lastName: "المندوب",
      payType: "monthly",
      salary: "800000.00",
      allowances: "0.00",
      employmentStatus: "active",
      isActive: true,
      hireDate: "2025-01-01",
    },
    {
      id: 12,
      branchId: BRANCH_MAIN,
      userId: null,
      firstName: "سارة",
      lastName: "الموظفة",
      payType: "monthly",
      salary: "900000.00",
      allowances: "0.00",
      employmentStatus: "active",
      isActive: true,
      hireDate: "2025-01-01",
    },
  ]);

  await runner.insert(s.serviceTypes).values({
    name: "موافقة تصميم",
    defaultKind: "SERVICE_REQUEST",
    defaultPriority: "HIGH",
    slaHours: 24,
    blocksExecution: true,
    isActive: true,
  });

  await runner.insert(s.customers).values({
    id: 1,
    name: "عميل أوامر الشغل",
    currentBalance: "0.00",
    creditLimit: null,
  });

  await runner.insert(s.products).values({ id: 1, name: "فليكس طباعة" });
  await runner.insert(s.productVariants).values({
    id: 1,
    productId: 1,
    sku: "FLX-1",
    costPrice: "1000.00",
  });
  await runner.insert(s.productUnits).values({
    id: 1,
    variantId: 1,
    unitName: "متر",
    conversionFactor: "1",
    isBaseUnit: true,
  });
  await runner.insert(s.branchStock).values({
    variantId: 1,
    branchId: BRANCH_MAIN,
    quantity: 200,
  });

  // Fund treasury cleanly so cash disbursements & shadow opening balance reconcile
  await withTx(async (tx) => {
    const [res] = await tx.insert(s.receipts).values({
      branchId: BRANCH_MAIN,
      direction: "IN",
      amount: "10000000.00",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: OWNER.userId,
      approvedAt: new Date("2026-07-01T09:00:00.000Z"),
      referenceNumber: "TF-T3-SEED",
      description: "تمويل خزينة افتتاحي",
      createdBy: OWNER.userId,
      createdAt: new Date("2026-07-01T09:00:00.000Z"),
    });
    const source: PostingSourceComponents = {
      roleDebits: { TREASURY_CASH: "10000000.00" },
      roleCredits: { CAPITAL: "10000000.00" },
    };
    await postEntry(tx, {
      entryType: "TREASURY_FUNDING",
      branchId: BRANCH_MAIN,
      receiptId: res.insertId,
      amount: money("10000000.00"),
      entryDate: new Date("2026-07-01T09:00:00.000Z"),
      dedupeKey: "TF:T3:SEED",
      notes: "تمويل خزينة افتتاحي",
      createdBy: OWNER.userId,
      postingIntent: createPostingIntent(
        "TREASURY_FUNDING_CAPITAL",
        "TREASURY_FUNDING",
        [
          debitLine("TREASURY_CASH", "10000000.00"),
          creditLine("CAPITAL", "10000000.00"),
        ],
        source,
      ),
      postingSourceComponents: source,
    });
  });

  const checkerShift = await openShift(
    { branchId: BRANCH_MAIN, openingBalance: "1000000.00", shiftType: "RETAIL" },
    CHECKER,
  );
  checkerShiftId = Number(checkerShift.shiftId);

  const recShift = await openShift(
    {
      branchId: BRANCH_MAIN,
      openingBalance: "1000000.00",
      shiftType: "RECEPTION",
    },
    CASHIER,
  );
  cashierReceptionShiftId = Number(recShift.shiftId);
}

async function seedStatutoryProfile() {
  const observedRoles = await db()
    .selectDistinct({ role: s.journalLines.role })
    .from(s.journalLines);
  const current = await db().select().from(s.accounts);
  const existingRoles = new Set(
    current
      .map((row) => row.systemRole)
      .filter((role): role is string => Boolean(role)),
  );
  const missingRoles = observedRoles
    .map((row) => row.role)
    .filter((role) => !existingRoles.has(role));
  if (missingRoles.length > 0) {
    await db().insert(s.accounts).values(
      missingRoles.map((role, idx) => ({
        code: `ACC-OBS-${idx + 1}`,
        name: role,
        type: accountTypeForRole(role),
        systemRole: role,
        isActive: true,
      })),
    );
  }
  const internal = await db()
    .select()
    .from(s.accounts)
    .where(eq(s.accounts.isActive, true));
  await withTx(async (tx) => {
    const { id: profileId } = await createStatutoryProfile(
      tx,
      {
        profileKey: `T3_STAT_${randomUUID().slice(0, 8)}`,
        version: 1,
        name: "دليل اختبار المهمة 3",
        authorityReference: "REF-T3-001",
        effectiveFrom: "2026-01-01",
      },
      OWNER.userId,
    );
    await replaceStatutoryAccounts(
      tx,
      profileId,
      internal.map((acc, idx) => ({
        code: `ST3-${idx + 1}`,
        name: `نظامي ${acc.name}`,
        type: acc.type,
        normalBalance:
          acc.type === "ASSET" || acc.type === "EXPENSE"
            ? ("DEBIT" as const)
            : ("CREDIT" as const),
      })),
    );
    const statRows = await tx
      .select()
      .from(s.statutoryAccounts)
      .where(eq(s.statutoryAccounts.profileId, profileId));
    await replaceStatutoryMappings(
      tx,
      profileId,
      internal.map((acc, idx) => ({
        internalAccountId: Number(acc.id),
        statutoryAccountId: Number(statRows[idx]!.id),
      })),
      OWNER.userId,
    );
    await approveStatutoryProfile(
      tx,
      {
        profileId,
        accountantName: "محاسب قانوني",
        approvalReference: "STAT-T3-APP",
      },
      OWNER.userId,
    );
  });
}

async function enableShadowAndPrepare() {
  const prep0 = await prepareDoubleEntryShadowOpening({
    actorId: OWNER.userId,
    allocations: [],
  });
  const prep = await prepareDoubleEntryShadowOpening({
    actorId: OWNER.userId,
    allocations: prep0.preview.branchTotals
      .filter((bt) => !money(bt.difference).isZero())
      .map((bt) => ({
        branchId: bt.branchId,
        role: "CAPITAL" as const,
        debit: money(bt.difference).lt(0)
          ? money(bt.difference).abs().toFixed(2)
          : "0.00",
        credit: money(bt.difference).gt(0)
          ? money(bt.difference).toFixed(2)
          : "0.00",
      })),
  });
  await withTx((tx) =>
    startDoubleEntryShadow(tx, {
      actorId: OWNER.userId,
      preparationToken: prep.preparationToken,
      expectedOpeningHash: prep.preview.openingHash,
      allocations: prep.preview.manualAllocations,
      auditContext: {
        user: { id: OWNER.userId, role: "admin", branchId: BRANCH_MAIN },
        req: { headers: {}, ip: "127.0.0.1" },
      } as never,
    }),
  );
  return prep;
}

async function approvePolicyVerifyGateAndSwitchActive(
  prep: Awaited<ReturnType<typeof enableShadowAndPrepare>>,
) {
  await seedStatutoryProfile();
  await withTx((tx) =>
    approveDoubleEntryPolicy(tx, {
      actorId: OWNER.userId,
      reference: `POL-T3-${randomUUID().slice(0, 8)}`,
      accountantName: "محاسب قانوني",
      auditContext: {
        user: { id: OWNER.userId, role: "admin", branchId: BRANCH_MAIN },
        req: { headers: {}, ip: "127.0.0.1" },
      } as never,
    }),
  );
  const futureAfterShadow = new Date(Date.now() + 35 * 86_400_000);
  const readiness = await canActivate({
    now: futureAfterShadow,
    requireStatutoryCompliance: true,
  });
  expect(readiness.blockers).toEqual([]);
  expect(readiness.voucherCategoryMappingIssueCount).toBe(0);
  expect(readiness.ok).toBe(true);

  await db()
    .update(s.doubleEntrySettings)
    .set({
      mode: "ACTIVE",
      policyApprovalReference: "POL-T3-ACTIVE",
      policyApprovalPolicyHash: POSTING_POLICY_HASH,
      policyApprovalCycleId: prep.preview.cycleId,
      policyApprovalOpeningHash: prep.preview.openingHash,
      policyAccountantName: "محاسب قانوني",
      policyApprovedAt: new Date(),
      policyApprovedBy: OWNER.userId,
    })
    .where(eq(s.doubleEntrySettings.id, 1));
}

describe("Task 3: Spot Bonus Return, Delivery Shortfall-to-Advance Bridge & Work Order reverseDelivery Fixes", () => {
  beforeEach(async () => {
    await resetAndSeed();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("(a) cancelSpotBonus enforces hrEnterprise.spotBonuses.cancel + self-dealing ban, and returnSpotBonusCash handles CASH (TREASURY & DRAWER) + CARD/TRANSFER with EMP-BONUS-RETURN:<id>, passes activationGate, and reduces SALARIES across OFF/SHADOW/ACTIVE", async () => {
    const { returnSpotBonusCash } = spotBonusSvc;
    expect(typeof returnSpotBonusCash).toBe("function");

    // 1. Permission fix on cancelSpotBonus: user with cancel=true & approve=false succeeds; approve-only fails; self-dealing fails
    const draftForPerm = await spotBonusSvc.createSpotBonus(MAKER, {
      employeeId: 12,
      amount: "40000.00",
      reason: "اختبار صلاحية الإلغاء",
    });
    await expect(
      spotBonusSvc.cancelSpotBonus(APPROVE_ONLY_USER, {
        id: draftForPerm.id,
        reason: "لا أملك صلاحية الإلغاء",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const cancelledByCancelOnly = await spotBonusSvc.cancelSpotBonus(
      CANCEL_ONLY_USER,
      {
        id: draftForPerm.id,
        reason: "إلغاء بصلاحية الإلغاء المحددة",
      },
    );
    expect(cancelledByCancelOnly.status).toBe("CANCELLED");

    // Self-dealing on cancelSpotBonus: bonus belongs to employee 10 (userId = MAKER.userId)
    const selfDraft = await spotBonusSvc.createSpotBonus(CHECKER, {
      employeeId: 10,
      amount: "30000.00",
      reason: "مكافأة للمدير أ",
    });
    await expect(
      spotBonusSvc.cancelSpotBonus(MAKER, {
        id: selfDraft.id,
        reason: "محاولة إلغاء ذاتي",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2. OFF mode: pay 100,000 from TREASURY, then returnCash into TREASURY -> SALARIES drops from 100,000 to 0.00
    const txDate = todayUtcDate();
    const bTreasury = await spotBonusSvc.createSpotBonus(MAKER, {
      employeeId: 12,
      amount: "100000.00",
      reason: "مكافأة مبيعات استثنائية",
      disbursementType: "CASH_TREASURY",
    });
    await spotBonusSvc.approveSpotBonus(CHECKER, bTreasury.id);
    await spotBonusSvc.paySpotBonusCash(OWNER, {
      id: bTreasury.id,
      cashBucket: "TREASURY",
    });

    const plBeforeReturn = await plSnapshot(txDate, txDate, BRANCH_MAIN);
    expect(money(plBeforeReturn.totalExpenses).toFixed(2)).toBe("100000.00");

    // Maker-Checker ban: creator (MAKER) cannot return without owner
    await expect(
      returnSpotBonusCash(MAKER, {
        id: bTreasury.id,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        reason: "استرداد من نفس المنشئ",
        clientRequestId: "ret-maker-blocked",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Self-dealing ban on returnSpotBonusCash: employee 10 (userId = MAKER.userId), created by OWNER so CHECKER can later return into drawer
    const bSelfPaid = await spotBonusSvc.createSpotBonus(OWNER, {
      employeeId: 10,
      amount: "50000.00",
      reason: "مكافأة مصروفة للمدير أ",
      disbursementType: "CASH_TREASURY",
    });
    await spotBonusSvc.approveSpotBonus(OWNER, bSelfPaid.id);
    await spotBonusSvc.paySpotBonusCash(OWNER, {
      id: bSelfPaid.id,
      cashBucket: "TREASURY",
    });
    await expect(
      returnSpotBonusCash(MAKER, {
        id: bSelfPaid.id,
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: checkerShiftId,
        reason: "محاولة استرداد مكافأة ذاتية",
        clientRequestId: "ret-self-blocked",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Valid TREASURY return + idempotency replay
    const retTreasury = await returnSpotBonusCash(OWNER, {
      id: bTreasury.id,
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      reason: "إرجاع المكافأة لخطأ في الاحتساب",
      clientRequestId: "ret-treasury-1",
    });
    expect(retTreasury.status).toBe("CANCELLED");
    expect(retTreasury.returnReceiptId).toBeGreaterThan(0);

    const replayTreasury = await returnSpotBonusCash(OWNER, {
      id: bTreasury.id,
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      reason: "إرجاع المكافأة لخطأ في الاحتساب",
      clientRequestId: "ret-treasury-1",
    });
    expect(replayTreasury.returnReceiptId).toBe(retTreasury.returnReceiptId);
    expect(replayTreasury.idempotentReplay).toBe(true);

    const [returnedBonusRow] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, bTreasury.id));
    expect(returnedBonusRow?.status).toBe("CANCELLED");
    expect(Number(returnedBonusRow?.returnReceiptId)).toBe(
      retTreasury.returnReceiptId,
    );
    expect(returnedBonusRow?.returnedById).toBe(OWNER.userId);
    expect(returnedBonusRow?.returnReason).toContain("إرجاع المكافأة");

    const [retReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, retTreasury.returnReceiptId));
    expect(retReceipt?.direction).toBe("IN");
    expect(retReceipt?.referenceNumber).toBe(`EMP-BONUS-RETURN:${bTreasury.id}`);
    expect(retReceipt?.cashBucket).toBe("TREASURY");
    expect(retReceipt?.signatureHash).toBe(
      computeSignature({
        id: Number(retReceipt!.id),
        amount: retReceipt!.amount,
        partyType: retReceipt!.partyType ?? "OTHER",
        partyId: retReceipt!.partyId,
        paymentMethod: retReceipt!.paymentMethod as "CASH",
        voucherDate: retReceipt!.voucherDate!.toISOString().slice(0, 10),
        voucherNumber: retReceipt!.voucherNumber!,
        createdBy: Number(retReceipt!.createdBy),
        approvedBy: retReceipt!.approvedBy,
        branchId: Number(retReceipt!.branchId),
      }),
    );

    // Return selfPaid by OWNER leaving only 0 net salaries once returned via DRAWER
    const retDrawer = await returnSpotBonusCash(CHECKER, {
      id: bSelfPaid.id,
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: checkerShiftId,
      reason: "استرداد نقدي إلى درج الوردية",
      clientRequestId: "ret-drawer-1",
    });
    expect(retDrawer.status).toBe("CANCELLED");
    const [drawerReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, retDrawer.returnReceiptId));
    expect(drawerReceipt?.cashBucket).toBe("DRAWER");
    expect(Number(drawerReceipt?.shiftId)).toBe(checkerShiftId);

    const plAfterOffReturns = await plSnapshot(txDate, txDate, BRANCH_MAIN);
    expect(money(plAfterOffReturns.totalExpenses).toFixed(2)).toBe("0.00");
    expect(money(plAfterOffReturns.revenue).toFixed(2)).toBe("0.00");

    // 3. SHADOW -> canActivate -> ACTIVE mode: test CARD and TRANSFER returns + ProfitLoss parity
    const prepA = await enableShadowAndPrepare();

    const bCard = await spotBonusSvc.createSpotBonus(MAKER, {
      employeeId: 12,
      amount: "80000.00",
      reason: "مكافأة في وضع الظل ١",
      disbursementType: "CASH_TREASURY",
    });
    await spotBonusSvc.approveSpotBonus(CHECKER, bCard.id);
    await spotBonusSvc.paySpotBonusCash(OWNER, {
      id: bCard.id,
      cashBucket: "TREASURY",
    });

    const bTransfer = await spotBonusSvc.createSpotBonus(MAKER, {
      employeeId: 12,
      amount: "45000.00",
      reason: "مكافأة في وضع الظل ٢",
      disbursementType: "CASH_TREASURY",
    });
    await spotBonusSvc.approveSpotBonus(CHECKER, bTransfer.id);
    await spotBonusSvc.paySpotBonusCash(OWNER, {
      id: bTransfer.id,
      cashBucket: "TREASURY",
    });

    const retCard = await returnSpotBonusCash(OWNER, {
      id: bCard.id,
      paymentMethod: "CARD",
      cardLastFour: "4821",
      referenceNumber: "POS-RET-4821",
      reason: "استرداد بالبطاقة المصرفية",
      clientRequestId: "ret-card-shadow-1",
    });
    const [cardReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, retCard.returnReceiptId));
    expect(cardReceipt?.paymentMethod).toBe("CARD");
    expect(cardReceipt?.cashBucket).toBeNull();
    expect(cardReceipt?.shiftId).toBeNull();

    const plShadowMid = await plSnapshot(txDate, txDate, BRANCH_MAIN);
    expect(money(plShadowMid.totalExpenses).toFixed(2)).toBe("45000.00");
    expect(plShadowMid.expenseLines).toEqual([
      { key: "SALARIES", label: "الرواتب والأجور", amount: "45000.00" },
    ]);

    const currentPeriod = txDate.slice(0, 7);
    const reconA = await reconcileDoubleEntry({
      month: currentPeriod,
      branchId: BRANCH_MAIN,
    });
    expect(reconA.ok).toBe(true);
    await approvePolicyVerifyGateAndSwitchActive(prepA);

    // Now in ACTIVE mode: return bTransfer (45,000) via TRANSFER -> SALARIES drops to 0.00!
    await returnSpotBonusCash(OWNER, {
      id: bTransfer.id,
      paymentMethod: "TRANSFER",
      referenceNumber: "TRX-RET-9901",
      reason: "استرداد بحوالة مصرفية في الوضع النشط",
      clientRequestId: "ret-transfer-active-1",
    });

    const plActiveFinal = await plSnapshot(txDate, txDate, BRANCH_MAIN);
    expect(money(plActiveFinal.totalExpenses).toFixed(2)).toBe("0.00");
    expect(money(plActiveFinal.revenue).toFixed(2)).toBe("0.00");
    expect(
      (
        await reconcileDoubleEntry({
          month: currentPeriod,
          branchId: BRANCH_MAIN,
        })
      ).ok,
    ).toBe(true);
  });

  it("(b) convertDeliveryShortfallToAdvance bridges internal courier shortfall to OTHER_DEDUCTION advance, syncs draft payroll, keeps reconcileDeliveryFloat === [] in OFF & ACTIVE modes, and blocks self-dealing", async () => {
    const { convertDeliveryShortfallToAdvance } = deliverySettleSvc;
    expect(typeof convertDeliveryShortfallToAdvance).toBe("function");

    const runner = db();
    await runner.insert(s.deliveryParties).values([
      {
        id: 1,
        name: "حيدر المندوب الداخلي",
        partyType: "INDIVIDUAL",
        userId: COURIER_USER.userId,
        branchId: BRANCH_MAIN,
        currentBalance: "0.00",
      },
      {
        id: 2,
        name: "شركة توصيل خارجية",
        partyType: "COMPANY",
        userId: null,
        branchId: BRANCH_MAIN,
        currentBalance: "0.00",
      },
    ]);

    // Seed an authentic courier shortfall of 60,000 IQD in OFF mode
    await withTx(async (tx) => {
      await tx
        .update(s.deliveryParties)
        .set({ currentBalance: "60000.00" })
        .where(eq(s.deliveryParties.id, 1));
      await tx.insert(s.deliveryLedgerEntries).values({
        eventKey: "T3:SHORTFALL_ASSIGNED:PARTY1:1",
        partyId: 1,
        branchId: BRANCH_MAIN,
        entryType: "SHORTFALL_ASSIGNED",
        amount: "60000.00",
        shortfallReason: "COURIER_CASH_LOST",
        createdBy: OWNER.userId,
      });
      await postEntry(tx, {
        entryType: "DELIVERY_DISPATCH",
        postingIntent: createPostingIntent(
          "DELIVERY_DISPATCH_COD",
          "DELIVERY_DISPATCH",
          [],
        ),
        branchId: BRANCH_MAIN,
        deliveryPartyId: 1,
        amount: money("60000.00"),
        dedupeKey: "T3:DISPATCH:PARTY1:1",
      });
    });
    expect(await reconcileDeliveryFloat()).toEqual([]);

    // Generate a draft payroll run for current period BEFORE converting shortfall so we verify live draft sync!
    const period = baghdadToday().slice(0, 7);
    const draftRun = await generatePayroll(period, OWNER);
    const draftRunId = Number(draftRun.id);
    const [itemBefore] = await runner
      .select()
      .from(s.payrollItems)
      .where(
        and(
          eq(s.payrollItems.runId, draftRunId),
          eq(s.payrollItems.employeeId, 11),
        ),
      );
    expect(money(itemBefore!.advanceDeduction).toFixed(2)).toBe("0.00");

    // 1. Self-dealing ban: courier himself cannot convert his own shortfall when !isOwner
    await expect(
      convertDeliveryShortfallToAdvance(COURIER_USER, {
        partyId: 1,
        amount: "25000.00",
        reason: "محاولة تحويل ذاتي",
        clientRequestId: "bridge-self-blocked",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2. External COMPANY party is rejected
    await expect(
      convertDeliveryShortfallToAdvance(CHECKER, {
        partyId: 2,
        amount: "10000.00",
        reason: "محاولة تحويل شركة خارجية",
        clientRequestId: "bridge-company-blocked",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 3. Convert 40,000 of the 60,000 shortfall in OFF mode with monthlyDeduction = 25,000
    const convertedOff = await convertDeliveryShortfallToAdvance(CHECKER, {
      partyId: 1,
      amount: "40000.00",
      monthlyDeduction: "25000.00",
      reason: "تحويل عجز تحصيل المندوب إلى سلفة تُستقطع من الراتب",
      clientRequestId: "bridge-off-1",
    });
    expect(convertedOff.partyBalanceAfter).toBe("20000.00");
    expect(convertedOff.advanceId).toBeGreaterThan(0);
    expect(convertedOff.accountingEntryId).toBeGreaterThan(0);

    // Idempotent replay
    const replayOff = await convertDeliveryShortfallToAdvance(CHECKER, {
      partyId: 1,
      amount: "40000.00",
      monthlyDeduction: "25000.00",
      reason: "تحويل عجز تحصيل المندوب إلى سلفة تُستقطع من الراتب",
      clientRequestId: "bridge-off-1",
    });
    expect(replayOff.advanceId).toBe(convertedOff.advanceId);
    expect(replayOff.idempotentReplay).toBe(true);

    const [advOff] = await runner
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, convertedOff.advanceId));
    expect(advOff?.employeeId).toBe(11);
    expect(advOff?.sourceType).toBe("OTHER_DEDUCTION");
    expect(advOff?.payrollPeriod).toBeNull();
    expect(advOff?.amount).toBe("40000.00");
    expect(advOff?.remaining).toBe("40000.00");
    expect(advOff?.monthlyDeduction).toBe("25000.00");
    expect(advOff?.status).toBe("ACTIVE");
    expect(Number(advOff?.sourceEntryId)).toBe(convertedOff.accountingEntryId);

    const settledRowsOff = await runner
      .select()
      .from(s.deliveryLedgerEntries)
      .where(
        and(
          eq(s.deliveryLedgerEntries.partyId, 1),
          eq(s.deliveryLedgerEntries.entryType, "SHORTFALL_SETTLED"),
        ),
      );
    expect(settledRowsOff.map((r) => r.amount)).toEqual(["40000.00"]);

    // Verify draft payroll item synced automatically (monthlyDeduction = 25,000)
    const [itemAfterOff] = await runner
      .select()
      .from(s.payrollItems)
      .where(
        and(
          eq(s.payrollItems.runId, draftRunId),
          eq(s.payrollItems.employeeId, 11),
        ),
      );
    expect(money(itemAfterOff!.advanceDeduction).toFixed(2)).toBe("25000.00");

    expect(await reconcileDeliveryFloat()).toEqual([]);

    // 4. Transition to ACTIVE double-entry mode and convert the remaining 20,000 shortfall
    const prepB = await enableShadowAndPrepare();
    await approvePolicyVerifyGateAndSwitchActive(prepB);

    const convertedActive = await convertDeliveryShortfallToAdvance(OWNER, {
      partyId: 1,
      amount: "20000.00",
      reason: "تحويل باقي عجز التوصيل في الوضع النشط",
      clientRequestId: "bridge-active-2",
    });
    expect(convertedActive.partyBalanceAfter).toBe("0.00");

    const [entryActive] = await runner
      .select()
      .from(s.accountingEntries)
      .where(eq(s.accountingEntries.id, convertedActive.accountingEntryId));
    expect(entryActive?.entryType).toBe("DELIVERY_REMIT");
    expect(entryActive?.postingProfile).toBe(
      "DELIVERY_SHORTFALL_TO_EMPLOYEE_ADVANCE",
    );

    // Draft payroll item now reflects 25,000 + 20,000 = 45,000
    const [itemAfterActive] = await runner
      .select()
      .from(s.payrollItems)
      .where(
        and(
          eq(s.payrollItems.runId, draftRunId),
          eq(s.payrollItems.employeeId, 11),
        ),
      );
    expect(money(itemAfterActive!.advanceDeduction).toFixed(2)).toBe(
      "45000.00",
    );

    expect(await reconcileDeliveryFloat()).toEqual([]);
    expect(await reconcileEmployeeAdvances()).toEqual([]);
    expect(
      (await reconcileDoubleEntry({ month: period, branchId: BRANCH_MAIN })).ok,
    ).toBe(true);
  });

  it("(c) workOrders.reverseDelivery reverses SHORTFALL_ASSIGNED via SHORTFALL_SETTLED with 0.00 float/AR drift and preserves original creator commission attribution across reopen: true + re-delivery", async () => {
    const runner = db();
    await runner.insert(s.deliveryParties).values({
      id: 1,
      name: "حيدر المندوب",
      partyType: "INDIVIDUAL",
      userId: COURIER_USER.userId,
      branchId: BRANCH_MAIN,
      currentBalance: "0.00",
    });
    await runner.insert(s.deliveryPartyMembers).values({
      partyId: 1,
      userId: COURIER_USER.userId,
      memberRole: "DRIVER",
      isActive: true,
    });

    const prepC = await enableShadowAndPrepare();
    await approvePolicyVerifyGateAndSwitchActive(prepC);

    // 1. RECEPTIONIST (userId=6) creates Work Order #1 (50,000 IQD, COD delivery)
    const recShift = await openShift(
      {
        branchId: BRANCH_MAIN,
        openingBalance: "500000.00",
        shiftType: "RECEPTION",
      },
      RECEPTIONIST,
    );
    const createdWo = await createWorkOrder(
      {
        branchId: BRANCH_MAIN,
        customerId: 1,
        baseVariantId: 1,
        title: "لوحة إعلانية مع توصيل",
        quantity: 1,
        salePrice: "50000.00",
        deposit: "0",
        hasDelivery: true,
        paymentMode: "COD",
        materials: [{ variantId: 1, baseQuantity: 2 }],
        clientRequestId: "wo-c06-1",
      } as never,
      { ...RECEPTIONIST, shiftId: Number(recShift.shiftId) } as never,
    );
    const workOrderId = Number(
      (createdWo as { workOrderId: number }).workOrderId,
    );

    const designReq = await requestWorkOrderDesignApproval(
      {
        workOrderId,
        requestKey: `design-req-${randomUUID()}`,
        note: "اعتماد التصميم",
      },
      RECEPTIONIST,
    );
    await decideWorkOrderDesignApproval(
      {
        approvalId: Number(designReq.approval.id),
        decisionKey: `design-dec-${randomUUID()}`,
        decision: "APPROVED",
        reason: "موافقة العميل",
        evidence: {
          type: "WHATSAPP_MESSAGE",
          reference: `wamid.c06.${randomUUID()}`,
        },
      },
      MAKER,
    );
    await startWorkOrder(workOrderId, RECEPTIONIST);
    await markWorkOrderReady(workOrderId, RECEPTIONIST);

    // 2. CASHIER (userId=4) dispatches to courier, courier collects 35,000 + 15,000 SHORTFALL_ASSIGNED, and remits the 35,000 cash
    const dispatched = await dispatchToDelivery(
      {
        workOrderId,
        partyId: 1,
        assignedUserId: COURIER_USER.userId,
        clientRequestId: "wo-c06-dispatch-1",
        externalTrackingRef: "TRK-C06-001",
      },
      CASHIER as never,
    );
    await recordStaffDeliveryConfirmation(
      {
        consignmentId: dispatched.consignmentId,
        collectedAmount: "35000.00",
        evidence: "اتصال تأكيد التسليم مع خصم خطأ تسعير المندوب",
        shortfallReason: "WRONG_PRICE_QUOTED",
        clientRequestId: "wo-c06-confirm-1",
      },
      MAKER,
    );
    await recordDeliveryRemittance(
      {
        branchId: BRANCH_MAIN,
        partyId: 1,
        targetShiftId: cashierReceptionShiftId,
        lines: [
          {
            consignmentId: dispatched.consignmentId,
            collectedAmount: "35000.00",
          },
        ],
        countedCash: "35000.00",
        clientRequestId: "wo-c06-remit-1",
      },
      CASHIER,
    );

    // Before reverseDelivery: courier owes 15,000 shortfall, customer owes 0, float drift is 0
    const [partyBefore] = await runner
      .select()
      .from(s.deliveryParties)
      .where(eq(s.deliveryParties.id, 1));
    expect(partyBefore?.currentBalance).toBe("15000.00");
    expect(await reconcileDeliveryFloat()).toEqual([]);
    expect(await reconcileCustomerBalances()).toEqual([]);

    // Also simulate a legacy/historical invoice without invoiceAttributions rows on inv1
    // (where invoices.createdBy was overwritten to CASHIER, so attribution relied on workOrders.createdBy!)
    await runner
      .delete(s.invoiceAttributions)
      .where(eq(s.invoiceAttributions.invoiceId, dispatched.invoiceId));
    await runner
      .update(s.invoices)
      .set({ createdBy: CASHIER.userId, salesRepId: null })
      .where(eq(s.invoices.id, dispatched.invoiceId));

    // 3. Reverse delivery with reopen: true (requested by MAKER, approved by CHECKER, refund from CASHIER's reception shift)
    const preflight = await getWorkOrderReverseDeliveryPreflight(
      workOrderId,
      MAKER,
    );
    expect(preflight.eligible).toBe(true);
    if (!preflight.eligible) throw new Error("preflight must be eligible");
    expect(preflight.netPaid).toBe("35000.00");

    const ctrlReq = await requestWorkOrderControl(
      {
        requestType: "REVERSE_DELIVERY",
        requestKey: "wo-c06-reverse-req-1",
        workOrderId,
        baseVersion: preflight.version,
        reason: "إعادة فتح الأمر لتعديل المقاس وإعادة التسليم",
        payload: {
          expectedVersion: preflight.version,
          reopen: true,
          refundShiftId: cashierReceptionShiftId,
          refundSources: preflight.refundSources,
        },
      },
      MAKER,
    );
    await approveWorkOrderControlRequest(
      Number(ctrlReq.id),
      CHECKER,
      "موافقة المراجع على العكس وإعادة الفتح",
    );

    // Verify SHORTFALL_ASSIGNED (15,000) was reversed via SHORTFALL_SETTLED, courier balance is 0.00, customer balance is 0.00, and reconciliations are 0.00!
    const [partyAfterReverse] = await runner
      .select()
      .from(s.deliveryParties)
      .where(eq(s.deliveryParties.id, 1));
    expect(partyAfterReverse?.currentBalance).toBe("0.00");

    const [customerAfterReverse] = await runner
      .select()
      .from(s.customers)
      .where(eq(s.customers.id, 1));
    expect(customerAfterReverse?.currentBalance).toBe("0.00");

    const shortfallSettledRows = await runner
      .select()
      .from(s.deliveryLedgerEntries)
      .where(
        and(
          eq(s.deliveryLedgerEntries.consignmentId, dispatched.consignmentId),
          eq(s.deliveryLedgerEntries.entryType, "SHORTFALL_SETTLED"),
        ),
      );
    expect(shortfallSettledRows.map((r) => r.amount)).toEqual(["15000.00"]);

    expect(await reconcileDeliveryFloat()).toEqual([]);
    expect(await reconcileCustomerBalances()).toEqual([]);
    expect(
      (
        await reconcileDoubleEntry({
          month: todayUtcDate().slice(0, 7),
          branchId: BRANCH_MAIN,
        })
      ).ok,
    ).toBe(true);

    // 4. Re-deliver the reopened work order via CASHIER (a different user from RECEPTIONIST!)
    await runner
      .update(s.workOrders)
      .set({ hasDelivery: false, paymentMode: "PREPAID" })
      .where(eq(s.workOrders.id, workOrderId));
    const redelivered = await deliverWorkOrder(
      {
        workOrderId,
        payment: { amount: "50000.00", method: "CASH" },
        shiftId: cashierReceptionShiftId,
        clientRequestId: "wo-c06-redeliver-2",
      } as never,
      CASHIER as never,
    );
    expect(redelivered.invoiceId).not.toBe(dispatched.invoiceId);

    // 5. Verify commission base attributes 100% net sales (50,000) and workOrderCount = 1 to RECEPTIONIST (original creator), NOT CASHIER or CHECKER!
    // Commission ranges use UTC ledger entryDate, not the Baghdad civil month.
    const period = todayUtcDate().slice(0, 7);
    const commMap = await computeNetSalesByUser(runner, period, BRANCH_MAIN);

    const recComm = commMap.get(RECEPTIONIST.userId);
    expect(recComm).toBeDefined();
    expect(recComm!.sales.minus(recComm!.returns).toFixed(2)).toBe("50000.00");
    expect(recComm!.workOrderCount).toBe(1);

    expect(commMap.get(CASHIER.userId)).toBeUndefined();
    expect(commMap.get(CHECKER.userId)).toBeUndefined();
    expect(commMap.get(MAKER.userId)).toBeUndefined();
  });

  it("(d) Fix Round 1: rejects non-active employee in empPreview, applies FIFO so settled CN#1 remittance shortfall never consumes CN#2 open shortfall, records DELIVERY_CUSTODY via reversalEngine, and ignores legacy non-numeric REVERSED eventKeys", async () => {
    const runner = db();

    await runner.insert(s.deliveryParties).values({
      id: 1,
      name: "حيدر المندوب",
      partyType: "INDIVIDUAL",
      userId: COURIER_USER.userId,
      branchId: BRANCH_MAIN,
      currentBalance: "0.00",
    });
    await runner.insert(s.deliveryPartyMembers).values({
      partyId: 1,
      userId: COURIER_USER.userId,
      memberRole: "DRIVER",
      isActive: true,
    });

    // Helper to create, approve design, start, mark ready, and dispatch a COD work order
    const createAndDispatchWo = async (
      key: string,
      salePrice: string,
      trackingRef: string,
    ) => {
      const wo = await createWorkOrder(
        {
          branchId: BRANCH_MAIN,
          customerId: 1,
          baseVariantId: 1,
          title: `طلب ${key}`,
          quantity: 1,
          salePrice,
          deposit: "0",
          hasDelivery: true,
          paymentMode: "COD",
          materials: [{ variantId: 1, baseQuantity: 1 }],
          clientRequestId: `wo-r1-${key}`,
        } as never,
        { ...CASHIER, shiftId: cashierReceptionShiftId } as never,
      );
      const woId = Number((wo as { workOrderId: number }).workOrderId);
      const dReq = await requestWorkOrderDesignApproval(
        {
          workOrderId: woId,
          requestKey: `dreq-${key}-${randomUUID()}`,
          note: "تصميم",
        },
        CASHIER,
      );
      await decideWorkOrderDesignApproval(
        {
          approvalId: Number(dReq.approval.id),
          decisionKey: `ddec-${key}-${randomUUID()}`,
          decision: "APPROVED",
          reason: "موافقة",
          evidence: {
            type: "WHATSAPP_MESSAGE",
            reference: `wamid.${key}.${randomUUID()}`,
          },
        },
        MAKER,
      );
      await startWorkOrder(woId, CASHIER);
      await markWorkOrderReady(woId, CASHIER);
      const disp = await dispatchToDelivery(
        {
          workOrderId: woId,
          partyId: 1,
          assignedUserId: COURIER_USER.userId,
          clientRequestId: `disp-r1-${key}`,
          externalTrackingRef: trackingRef,
        },
        CASHIER as never,
      );
      return { workOrderId: woId, ...disp };
    };

    // 2. CN#1 (30,000): courier collects full 30,000 from customer, remits 20,000 cash + 10,000 remittance shortfall
    const wo1 = await createAndDispatchWo("cn1", "30000.00", "TRK-R1-CN1");
    await recordStaffDeliveryConfirmation(
      {
        consignmentId: wo1.consignmentId,
        collectedAmount: "30000.00",
        evidence: "تأكيد استلام العميل كامل المبلغ",
        clientRequestId: "confirm-r1-cn1",
      },
      MAKER,
    );
    await recordDeliveryRemittance(
      {
        branchId: BRANCH_MAIN,
        partyId: 1,
        targetShiftId: cashierReceptionShiftId,
        lines: [
          { consignmentId: wo1.consignmentId, collectedAmount: "30000.00" },
        ],
        countedCash: "20000.00",
        shortfall: { reason: "WRONG_PRICE_QUOTED" },
        clientRequestId: "remit-r1-cn1",
      },
      CASHIER,
    );

    // Verify terminated employee status is rejected cleanly, then active status succeeds
    await runner
      .update(s.employees)
      .set({ employmentStatus: "terminated", isActive: false })
      .where(eq(s.employees.id, 11));
    await expect(
      deliverySettleSvc.convertDeliveryShortfallToAdvance(CHECKER, {
        partyId: 1,
        amount: "4000.00",
        reason: "محاولة تحويل لموظف منتهية خدمته",
        clientRequestId: "bridge-r1-term-blocked",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await runner
      .update(s.employees)
      .set({ employmentStatus: "active", isActive: true })
      .where(eq(s.employees.id, 11));

    const bridgedPart =
      await deliverySettleSvc.convertDeliveryShortfallToAdvance(CHECKER, {
        partyId: 1,
        amount: "4000.00",
        reason: "تحويل جزء من عجز التوريد الأول للراتب",
        clientRequestId: "bridge-r1-part1",
      });
    const [bridgedAdv] = await runner
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, bridgedPart.advanceId));
    expect(bridgedAdv?.employeeId).toBe(11);

    // Settle remaining 6,000 of CN#1's remittance shortfall in cash via settleDeliveryBalance -> CN#1 shortfall is now 100% settled!
    await deliverySettleSvc.settleDeliveryBalance(
      {
        branchId: BRANCH_MAIN,
        partyId: 1,
        amount: "6000.00",
        shiftType: "RECEPTION",
        targetShiftId: cashierReceptionShiftId,
        clientRequestId: "settle-r1-cn1-rest",
      },
      CASHIER,
    );
    expect(
      (
        await runner
          .select()
          .from(s.deliveryParties)
          .where(eq(s.deliveryParties.id, 1))
      )[0]?.currentBalance,
    ).toBe("0.00");

    // 3. CN#2 (40,000): courier collects 40,000, remits 25,000 cash + 15,000 NEW remittance shortfall
    const wo2 = await createAndDispatchWo("cn2", "40000.00", "TRK-R1-CN2");
    await recordStaffDeliveryConfirmation(
      {
        consignmentId: wo2.consignmentId,
        collectedAmount: "40000.00",
        evidence: "تأكيد تسليم الطلب الثاني",
        clientRequestId: "confirm-r1-cn2",
      },
      MAKER,
    );
    await recordDeliveryRemittance(
      {
        branchId: BRANCH_MAIN,
        partyId: 1,
        targetShiftId: cashierReceptionShiftId,
        lines: [
          { consignmentId: wo2.consignmentId, collectedAmount: "40000.00" },
        ],
        countedCash: "25000.00",
        shortfall: { reason: "WRONG_PRICE_QUOTED" },
        clientRequestId: "remit-r1-cn2",
      },
      CASHIER,
    );
    expect(
      (
        await runner
          .select()
          .from(s.deliveryParties)
          .where(eq(s.deliveryParties.id, 1))
      )[0]?.currentBalance,
    ).toBe("15000.00");

    // 4. Reverse WO#1 (CN#1): since CN#1's 10,000 shortfall was ALREADY settled FIFO, CN#2's 15,000 open shortfall MUST stay 15,000.00!
    const pre1 = await getWorkOrderReverseDeliveryPreflight(
      wo1.workOrderId,
      MAKER,
    );
    if (!pre1.eligible) throw new Error("wo1 preflight must be eligible");
    const req1 = await requestWorkOrderControl(
      {
        requestType: "REVERSE_DELIVERY",
        requestKey: "rev-r1-cn1",
        workOrderId: wo1.workOrderId,
        baseVersion: pre1.version,
        reason: "عكس الطلب الأول بعد سداد عجزه",
        payload: {
          expectedVersion: pre1.version,
          reopen: true,
          refundShiftId: cashierReceptionShiftId,
          refundSources: pre1.refundSources,
        },
      },
      MAKER,
    );
    await approveWorkOrderControlRequest(Number(req1.id), CHECKER, "موافقة ١");

    expect(
      (
        await runner
          .select()
          .from(s.deliveryParties)
          .where(eq(s.deliveryParties.id, 1))
      )[0]?.currentBalance,
    ).toBe("15000.00");
    expect(await reconcileDeliveryFloat()).toEqual([]);

    // 5. Reverse WO#2 (CN#2): CN#2's 15,000 shortfall IS still open -> reversed via reversalEngine DELIVERY_CUSTODY effect!
    const pre2 = await getWorkOrderReverseDeliveryPreflight(
      wo2.workOrderId,
      MAKER,
    );
    if (!pre2.eligible) throw new Error("wo2 preflight must be eligible");
    const req2 = await requestWorkOrderControl(
      {
        requestType: "REVERSE_DELIVERY",
        requestKey: "rev-r1-cn2",
        workOrderId: wo2.workOrderId,
        baseVersion: pre2.version,
        reason: "عكس الطلب الثاني وعجزه المفتوح",
        payload: {
          expectedVersion: pre2.version,
          reopen: false,
          refundShiftId: cashierReceptionShiftId,
          refundSources: pre2.refundSources,
        },
      },
      MAKER,
    );
    await approveWorkOrderControlRequest(Number(req2.id), CHECKER, "موافقة ٢");

    expect(
      (
        await runner
          .select()
          .from(s.deliveryParties)
          .where(eq(s.deliveryParties.id, 1))
      )[0]?.currentBalance,
    ).toBe("0.00");
    expect(await reconcileDeliveryFloat()).toEqual([]);
    expect(await reconcileCustomerBalances()).toEqual([]);

    const custodyEffects = await runner
      .select()
      .from(s.documentEffects)
      .where(
        and(
          eq(s.documentEffects.documentType, "WORK_ORDER"),
          eq(s.documentEffects.documentId, wo2.workOrderId),
          eq(s.documentEffects.effectKind, "DELIVERY_CUSTODY"),
        ),
      );
    expect(custodyEffects).toHaveLength(2);
    expect(
      custodyEffects
        .reduce((acc, row) => acc.plus(money(row.signedAmount)), money(0))
        .toFixed(2),
    ).toBe("0.00");

    // 6. Legacy non-numeric REVERSED eventKey safety in commissions/base.ts
    await runner.insert(s.workOrderEvents).values({
      eventKey: `wo:${wo1.workOrderId}:REVERSED`,
      workOrderId: wo1.workOrderId,
      eventType: "REVERSED",
      branchId: BRANCH_MAIN,
      actorUserId: CHECKER.userId,
    });
    const commMap = await computeNetSalesByUser(
      runner,
      baghdadToday().slice(0, 7),
      BRANCH_MAIN,
    );
    expect(commMap).toBeInstanceOf(Map);
  });
});
