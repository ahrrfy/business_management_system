import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import mysql from "mysql2/promise";
import * as s from "../../../../drizzle/schema";
import { hashPassword } from "../../../auth/password";
import {
  normalizeOwnerAuthority,
  resolveCustomRole,
  type AuthUser,
  type TrpcContext,
} from "../../../context";
import { getDb } from "../../../db";
import { appRouter } from "../../../routers";
import { POSTING_POLICY_HASH } from "../../accounting/postingEngine";
import { computeShadowOpeningHash } from "../../accounting/shadowOpening";
import { CHART_ACCOUNTS } from "../helpers/operationalChartFixture";

export const EVIDENCE_DIR =
  process.env.E2E_EVIDENCE_DIR?.trim() ||
  path.join(os.tmpdir(), "erp-e2e-protocol-evidence");

export const OWNER_PLAIN_PASSWORD = "Owner#Protocol2027!Strong";
export const CYCLE_ID = "e2e-protocol-cycle-2027";

export interface StepEvidence {
  chain: string;
  scenario: string;
  pathType: "HAPPY" | "ALTERNATIVE" | "EXCEPTION";
  stepNo: number;
  businessAction: string;
  actorName: string;
  actorRole: string;
  precondition?: string;
  expected: string;
  actual: string;
  documentRefs: string[];
  passed: boolean;
  timestampUtc: string;
}

export class EvidenceCollector {
  private steps: StepEvidence[] = [];
  constructor(private readonly fileName: string) {}

  record(entry: Omit<StepEvidence, "timestampUtc">) {
    this.steps.push({
      ...entry,
      timestampUtc: new Date().toISOString(),
    });
  }

  flush(summary?: Record<string, unknown>) {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const outPath = path.join(EVIDENCE_DIR, this.fileName);
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          generatedAtUtc: new Date().toISOString(),
          totalSteps: this.steps.length,
          allPassed: this.steps.every((st) => st.passed),
          summary: summary ?? {},
          steps: this.steps,
        },
        null,
        2,
      ),
      "utf8",
    );
  }
}

export function requireDb() {
  const db = getDb();
  if (!db) throw new Error("DATABASE_URL is not configured");
  return db;
}

export async function createCallerForUser(
  userId: number,
  cookieJar?: { cookies: Record<string, string> },
) {
  const db = requireDb();
  const [rawUser] = await db
    .select()
    .from(s.users)
    .where(eq(s.users.id, userId))
    .limit(1);
  if (!rawUser) {
    throw new Error(`Test user id=${userId} not found in users table`);
  }
  const user = {
    ...rawUser,
    totpEnabledAt: rawUser.totpEnabledAt ?? new Date(),
    mustChangePassword: false,
  } as AuthUser;

  if (user.isOwner) {
    normalizeOwnerAuthority(user);
  } else {
    await resolveCustomRole(user);
  }

  const jar = cookieJar ?? { cookies: {} };
  const cookieHeader = () =>
    Object.entries(jar.cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");

  const reqObj = {
    ip: "127.0.0.1",
    headers: {
      get cookie() {
        return cookieHeader();
      },
      "user-agent": "AlArabiya-E2E-Protocol/1.0",
    },
  };

  const ctx: TrpcContext = {
    req: reqObj as unknown as TrpcContext["req"],
    res: {
      cookie(name: string, val: string) {
        jar.cookies[name] = val;
      },
      clearCookie(name: string) {
        delete jar.cookies[name];
      },
    } as unknown as TrpcContext["res"],
    user,
    sessionId: null,
  };

  return appRouter.createCaller(ctx);
}

export async function createPublicPortalCaller(cookieJar: {
  cookies: Record<string, string>;
}) {
  const cookieHeader = () =>
    Object.entries(cookieJar.cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");

  const ctx: TrpcContext = {
    req: {
      ip: "127.0.0.1",
      headers: {
        get cookie() {
          return cookieHeader();
        },
      },
    } as unknown as TrpcContext["req"],
    res: {
      cookie(name: string, val: string) {
        cookieJar.cookies[name] = val;
      },
      clearCookie(name: string) {
        delete cookieJar.cookies[name];
      },
    } as unknown as TrpcContext["res"],
    user: null,
    sessionId: null,
  };
  return appRouter.createCaller(ctx);
}

export const ACTORS = {
  OWNER: 1,
  ADMIN_CHECKER: 2,
  MANAGER_MAIN: 3,
  MANAGER_SALES: 4,
  SALES_REP: 5,
  CASHIER_MAIN: 6,
  WAREHOUSE_MAIN: 7,
  WAREHOUSE_SALES: 8,
  PURCHASING: 9,
  ACCOUNTANT: 10,
  COURIER: 11,
  HR_OFFICER: 12,
  AUDITOR: 13,
} as const;

export interface SeededProtocolWorld {
  branches: { mainId: number; salesId: number };
  products: {
    paperA4: { productId: number; variantId: number; baseUnitId: number };
    tonerHp: { productId: number; variantId: number; baseUnitId: number };
    backorderKit: { productId: number; variantId: number; baseUnitId: number };
  };
  customers: {
    nahrainB2BId: number;
    furatLimitedId: number;
    cashOnlyId: number;
  };
  suppliers: {
    dijlaPaperId: number;
  };
  deliveryParties: {
    sajadCourierPartyId: number;
  };
  statutoryProfileId: number;
}

export async function seedProtocolFoundation(): Promise<SeededProtocolWorld> {
  const db = requireDb();
  const pwHash = await hashPassword(OWNER_PLAIN_PASSWORD);
  const now = new Date();

  // 1. Branches (MAIN + SALES)
  await db.insert(s.branches).values([
    {
      id: 1,
      name: "الفرع الرئيسي — بغداد",
      code: "MAIN",
      type: "MAIN",
      isActive: true,
    },
    {
      id: 2,
      name: "فرع المبيعات — الكرادة",
      code: "SALES",
      type: "SALES",
      isActive: true,
    },
  ]);

  // 2. Full 75-Account Operational Chart of Accounts (topological order: roots then children)
  const roots = CHART_ACCOUNTS.filter((a) => a.parentId === null);
  const children = CHART_ACCOUNTS.filter((a) => a.parentId !== null);
  await db.insert(s.accounts).values(
    roots.map((a) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      type: a.type,
      parentId: null,
      systemRole: a.systemRole,
      sortOrder: a.sortOrder,
      isActive: true,
    })),
  );
  await db.insert(s.accounts).values(
    children.map((a) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      type: a.type,
      parentId: a.parentId,
      systemRole: a.systemRole,
      sortOrder: a.sortOrder,
      isActive: true,
    })),
  );

  // 3. Seed 13 distinct departmental actors across branches first so authentic tRPC activation runs with real actors!
  await db.insert(s.users).values([
    {
      id: ACTORS.OWNER,
      openId: "e2e-owner",
      username: "owner",
      email: "owner@alarabiya.local",
      name: "المالك العام — علي العربي",
      role: "admin",
      isOwner: true,
      branchId: 1,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.ADMIN_CHECKER,
      openId: "e2e-admin-checker",
      username: "admin.checker",
      email: "admin.checker@alarabiya.local",
      name: "مدير النظام المركزي — حيدر التميمي",
      role: "admin",
      isOwner: false,
      branchId: 1,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.MANAGER_MAIN,
      openId: "e2e-manager-main",
      username: "manager.main",
      email: "manager.main@alarabiya.local",
      name: "مدير الفرع الرئيسي — عمر الكاظمي",
      role: "manager",
      isOwner: false,
      branchId: 1,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.MANAGER_SALES,
      openId: "e2e-manager-sales",
      username: "manager.sales",
      email: "manager.sales@alarabiya.local",
      name: "مدير فرع المبيعات — زيد العبيدي",
      role: "manager",
      isOwner: false,
      branchId: 2,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.SALES_REP,
      openId: "e2e-sales-rep",
      username: "sales.rep",
      email: "sales.rep@alarabiya.local",
      name: "مندوب المبيعات — سرمد الجبوري",
      role: "sales_rep",
      isOwner: false,
      branchId: 1,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.CASHIER_MAIN,
      openId: "e2e-cashier-main",
      username: "cashier.main",
      email: "cashier.main@alarabiya.local",
      name: "أمين الصندوق — مصطفى السعدي",
      role: "cashier",
      isOwner: false,
      branchId: 1,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.WAREHOUSE_MAIN,
      openId: "e2e-warehouse-main",
      username: "warehouse.main",
      email: "warehouse.main@alarabiya.local",
      name: "أمين مخزن الرئيسي — كرار الموسوي",
      role: "warehouse",
      isOwner: false,
      branchId: 1,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.WAREHOUSE_SALES,
      openId: "e2e-warehouse-sales",
      username: "warehouse.sales",
      email: "warehouse.sales@alarabiya.local",
      name: "أمين مخزن المبيعات — ياسر الدليمي",
      role: "warehouse",
      isOwner: false,
      branchId: 2,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.PURCHASING,
      openId: "e2e-purchasing",
      username: "purchasing",
      email: "purchasing@alarabiya.local",
      name: "مسؤول المشتريات — أحمد الربيعي",
      role: "purchasing",
      isOwner: false,
      branchId: 1,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.ACCOUNTANT,
      openId: "e2e-accountant",
      username: "accountant",
      email: "accountant@alarabiya.local",
      name: "المحاسب المالي — حسام النجفي",
      role: "accountant",
      isOwner: false,
      branchId: 1,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.COURIER,
      openId: "e2e-courier",
      username: "courier.sajad",
      email: "courier@alarabiya.local",
      name: "مندوب التوصيل — سجاد البغدادي",
      role: "courier",
      isOwner: false,
      branchId: 1,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.HR_OFFICER,
      openId: "e2e-hr",
      username: "hr.noor",
      email: "hr@alarabiya.local",
      name: "مسؤول الموارد البشرية — نور الخفاجي",
      role: "user",
      isOwner: false,
      branchId: 1,
      permissionsOverride: { hr: "FULL" },
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
    {
      id: ACTORS.AUDITOR,
      openId: "e2e-auditor",
      username: "auditor.mazen",
      email: "auditor@alarabiya.local",
      name: "المدقق الداخلي — مازن العاني",
      role: "auditor",
      isOwner: false,
      branchId: 1,
      loginMethod: "local",
      passwordHash: pwHash,
      totpEnabledAt: now,
      mustChangePassword: false,
      isActive: true,
    },
  ]);

  // 5. Seed & Approve Iraqi Unified Statutory COA with Maker !== Checker SoD
  const adminCheckerCaller = await createCallerForUser(ACTORS.ADMIN_CHECKER);
  const ownerCaller = await createCallerForUser(ACTORS.OWNER);
  const seededStat = await adminCheckerCaller.statutoryAccounting.seedIraqiUnified();
  await ownerCaller.statutoryAccounting.approveProfile({
    profileId: seededStat.profileId,
    accountantName: "حسام النجفي — المحاسب القانوني",
    approvalReference: "STAT-COA-2027-001",
  });

  // 5b. Configure ACTIVE Double-Entry Runtime with attested POSTING_POLICY_HASH & 90-day shadow window
  const shadowStartedAt = new Date("2026-10-01T00:00:00.000Z");
  const openingHash = computeShadowOpeningHash({
    cycleId: CYCLE_ID,
    asOf: "2026-10-01",
    lines: [],
  });
  await db.insert(s.doubleEntrySettings).values({
    id: 1,
    mode: "ACTIVE",
    shadowStartedAt,
    shadowCycleId: CYCLE_ID,
    shadowOpeningHash: openingHash,
    policyApprovalReference: "DE-POLICY-APPROVAL-2027-001",
    policyApprovalPolicyHash: POSTING_POLICY_HASH,
    policyApprovalCycleId: CYCLE_ID,
    policyApprovalOpeningHash: openingHash,
    policyAccountantName: "حسام النجفي — المحاسب القانوني",
    policyApprovedAt: shadowStartedAt,
    policyApprovedBy: ACTORS.OWNER,
  });

  // 6. Seed Catalog Products, Variants, Units, Prices & Opening Stock (with balanced Opening Equity GL!)
  await db.insert(s.categories).values({
    id: 1,
    name: "الورق ومستلزمات الطباعة والقرطاسية",
    isActive: true,
  });

  await db.insert(s.products).values([
    {
      id: 101,
      categoryId: 1,
      name: "ورق استنساخ A4 الأصيل 80 غم",
      isService: false,
      allowBackorder: false,
      isActive: true,
    },
    {
      id: 102,
      categoryId: 1,
      name: "حبر طابعة ليزرية HP 85A أصلي",
      isService: false,
      allowBackorder: false,
      isActive: true,
    },
    {
      id: 103,
      categoryId: 1,
      name: "طقم قرطاسية مدرسي متكامل (يُباع بالطلب)",
      isService: false,
      allowBackorder: true,
      isActive: true,
    },
  ]);

  await db.insert(s.productVariants).values([
    {
      id: 201,
      productId: 101,
      sku: "PAP-A4-80G",
      variantName: null,
      costPrice: "4000.00",
      minStock: 15,
      reorderPoint: 30,
      isActive: true,
    },
    {
      id: 202,
      productId: 102,
      sku: "TON-HP-85A",
      variantName: null,
      costPrice: "15000.00",
      minStock: 5,
      reorderPoint: 10,
      isActive: true,
    },
    {
      id: 203,
      productId: 103,
      sku: "KIT-SCH-01",
      variantName: null,
      costPrice: "10000.00",
      minStock: 5,
      reorderPoint: 10,
      isActive: true,
    },
  ]);

  await db.insert(s.productUnits).values([
    {
      id: 301,
      variantId: 201,
      unitName: "رزمة",
      conversionFactor: "1",
      barcode: "6291000201015",
      isBaseUnit: true,
    },
    {
      id: 302,
      variantId: 202,
      unitName: "قطعة",
      conversionFactor: "1",
      barcode: "6291000202012",
      isBaseUnit: true,
    },
    {
      id: 303,
      variantId: 203,
      unitName: "طقم",
      conversionFactor: "1",
      barcode: "6291000203019",
      isBaseUnit: true,
    },
  ]);

  await db.insert(s.productPrices).values([
    { productUnitId: 301, priceTier: "RETAIL", price: "7500.00" },
    { productUnitId: 301, priceTier: "WHOLESALE", price: "6500.00" },
    { productUnitId: 301, priceTier: "GOVERNMENT", price: "7000.00" },
    { productUnitId: 302, priceTier: "RETAIL", price: "25000.00" },
    { productUnitId: 302, priceTier: "WHOLESALE", price: "22000.00" },
    { productUnitId: 303, priceTier: "RETAIL", price: "18000.00" },
    { productUnitId: 303, priceTier: "WHOLESALE", price: "16000.00" },
  ]);

  // Seed initial stock via real Goods Receipt / Opening Stock? Wait: let's check how reconcile checks inventory!
  // Let's seed initial stock = 0 on branchStock, OR seed via real governed PO receipt so Inventory Subledger === GL 100%!
  // Even better: let's seed branchStock rows at 0 first (openedAt = now) and fund Treasury via treasury.fundTreasury,
  // OR provide a helper `receiveInitialStockViaGovernedPo` so every single piece of stock in the system entered through a real balanced PO/GRN!
  await db.insert(s.branchStock).values([
    { variantId: 201, branchId: 1, quantity: 0, openedAt: now },
    { variantId: 202, branchId: 1, quantity: 0, openedAt: now },
    { variantId: 203, branchId: 1, quantity: 0, openedAt: now },
    { variantId: 201, branchId: 2, quantity: 0, openedAt: now },
    { variantId: 202, branchId: 2, quantity: 0, openedAt: now },
  ]);

  // 7. Customers (searchNorm is a MySQL GENERATED column from migration 0039)
  await db.insert(s.customers).values([
    {
      id: 401,
      name: "شركة النهرين للتجارة والمقاولات",
      phone: "+9647701112233",
      defaultPriceTier: "WHOLESALE",
      creditLimit: "1000000.00",
      currentBalance: "0.00",
      isActive: true,
    },
    {
      id: 402,
      name: "مكتبة الفرات الأهلية",
      phone: "+9647802223344",
      defaultPriceTier: "RETAIL",
      creditLimit: "200000.00",
      currentBalance: "0.00",
      isActive: true,
    },
    {
      id: 403,
      name: "زبون نقدي فقط — حيدر علي",
      phone: "+9647503334455",
      defaultPriceTier: "RETAIL",
      creditLimit: "0.00",
      currentBalance: "0.00",
      isActive: true,
    },
  ]);

  // 8. Regular Supplier (via tRPC so searchNorm & audit are authentic)
  const purchasingCaller = await createCallerForUser(ACTORS.PURCHASING);
  const sup = await purchasingCaller.suppliers.create({
    name: "شركة دجلة لتجارة الورق والأحبار",
    phone: "+9647714445566",
    paymentTerms: "آجل 30 يوم",
    leadTimeDays: 10,
    supplierKind: "REGULAR",
    clientRequestId: "seed-sup-dijla-001",
  });

  // 9. Delivery Courier Party linked to ACTORS.COURIER
  const managerMainCaller = await createCallerForUser(ACTORS.MANAGER_MAIN);
  const courierParty = await managerMainCaller.delivery.createParty({
    partyType: "INDIVIDUAL",
    name: "سجاد البغدادي — خط توصيل بغداد",
    userId: ACTORS.COURIER,
    branchId: 1,
    phone: "+9647725556677",
    defaultFee: "5000.00",
    floatLimit: "2000000.00",
  });

  return {
    branches: { mainId: 1, salesId: 2 },
    products: {
      paperA4: { productId: 101, variantId: 201, baseUnitId: 301 },
      tonerHp: { productId: 102, variantId: 202, baseUnitId: 302 },
      backorderKit: { productId: 103, variantId: 203, baseUnitId: 303 },
    },
    customers: {
      nahrainB2BId: 401,
      furatLimitedId: 402,
      cashOnlyId: 403,
    },
    suppliers: {
      dijlaPaperId: sup.supplierId,
    },
    deliveryParties: {
      sajadCourierPartyId: courierParty.id,
    },
    statutoryProfileId: seededStat.profileId,
  };
}

/**
 * Stocks warehouse via an authentic governed Purchase Order + GRN + 3-way matched Vendor Invoice
 * + Treasury settlement so Inventory Subledger, WAVG, Treasury, and Double-Entry GL start 100% balanced!
 */
export async function stockWarehouseAuthentically(
  world: SeededProtocolWorld,
  items: Array<{ variantId: number; productUnitId: number; quantity: string; unitPrice: string }>,
  tag: string,
) {
  const ownerCaller = await createCallerForUser(ACTORS.OWNER);
  const purchasingCaller = await createCallerForUser(ACTORS.PURCHASING);
  const managerMainCaller = await createCallerForUser(ACTORS.MANAGER_MAIN);

  const po = await purchasingCaller.purchases.createOrder({
    supplierId: world.suppliers.dijlaPaperId,
    branchId: world.branches.mainId,
    settlementType: "CREDIT",
    items,
    notes: `توريد مخزني تأسيسي موثق (${tag})`,
    clientRequestId: `init-stock-po-${tag}`,
  });

  const confirmed = await purchasingCaller.purchases.confirmOrder({
    purchaseOrderId: po.purchaseOrderId,
    expectedVersion: po.version,
    reason: "إرسال أمر الشراء التأسيسي للاعتماد والاستلام",
    clientRequestId: `init-stock-confirm-${tag}`,
  });

  await managerMainCaller.purchases.decideControl({
    requestId: confirmed.requestId,
    decisionKey: `init-stock-decide-${tag}`,
    approve: true,
    confirmedFullReceipt: true,
    reason: "تأكيد استلام كامل البضاعة ومطابقة الفاتورة",
  });

  // Settle the foundational supplier invoice from funded Treasury so AP starts back at 0.00!
  await ownerCaller.treasury.fundTreasury({
    branchId: world.branches.mainId,
    amount: po.total,
    description: `تمويل خزينة لتسديد توريد تأسيسي (${tag})`,
    clientRequestId: `init-fund-treasury-${tag}`,
  });

  const sources = await purchasingCaller.supplierPayments.paymentSources({
    branchId: world.branches.mainId,
    supplierId: world.suppliers.dijlaPaperId,
    purchaseOrderId: po.purchaseOrderId,
  });
  const inv = sources.rows[0];
  if (!inv) throw new Error("Expected posted supplier invoice for foundational stock");

  await ownerCaller.supplierPayments.requestPayment({
    supplierId: world.suppliers.dijlaPaperId,
    branchId: world.branches.mainId,
    requestKey: `init-pay-sup-${tag}`,
    currency: "IQD",
    amount: po.total,
    currencyAmount: po.total,
    paymentMethod: "CASH",
    cashSource: { mode: "TREASURY" },
    evidenceType: "PAYMENT_ORDER",
    evidenceReference: `INIT-PAY-${tag}`,
    reason: "تسديد التوريد التأسيسي لتصفير الذمم قبل بدء السيناريو",
    allocations: [
      {
        supplierInvoiceId: inv.id,
        invoiceVersion: inv.version,
        amount: po.total,
        currencyAmount: po.total,
      },
    ],
  });

  return po;
}

export interface IntegrityCheckReport {
  orphanInvoiceItems: number;
  orphanPurchaseOrderItems: number;
  orphanGoodsReceiptItems: number;
  orphanSupplierInvoiceLines: number;
  orphanJournalLines: number;
  orphanConsignments: number;
  imbalancedJournals: number;
  reconcileSummary: {
    customerDriftCount: number;
    supplierDriftCount: number;
    deliveryDriftCount: number;
    inventoryDriftCount: number;
    ledgerDriftCount: number;
    journalOrphansCount: number;
    employeeAdvancesDriftCount: number;
    doubleEntryImbalancedCount: number;
    doubleEntryJournalImbalance: string;
  };
}

export async function verifySystemIntegrityAndZeroOrphans(
  month?: string,
): Promise<IntegrityCheckReport> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL missing");
  const conn = await mysql.createConnection(url);
  try {
    const countQuery = async (q: string): Promise<number> => {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(q);
      return Number(rows[0]?.cnt ?? 0);
    };

    const orphanInvoiceItems = await countQuery(
      "SELECT COUNT(*) AS cnt FROM invoiceItems ii LEFT JOIN invoices i ON i.id = ii.invoiceId WHERE i.id IS NULL",
    );
    const orphanPurchaseOrderItems = await countQuery(
      "SELECT COUNT(*) AS cnt FROM purchaseOrderItems poi LEFT JOIN purchaseOrders po ON po.id = poi.purchaseOrderId WHERE po.id IS NULL",
    );
    const orphanGoodsReceiptItems = await countQuery(
      "SELECT COUNT(*) AS cnt FROM goodsReceiptItems gri LEFT JOIN goodsReceipts gr ON gr.id = gri.goodsReceiptId WHERE gr.id IS NULL",
    );
    const orphanSupplierInvoiceLines = await countQuery(
      "SELECT COUNT(*) AS cnt FROM supplierInvoiceLines sil LEFT JOIN supplierInvoices si ON si.id = sil.supplierInvoiceId WHERE si.id IS NULL",
    );
    const orphanJournalLines = await countQuery(
      "SELECT COUNT(*) AS cnt FROM journalLines jl LEFT JOIN journalEntries je ON je.id = jl.journalId WHERE je.id IS NULL",
    );
    const orphanConsignments = await countQuery(
      "SELECT COUNT(*) AS cnt FROM deliveryConsignments dc LEFT JOIN invoices i ON i.id = dc.invoiceId LEFT JOIN deliveryParties dp ON dp.id = dc.partyId WHERE (dc.invoiceId IS NOT NULL AND i.id IS NULL) OR dp.id IS NULL",
    );
    const imbalancedJournals = await countQuery(
      "SELECT COUNT(*) AS cnt FROM (SELECT jl.journalId, ABS(SUM(jl.debit) - SUM(jl.credit)) AS diff FROM journalLines jl GROUP BY jl.journalId HAVING diff > 0.001) t",
    );

    const ownerCaller = await createCallerForUser(ACTORS.OWNER);
    const currentMonth = month ?? (await currentReportingMonth());
    const rec = await ownerCaller.reports.reconcile({ month: currentMonth });

    return {
      orphanInvoiceItems,
      orphanPurchaseOrderItems,
      orphanGoodsReceiptItems,
      orphanSupplierInvoiceLines,
      orphanJournalLines,
      orphanConsignments,
      imbalancedJournals,
      reconcileSummary: {
        customerDriftCount: rec.customers.length,
        supplierDriftCount: rec.suppliers.length,
        deliveryDriftCount: rec.delivery.length,
        inventoryDriftCount: rec.inventory.length,
        ledgerDriftCount: rec.ledger.length,
        journalOrphansCount: rec.journalOrphans.length,
        employeeAdvancesDriftCount: rec.employeeAdvances?.length ?? 0,
        doubleEntryImbalancedCount: rec.doubleEntry.imbalancedJournalCount,
        doubleEntryJournalImbalance: rec.doubleEntry.journalImbalance,
      },
    };
  } finally {
    await conn.end();
  }
}

export async function currentReportingMonth(): Promise<string> {
  // Derive YYYY-MM in UTC to match reporting queries (monthlyClosePack, plSnapshot, statutoryReports)
  return new Date().toISOString().slice(0, 7);
}

export async function currentReportingDate(): Promise<string> {
  return new Date().toISOString().slice(0, 10);
}

export async function currentBaghdadMonth(): Promise<string> {
  // Derive YYYY-MM in Asia/Baghdad (+03:00) for Baghdad-calendar HR operations
  const baghdadMs = Date.now() + 3 * 60 * 60 * 1000;
  return new Date(baghdadMs).toISOString().slice(0, 7);
}

export async function currentBaghdadDate(): Promise<string> {
  const baghdadMs = Date.now() + 3 * 60 * 60 * 1000;
  return new Date(baghdadMs).toISOString().slice(0, 10);
}
