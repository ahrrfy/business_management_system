import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  decimal,
  foreignKey,
  index,
  int,
  json,
  mysqlEnum,
  mysqlTable,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/mysql-core";
import { accountingEntries, branches, invoices, receipts, users } from "./schema";
import type {
  ZakatCalculationResult,
  ZakatSystemSnapshot,
} from "../shared/zakatCalculator";

/**
 * قواعد استقطاع الصدقة الجارية من الفواتير التامة البيع.
 * السجل ذو id الأحدث المفعّل (أو السجل رقم 1 المحدث بإصدار تزايدي) يحكم الفواتير الجديدة.
 */
export const sadaqahRules = mysqlTable(
  "sadaqahRules",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 160 }).notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    mode: mysqlEnum("sadaqahMode", ["PROFIT_PERCENTAGE", "FIXED_AMOUNT"])
      .default("PROFIT_PERCENTAGE")
      .notNull(),
    minInvoiceAmount: decimal("minInvoiceAmount", { precision: 15, scale: 2 })
      .default("50000.00")
      .notNull(),
    ratePercent: decimal("ratePercent", { precision: 6, scale: 2 })
      .default("5.00")
      .notNull(),
    fixedAmount: decimal("fixedAmount", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    branchScopeId: bigint("branchScopeId", { mode: "number" }),
    version: int("version").default(1).notNull(),
    updatedBy: int("updatedBy"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    activeIdx: index("idx_sadaqah_rules_active").on(t.isActive, t.branchScopeId),
    branchFk: foreignKey({
      columns: [t.branchScopeId],
      foreignColumns: [branches.id],
      name: "fk_sad_rule_branch",
    }),
    updaterFk: foreignKey({
      columns: [t.updatedBy],
      foreignColumns: [users.id],
      name: "fk_sad_rule_updater",
    }),
    nonNegThreshold: check(
      "chk_sad_rule_min_nonneg",
      sql`${t.minInvoiceAmount} >= 0 AND ${t.ratePercent} >= 0 AND ${t.ratePercent} < 100 AND ${t.fixedAmount} >= 0`,
    ),
  }),
);

/**
 * مسيّرات الصدقة الشهرية: تجمع استقطاعات الشهر المفتوح وتخصم أي رصيد مرتجع مرحّل (Carryover).
 */
export const sadaqahMonthlyRuns = mysqlTable(
  "sadaqahMonthlyRuns",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    month: varchar("month", { length: 7 }).notNull(),
    branchId: bigint("branchId", { mode: "number" }),
    scopeKey: varchar("scopeKey", { length: 32 }).default("COMPANY").notNull(),
    grossAllocated: decimal("grossAllocated", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    carryoverDeducted: decimal("carryoverDeducted", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    netPayable: decimal("netPayable", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    paidAmount: decimal("paidAmount", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    remainingCarryoverOut: decimal("remainingCarryoverOut", {
      precision: 15,
      scale: 2,
    })
      .default("0.00")
      .notNull(),
    qualifiedInvoiceCount: int("qualifiedInvoiceCount").default(0).notNull(),
    status: mysqlEnum("sadaqahRunStatus", [
      "DRAFT",
      "PENDING_APPROVAL",
      "APPROVED",
      "DISBURSED",
    ])
      .default("DRAFT")
      .notNull(),
    snapshotHash: varchar("snapshotHash", { length: 64 }).notNull(),
    carryoverAllocationsJson: json("carryoverAllocationsJson").$type<
      Array<{ carryoverId: number; branchId: number; amount: string }>
    >(),
    notes: varchar("notes", { length: 500 }),
    createdBy: int("createdBy").notNull(),
    approvedBy: int("approvedBy"),
    approvedAt: timestamp("approvedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    monthScopeUq: unique("uq_sad_run_month_scope").on(t.month, t.scopeKey),
    statusIdx: index("idx_sad_run_status").on(t.status, t.month),
    branchFk: foreignKey({
      columns: [t.branchId],
      foreignColumns: [branches.id],
      name: "fk_sad_run_branch",
    }),
    creatorFk: foreignKey({
      columns: [t.createdBy],
      foreignColumns: [users.id],
      name: "fk_sad_run_creator",
    }),
    approverFk: foreignKey({
      columns: [t.approvedBy],
      foreignColumns: [users.id],
      name: "fk_sad_run_approver",
    }),
    amountsCheck: check(
      "chk_sad_run_amounts",
      sql`${t.grossAllocated} >= 0 AND ${t.carryoverDeducted} >= 0 AND ${t.netPayable} >= 0 AND ${t.paidAmount} >= 0 AND ${t.paidAmount} <= ${t.netPayable}`,
    ),
  }),
);

/**
 * السجل الذرّي لتخصيص الصدقة على مستوى الفاتورة الواحدة (صف واحد محدّث لكل فاتورة).
 */
export const sadaqahInvoiceAllocations = mysqlTable(
  "sadaqahInvoiceAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    invoiceId: bigint("invoiceId", { mode: "number" }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    ruleId: bigint("ruleId", { mode: "number" }),
    ruleVersion: int("ruleVersion"),
    ruleModeSnapshot: mysqlEnum("sadaqahAllocRuleMode", [
      "PROFIT_PERCENTAGE",
      "FIXED_AMOUNT",
    ]),
    minInvoiceSnapshot: decimal("minInvoiceSnapshot", {
      precision: 15,
      scale: 2,
    }),
    ratePercentSnapshot: decimal("ratePercentSnapshot", {
      precision: 6,
      scale: 2,
    }),
    fixedAmountSnapshot: decimal("fixedAmountSnapshot", {
      precision: 15,
      scale: 2,
    }),
    accrualMonth: varchar("accrualMonth", { length: 7 }).notNull(),
    netSaleAmount: decimal("netSaleAmount", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    realizedProfit: decimal("realizedProfit", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    allocatedAmount: decimal("allocatedAmount", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    status: mysqlEnum("sadaqahAllocStatus", [
      "ELIGIBLE_ACCRUED",
      "PROTECTED_ZERO",
      "BELOW_THRESHOLD",
      "NOT_COMPLETED",
      "RETURNED_DROPPED",
      "INACTIVE_RULE",
    ])
      .default("NOT_COMPLETED")
      .notNull(),
    settledInRunId: bigint("settledInRunId", { mode: "number" }),
    lastAccountingEntryId: bigint("lastAccountingEntryId", { mode: "number" }),
    revision: int("revision").default(1).notNull(),
    reasonSnapshot: varchar("reasonSnapshot", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    invoiceUq: unique("uq_sad_alloc_invoice").on(t.invoiceId),
    monthStatusIdx: index("idx_sad_alloc_month_status").on(
      t.accrualMonth,
      t.status,
      t.branchId,
    ),
    runIdx: index("idx_sad_alloc_run").on(t.settledInRunId),
    invoiceFk: foreignKey({
      columns: [t.invoiceId],
      foreignColumns: [invoices.id],
      name: "fk_sad_alloc_invoice",
    }),
    branchFk: foreignKey({
      columns: [t.branchId],
      foreignColumns: [branches.id],
      name: "fk_sad_alloc_branch",
    }),
    ruleFk: foreignKey({
      columns: [t.ruleId],
      foreignColumns: [sadaqahRules.id],
      name: "fk_sad_alloc_rule",
    }),
    runFk: foreignKey({
      columns: [t.settledInRunId],
      foreignColumns: [sadaqahMonthlyRuns.id],
      name: "fk_sad_alloc_run",
    }),
    nonNegAllocCheck: check(
      "chk_sad_alloc_nonneg",
      sql`${t.allocatedAmount} >= 0`,
    ),
  }),
);

/**
 * سجل الترحيل السالب (Carryover) للفواتير التي عادت بالمرتجع بعد صرف مسيّر شهرها الأصلي.
 */
export const sadaqahCarryovers = mysqlTable(
  "sadaqahCarryovers",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    invoiceId: bigint("invoiceId", { mode: "number" }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    originRunId: bigint("originRunId", { mode: "number" }).notNull(),
    originMonth: varchar("originMonth", { length: 7 }).notNull(),
    deltaAmount: decimal("deltaAmount", { precision: 15, scale: 2 }).notNull(),
    appliedAmount: decimal("appliedAmount", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    appliedInRunId: bigint("appliedInRunId", { mode: "number" }),
    accountingEntryId: bigint("accountingEntryId", { mode: "number" }),
    reason: varchar("reason", { length: 500 }).notNull(),
    createdBy: int("createdBy"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    openCarryIdx: index("idx_sad_carry_open").on(t.appliedInRunId, t.branchId),
    invoiceFk: foreignKey({
      columns: [t.invoiceId],
      foreignColumns: [invoices.id],
      name: "fk_sad_carry_invoice",
    }),
    originRunFk: foreignKey({
      columns: [t.originRunId],
      foreignColumns: [sadaqahMonthlyRuns.id],
      name: "fk_sad_carry_orig_run",
    }),
    appliedRunFk: foreignKey({
      columns: [t.appliedInRunId],
      foreignColumns: [sadaqahMonthlyRuns.id],
      name: "fk_sad_carry_app_run",
    }),
    positiveDeltaCheck: check(
      "chk_sad_carry_amounts",
      sql`${t.deltaAmount} > 0 AND ${t.appliedAmount} >= 0 AND ${t.appliedAmount} <= ${t.deltaAmount}`,
    ),
  }),
);

/**
 * دليل المصارف الشرعية وجهات الصرف المعتمدة (لتسريع الصرف بنقرة واحدة).
 */
export const charityBeneficiaries = mysqlTable(
  "charityBeneficiaries",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 200 }).notNull(),
    category: mysqlEnum("charityBeneficiaryCategory", [
      "POOR_FAMILIES",
      "ORPHANS",
      "STUDENTS",
      "PATIENTS",
      "CHARITY_ORG",
      "PUBLIC_RELIEF",
      "OTHER",
    ])
      .default("POOR_FAMILIES")
      .notNull(),
    contactPhone: varchar("contactPhone", { length: 40 }),
    locationNote: varchar("locationNote", { length: 255 }),
    notes: varchar("notes", { length: 500 }),
    isActive: boolean("isActive").default(true).notNull(),
    createdBy: int("createdBy"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    activeIdx: index("idx_charity_benef_active").on(t.isActive, t.category),
    creatorFk: foreignKey({
      columns: [t.createdBy],
      foreignColumns: [users.id],
      name: "fk_charity_benef_creator",
    }),
  }),
);

/**
 * شهادات احتساب الزكاة السنوية (تُحمّل تلقائياً على حقوق الملكية عند الاعتماد).
 */
export const zakatAssessments = mysqlTable(
  "zakatAssessments",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    assessmentNumber: varchar("assessmentNumber", { length: 50 }).notNull(),
    label: varchar("label", { length: 200 }).notNull(),
    asOfDate: varchar("asOfDate", { length: 10 }).notNull(),
    calendarType: mysqlEnum("zakatCalendarType", ["HIJRI", "GREGORIAN"])
      .default("HIJRI")
      .notNull(),
    inventoryValuationMode: mysqlEnum("zakatInvValMode", [
      "SELLING_PRICE",
      "WAVG_COST",
    ])
      .default("SELLING_PRICE")
      .notNull(),
    equitySourceRole: mysqlEnum("zakatEquitySource", [
      "RETAINED_EARNINGS",
      "OWNER_CURRENT",
    ])
      .default("RETAINED_EARNINGS")
      .notNull(),
    goldPrice24kIqd: decimal("goldPrice24kIqd", {
      precision: 15,
      scale: 2,
    }).notNull(),
    nisabAmountIqd: decimal("nisabAmountIqd", {
      precision: 15,
      scale: 2,
    }).notNull(),
    manualInventoryAdjustmentIqd: decimal("manualInventoryAdjustmentIqd", {
      precision: 15,
      scale: 2,
    })
      .default("0.00")
      .notNull(),
    doubtfulReceivablesDeductionIqd: decimal(
      "doubtfulReceivablesDeductionIqd",
      { precision: 15, scale: 2 },
    )
      .default("0.00")
      .notNull(),
    totalZakatableAssets: decimal("totalZakatableAssets", {
      precision: 15,
      scale: 2,
    }).notNull(),
    totalDeductibleLiabilities: decimal("totalDeductibleLiabilities", {
      precision: 15,
      scale: 2,
    }).notNull(),
    netZakatableBase: decimal("netZakatableBase", {
      precision: 15,
      scale: 2,
    }).notNull(),
    isAboveNisab: boolean("isAboveNisab").default(false).notNull(),
    appliedRatePercent: decimal("appliedRatePercent", {
      precision: 7,
      scale: 4,
    }).notNull(),
    zakatDueAmount: decimal("zakatDueAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    paidAmount: decimal("paidAmount", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    status: mysqlEnum("zakatAssessmentStatus", [
      "DRAFT",
      "PENDING_APPROVAL",
      "APPROVED",
      "PARTIALLY_PAID",
      "PAID",
      "VOID",
    ])
      .default("DRAFT")
      .notNull(),
    snapshotJson: json("snapshotJson").$type<ZakatSystemSnapshot>().notNull(),
    calculationJson: json("calculationJson")
      .$type<ZakatCalculationResult>()
      .notNull(),
    snapshotHash: varchar("snapshotHash", { length: 64 }).notNull(),
    accrualEntryId: bigint("accrualEntryId", { mode: "number" }),
    notes: varchar("notes", { length: 500 }),
    createdBy: int("createdBy").notNull(),
    approvedBy: int("approvedBy"),
    approvedAt: timestamp("approvedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    numUq: unique("uq_zakat_cert_num").on(t.assessmentNumber),
    statusIdx: index("idx_zakat_cert_status").on(t.status, t.asOfDate),
    entryFk: foreignKey({
      columns: [t.accrualEntryId],
      foreignColumns: [accountingEntries.id],
      name: "fk_zakat_cert_entry",
    }),
    creatorFk: foreignKey({
      columns: [t.createdBy],
      foreignColumns: [users.id],
      name: "fk_zakat_cert_creator",
    }),
    approverFk: foreignKey({
      columns: [t.approvedBy],
      foreignColumns: [users.id],
      name: "fk_zakat_cert_approver",
    }),
    amountsCheck: check(
      "chk_zakat_cert_amounts",
      sql`${t.goldPrice24kIqd} > 0 AND ${t.zakatDueAmount} >= 0 AND ${t.paidAmount} >= 0 AND ${t.paidAmount} <= ${t.zakatDueAmount}`,
    ),
  }),
);

/**
 * سجل دفعات الصرف الموثقة المرتبطة بإيصالات الخزينة/البنك الفعلية (`receipts` + `accountingEntries`).
 */
export const charityDisbursements = mysqlTable(
  "charityDisbursements",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    kind: mysqlEnum("charityDisbursementKind", [
      "SADAQAH_RUN",
      "ZAKAT_ASSESSMENT",
    ]).notNull(),
    sadaqahRunId: bigint("sadaqahRunId", { mode: "number" }),
    zakatAssessmentId: bigint("zakatAssessmentId", { mode: "number" }),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    beneficiaryId: bigint("beneficiaryId", { mode: "number" }),
    beneficiaryNameSnapshot: varchar("beneficiaryNameSnapshot", {
      length: 200,
    }).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    paymentMethod: varchar("paymentMethod", { length: 20 }).notNull(),
    cashBucket: varchar("cashBucket", { length: 20 }),
    referenceNumber: varchar("referenceNumber", { length: 100 }),
    receiptId: bigint("receiptId", { mode: "number" }).notNull(),
    accountingEntryId: bigint("accountingEntryId", { mode: "number" }).notNull(),
    clientRequestId: varchar("clientRequestId", { length: 100 }).notNull(),
    notes: varchar("notes", { length: 500 }),
    executedBy: int("executedBy").notNull(),
    executedAt: timestamp("executedAt").defaultNow().notNull(),
  },
  (t) => ({
    receiptUq: unique("uq_charity_disb_receipt").on(t.receiptId),
    entryUq: unique("uq_charity_disb_entry").on(t.accountingEntryId),
    reqUq: unique("uq_charity_disb_req").on(t.clientRequestId),
    runIdx: index("idx_charity_disb_run").on(t.sadaqahRunId),
    zakatIdx: index("idx_charity_disb_zakat").on(t.zakatAssessmentId),
    branchFk: foreignKey({
      columns: [t.branchId],
      foreignColumns: [branches.id],
      name: "fk_ch_disb_branch",
    }),
    runFk: foreignKey({
      columns: [t.sadaqahRunId],
      foreignColumns: [sadaqahMonthlyRuns.id],
      name: "fk_ch_disb_run",
    }),
    zakatFk: foreignKey({
      columns: [t.zakatAssessmentId],
      foreignColumns: [zakatAssessments.id],
      name: "fk_ch_disb_zakat",
    }),
    benefFk: foreignKey({
      columns: [t.beneficiaryId],
      foreignColumns: [charityBeneficiaries.id],
      name: "fk_ch_disb_benef",
    }),
    receiptFk: foreignKey({
      columns: [t.receiptId],
      foreignColumns: [receipts.id],
      name: "fk_ch_disb_receipt",
    }),
    entryFk: foreignKey({
      columns: [t.accountingEntryId],
      foreignColumns: [accountingEntries.id],
      name: "fk_ch_disb_entry",
    }),
    execFk: foreignKey({
      columns: [t.executedBy],
      foreignColumns: [users.id],
      name: "fk_ch_disb_exec",
    }),
    targetShapeCheck: check(
      "chk_ch_disb_target",
      sql`${t.amount} > 0 AND ((${t.kind} = 'SADAQAH_RUN' AND ${t.sadaqahRunId} IS NOT NULL AND ${t.zakatAssessmentId} IS NULL) OR (${t.kind} = 'ZAKAT_ASSESSMENT' AND ${t.zakatAssessmentId} IS NOT NULL AND ${t.sadaqahRunId} IS NULL))`,
    ),
  }),
);
