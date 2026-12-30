import {
  int,
  bigint,
  char,
  decimal,
  varchar,
  text,
  mediumtext,
  timestamp,
  mysqlEnum,
  mysqlTable,
  boolean,
  date,
  json,
  index,
  unique,
  primaryKey,
  foreignKey,
  check,
  customType,
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import {
  branches,
  customers,
  kioskDevices,
  suppliers,
  users,
} from "./coreAndIdentity";
import { invoices, shifts } from "./salesAndReturns";
import { purchaseOrders } from "./purchasesAndAp";
import { employeeAdvances, employees } from "./hrAndPayroll";

/** Raw binary storage for small, validated documents that must travel with DB backups. */
const mediumblob = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "mediumblob",
  fromDriver: (value) => (Buffer.isBuffer(value) ? value : Buffer.from(value)),
});

/* ============================ المقبوضات والمدفوعات ============================ */

export const receipts = mysqlTable(
  "receipts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    invoiceId: bigint("invoiceId", { mode: "number" }).references(
      () => invoices.id,
    ),
    // ربط إيصال العربون بأمر الشغل قبل وجود فاتورة؛ يُربَط بالفاتورة عند التسليم.
    workOrderId: bigint("workOrderId", { mode: "number" }),
    // ربط إيصال عربون الحجز قبل وجود فاتورة (نمط workOrderId، الحجوزات ٢٧/٧): يُربَط بالفاتورة عند التحويل.
    reservationId: bigint("reservationId", { mode: "number" }),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    shiftId: bigint("shiftId", { mode: "number" }).references(() => shifts.id),
    direction: mysqlEnum("direction", ["IN", "OUT"]).default("IN").notNull(),
    // 0018: DB-level CHECK (amount >= 0) أُضيف في migration 0018 (المبلغ موجب؛ الاتجاه من `direction`).
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    // EXCHANGE: سند صرف مُنشأ حصراً من تسديد المورد عبر الصيرفة؛ لا يمسّ الخزينة.
    paymentMethod: mysqlEnum("paymentMethod", [
      "CASH",
      "CARD",
      "CHECK",
      "TRANSFER",
      "WALLET",
      "EXCHANGE",
      // ش٥ (٦/٨): رصيد اتصال زين (أكواد كروت شحن) — حسابٌ مشتقّ يُسوّى دورياً، لا يلمس الدرج
      // أبداً (I15: cashBucket يبقى NULL). قيمة enum على جدول قائم = هجرة مرقّمة 0154 + نسخة
      // extras آخر قائمة ci-apply (V10 — واحدة وحدها عطلٌ صامت).
      "TELECOM",
    ]).notNull(),
    /**
     * cash-treasury-mode (تدقيق ١٧/٦): فصل النقد إلى دلوَين دلالياً.
     *  - DRAWER: نقد درج كاشير ⇒ يَخصم/يُضيف إلى Z-report عبر shiftId.
     *  - TREASURY: نقد خزينة إدارية (admin/manager بلا وردية) ⇒ سجلّ مستقلّ، لا يَدخل
     *    تسوية الدرج، يَظهر في تقرير «المعاملات الإدارية + النقد اليتيم» مفصولاً.
     * الحقل اختياري NULL للسجلات غير النقدية (لا دلوَ لها) وللسجلات التاريخية قبل ١٧/٦.
     */
    cashBucket: mysqlEnum("cashBucket", ["DRAWER", "TREASURY"]),
    referenceNumber: varchar("referenceNumber", { length: 100 }),
    /**
     * 0185 — عمود مولَّد STORED = `CD-…:direction` لصفوف السحب النقديّ وحدها، وNULL لغيرها.
     * عليه فهرس فريد `uq_receipt_cash_drop` ⇒ يستحيل رقما سحبٍ متطابقان لنفس الاتجاه، بينما
     * تبقى مراجع بقيّة السندات حرّةً في التكرار (NULLات لا تتصادم). drizzle لا يَلمسه
     * (read-only من JS) — مُعرَّف هنا للأنواع وحارس `db:verify` فقط.
     */
    cashDropKey: varchar("cashDropKey", { length: 110 }),
    /** ش٥ (§٩.٤): هاتف مُرسِل رصيد الاتصال — مُطبَّع E.164 بserver/lib/phone.ts (اختياريّ:
     *  الآلية الأساس أكواد كروت الشحن في referenceNumber، وهذا لمن حوّل من رقمه مباشرة). */
    telecomSenderPhone: varchar("telecomSenderPhone", { length: 32 }),
    checkNumber: varchar("checkNumber", { length: 50 }),
    cardLastFour: varchar("cardLastFour", { length: 4 }),
    status: mysqlEnum("receiptStatus", [
      "PENDING",
      "COMPLETED",
      "FAILED",
      "REVERSED",
    ])
      .default("COMPLETED")
      .notNull(),
    // ── سندات قبض/صرف مستقلّة (B1): receipts بلا فاتورة بل بطرف خارجي (راتب، إيجار، …) ──
    voucherNumber: varchar("voucherNumber", { length: 50 }).unique(), // RV/PV-branchId-YYYYMMDD-NNNNN
    partyType: mysqlEnum("voucherPartyType", ["CUSTOMER", "SUPPLIER", "OTHER"]),
    partyId: bigint("partyId", { mode: "number" }), // CUSTOMER ⇒ customers.id، SUPPLIER ⇒ suppliers.id، OTHER ⇒ null
    description: text("description"), // وصف الغرض من السند
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    // vouchers-pro (٣٠/٦/٢٦): تَعزيزات تَدقيقية ومحاسبية للسندات المُستقلّة.
    voucherCategoryId: bigint("voucherCategoryId", { mode: "number" }), // FK → voucherCategories (هَجرة 0036)
    counterpartyName: varchar("counterpartyName", { length: 200 }), // اسم الطرف الحُرّ لسندات «أخرى» (راتب الموظف فلان…)
    voucherDate: date("voucherDate"), // تاريخ السند الفعلي (قد يَختلف عن createdAt)
    // attachment-upload (٥/٧): MEDIUMTEXT — كانت TEXT (64KB) تكسر data URLs لصور المُرفق المضغوطة
    // (نمط productImages/workOrderImages). الهجرة 0047.
    attachmentUrl: mediumtext("attachmentUrl"), // data URL صورة مُرفق مضغوطة (إيصال/فاتورة/كَشف بنك)
    internalNote: text("internalNote"), // مُلاحظة داخلية للتدقيق (لا تُطبع)
    signatureHash: varchar("signatureHash", { length: 64 }), // SHA-256 hex لخَتم السند بَعد الاعتماد (سَلامة سجل تَدقيقي)
    approvalStatus: mysqlEnum("receiptApprovalStatus", [
      "APPROVED",
      "PENDING_APPROVAL",
      "REJECTED",
    ])
      .default("APPROVED")
      .notNull(),
    approvedBy: int("approvedBy"), // FK → users (هَجرة 0036)؛ NULL إن لم يَستلزم موافقة
    approvedAt: timestamp("approvedAt"), // وقت الاعتماد
    // 0379: التنفيذ المالي فعل مستقل عن إنشاء الطلب واعتماده.
    executedBy: int("executedBy").references(() => users.id),
    executedAt: timestamp("executedAt"),
    refNorm: varchar("refNorm", { length: 100 }).generatedAlwaysAs(
      sql.raw("UPPER(TRIM(`referenceNumber`))"),
      { mode: "stored" },
    ),
    cashEventAt: timestamp("cashEventAt").generatedAlwaysAs(
      sql.raw(
        "(CASE WHEN `executedAt` IS NOT NULL THEN `executedAt` WHEN `approvedBy` IS NOT NULL AND `approvedAt` IS NOT NULL THEN `approvedAt` ELSE `createdAt` END)",
      ),
      { mode: "stored" },
    ),
  },
  (table) => ({
    // ملاحظة: idx_receipt_invoice و idx_receipt_branch و idx_receipt_voucher و idx_receipt_shift حُذفت في 0440 كبادئات مكرّرة.
    workOrderIdx: index("idx_receipt_wo").on(table.workOrderId),
    reservationIdx: index("idx_receipt_reservation").on(table.reservationId),
    dateIdx: index("idx_receipt_date").on(table.createdAt),
    partyIdx: index("idx_receipt_party").on(table.partyType, table.partyId),
    // S0 (٢٩/٦/٢٦): فهرس أُنشئ في 0013 على عمود `bucketId` ثم أسقطه 0017 (حذف نظام دلاء النقد) ⇒ بقي مفقوداً.
    // يُعاد على `cashBucket` عبر هجرة 0030 اليدوية. (snapshot مجمَّد عند 0019 ⇒ لا db:generate — توثيق فقط.)
    bucketStatusIdx: index("idx_receipt_bucket_status").on(
      table.cashBucket,
      table.status,
    ),
    // S1 (٢٩/٦/٢٦): إغلاق Z-report (shiftId+تاريخ)، تسوية الخزينة لكل (فرع+دلو+تاريخ)، تتبّع دفعات الفاتورة. هجرة 0031.
    shiftDateIdx: index("idx_receipt_shift_date").on(
      table.shiftId,
      table.createdAt,
    ),
    bucketDateIdx: index("idx_receipt_bucket_date").on(
      table.cashBucket,
      table.createdAt,
    ),
    executedAtIdx: index("idx_receipt_executed_at").on(table.executedAt),
    invoiceStatusIdx: index("idx_receipt_invoice_status").on(
      table.invoiceId,
      table.status,
    ),
    branchBucketDateIdx: index("idx_receipt_branch_bucket_date").on(
      table.branchId,
      table.cashBucket,
      table.createdAt,
    ),
    // card-account (0098): مسح مقبوضات/مدفوعات البطاقة لكل فرع×تاريخ (رصيد حساب البطاقة المشتقّ) —
    // بلا فهرس كان full scan على receipts بفلتر paymentMethod='CARD'.
    payMethodBranchDateIdx: index("idx_receipt_paymethod_branch_date").on(
      table.paymentMethod,
      table.branchId,
      table.createdAt,
    ),
    // ش٥/0155: قراءات حارس زين القافلة (telecom.ts) — بلا فهرسٍ خادمٍ كان فحص الكود الأحاديّ
    // يقفل X كامل نطاق TELECOM (نموّ غير محدود + تسلسل كل الفروع). الأول يحصر قفل فحص
    // الازدواج بسجلّات/فجوة الكود المعنيّ، والثاني يحصر قفل السقف اليوميّ بالمستخدم×اليوم.
    payMethodRefIdx: index("idx_receipt_paymethod_ref").on(
      table.paymentMethod,
      table.referenceNumber,
    ),
    payMethodUserDateIdx: index("idx_receipt_paymethod_user_date").on(
      table.paymentMethod,
      table.createdBy,
      table.createdAt,
    ),
    custodyPairIdx: index("idx_receipt_custody_pair").on(
      table.branchId,
      table.cashBucket,
      table.paymentMethod,
      table.approvalStatus,
      table.status,
      table.refNorm,
      table.amount,
    ),
    eventTimelineIdx: index("idx_receipt_event_timeline").on(
      table.approvalStatus,
      table.status,
      table.cashEventAt,
      table.id,
    ),
    bucketEventIdx: index("idx_receipt_bucket_event").on(
      table.cashBucket,
      table.paymentMethod,
      table.approvalStatus,
      table.status,
      table.branchId,
      table.cashEventAt,
      table.id,
    ),
  }),
);

export type Receipt = typeof receipts.$inferSelect;

export type InsertReceipt = typeof receipts.$inferInsert;

/**
 * عدّ مستقل لعقد حيازة نقدية CD/CH. السجل append-only: المحاولة المختلفة لا تمحو
 * فرقاً سابقاً، والقبول المالي يحصل فقط لسجل MATCHED.
 */
export const cashCustodyCounts = mysqlTable(
  "cashCustodyCounts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    treasuryReceiptId: bigint("treasuryReceiptId", { mode: "number" })
      .notNull()
      .references(() => receipts.id),
    clientRequestId: varchar("clientRequestId", { length: 64 }).notNull(),
    declaredAmount: decimal("declaredAmount", { precision: 15, scale: 2 }).notNull(),
    countedAmount: decimal("countedAmount", { precision: 15, scale: 2 }).notNull(),
    variance: decimal("variance", { precision: 15, scale: 2 }).notNull(),
    countedBreakdown: json("countedBreakdown"),
    status: mysqlEnum("cashCustodyCountStatus", ["MATCHED", "VARIANCE_OPEN"]).notNull(),
    countedByUserId: int("countedByUserId")
      .notNull()
      .references(() => users.id),
    countedAt: timestamp("countedAt").defaultNow().notNull(),
  },
  (table) => ({
    requestUq: unique("uq_cash_custody_count_request").on(
      table.treasuryReceiptId,
      table.clientRequestId,
    ),
    receiptStatusIdx: index("idx_cash_custody_receipt_status").on(
      table.treasuryReceiptId,
      table.status,
    ),
  }),
);

export type CashCustodyCount = typeof cashCustodyCounts.$inferSelect;

/** لقطة الجرد الفعلي للخزينة لفرع ويوم عمل UTC واحد. */
export const cashDailyReconciliations = mysqlTable(
  "cashDailyReconciliations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    businessDate: date("businessDate", { mode: "string" }).notNull(),
    expectedTreasuryCash: decimal("expectedTreasuryCash", { precision: 15, scale: 2 }).notNull(),
    countedTreasuryCash: decimal("countedTreasuryCash", { precision: 15, scale: 2 }).notNull(),
    variance: decimal("variance", { precision: 15, scale: 2 }).notNull(),
    countedBreakdown: json("countedBreakdown"),
    status: mysqlEnum("cashDailyReconciliationStatus", [
      "MATCHED",
      "VARIANCE_OPEN",
      "RESOLVED_WITH_ADJUSTMENT",
      "CLOSED",
      "REOPENED",
    ]).notNull(),
    notes: varchar("notes", { length: 500 }),
    lastClientRequestId: varchar("lastClientRequestId", { length: 64 }).notNull(),
    closeClientRequestId: varchar("closeClientRequestId", { length: 64 }),
    evidenceHash: varchar("evidenceHash", { length: 64 }).notNull(),
    shiftCount: int("shiftCount").default(0).notNull(),
    custodyCount: int("custodyCount").default(0).notNull(),
    version: int("version").default(1).notNull(),
    countedByUserId: int("countedByUserId").notNull().references(() => users.id),
    countedAt: timestamp("countedAt").defaultNow().notNull(),
    closedByUserId: int("closedByUserId").references(() => users.id),
    closedAt: timestamp("closedAt"),
    reopenedByUserId: int("reopenedByUserId").references(() => users.id),
    reopenedAt: timestamp("reopenedAt"),
    reopenReason: varchar("reopenReason", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    branchDateUq: unique("uq_cash_daily_branch_date").on(table.branchId, table.businessDate),
    requestUq: unique("uq_cash_daily_request").on(table.lastClientRequestId),
    closeRequestUq: unique("uq_cash_daily_close_request").on(table.closeClientRequestId),
    statusDateIdx: index("idx_cash_daily_status_date").on(table.status, table.businessDate),
    branchFk: foreignKey({
      name: "fk_cash_daily_branch",
      columns: [table.branchId],
      foreignColumns: [branches.id],
    }),
  }),
);

export type CashDailyReconciliation = typeof cashDailyReconciliations.$inferSelect;

/**
 * استثناء صفري الأثر ليوم تاريخي فُقد فيه الجرد المادي. لا يمثل جرداً ولا حركةً
 * مالية؛ يحمل بصمة اليوم وربطاً بمطابقة لاحقة مغلقة، ويحتاج طالباً ومراجعاً مختلفين.
 */
export const cashMissedDailyCountExceptions = mysqlTable(
  "cashMissedDailyCountExceptions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    businessDate: date("businessDate", { mode: "string" }).notNull(),
    carryForwardReconciliationId: bigint("carryForwardReconciliationId", {
      mode: "number",
    }).notNull(),
    carryForwardBusinessDate: date("carryForwardBusinessDate", {
      mode: "string",
    }).notNull(),
    carryForwardVersion: int("carryForwardVersion").notNull(),
    carryForwardEvidenceHash: char("carryForwardEvidenceHash", {
      length: 64,
    }).notNull(),
    missingDayEvidenceHash: char("missingDayEvidenceHash", {
      length: 64,
    }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    evidenceReference: mediumtext("evidenceReference").notNull(),
    status: mysqlEnum("missedDailyCountExceptionStatus", [
      "PENDING",
      "APPROVED",
      "REJECTED",
    ])
      .default("PENDING")
      .notNull(),
    activeBusinessDateKey: varchar("activeBusinessDateKey", { length: 80 }),
    requestClientRequestId: varchar("requestClientRequestId", {
      length: 64,
    }).notNull(),
    requestHash: char("requestHash", { length: 64 }).notNull(),
    immutableEvidenceHash: char("immutableEvidenceHash", {
      length: 64,
    }).notNull(),
    requestedByUserId: int("requestedByUserId").notNull(),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    version: int("version").default(1).notNull(),
    decisionClientRequestId: varchar("decisionClientRequestId", { length: 64 }),
    decisionHash: char("decisionHash", { length: 64 }),
    reviewedByUserId: int("reviewedByUserId"),
    reviewedAt: timestamp("reviewedAt"),
    decisionNote: varchar("decisionNote", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    activeDateUq: unique("uq_cash_missed_daily_active_date").on(
      table.activeBusinessDateKey,
    ),
    requestUq: unique("uq_cash_missed_daily_request").on(
      table.requestClientRequestId,
    ),
    decisionUq: unique("uq_cash_missed_daily_decision").on(
      table.decisionClientRequestId,
    ),
    branchDateIdx: index("idx_cash_missed_daily_branch_date").on(
      table.branchId,
      table.businessDate,
      table.status,
    ),
    carryIdx: index("idx_cash_missed_daily_carry").on(
      table.carryForwardReconciliationId,
      table.carryForwardVersion,
    ),
    branchFk: foreignKey({
      name: "fk_cash_missed_daily_branch",
      columns: [table.branchId],
      foreignColumns: [branches.id],
    }),
    carryFk: foreignKey({
      name: "fk_cash_missed_daily_carry",
      columns: [table.carryForwardReconciliationId],
      foreignColumns: [cashDailyReconciliations.id],
    }),
    requesterFk: foreignKey({
      name: "fk_cash_missed_daily_requester",
      columns: [table.requestedByUserId],
      foreignColumns: [users.id],
    }),
    reviewerFk: foreignKey({
      name: "fk_cash_missed_daily_reviewer",
      columns: [table.reviewedByUserId],
      foreignColumns: [users.id],
    }),
    datesCheck: check(
      "chk_cash_missed_daily_dates",
      sql`${table.carryForwardBusinessDate} > ${table.businessDate}`,
    ),
    versionCheck: check(
      "chk_cash_missed_daily_version",
      sql`${table.version} IN (1, 2) AND ${table.carryForwardVersion} > 0`,
    ),
    decisionShapeCheck: check(
      "chk_cash_missed_daily_decision_shape",
      sql`(
        (${table.status} = 'PENDING' AND ${table.version} = 1 AND ${table.decisionClientRequestId} IS NULL AND ${table.decisionHash} IS NULL AND ${table.reviewedByUserId} IS NULL AND ${table.reviewedAt} IS NULL AND ${table.decisionNote} IS NULL)
        OR
        (${table.status} IN ('APPROVED','REJECTED') AND ${table.version} = 2 AND ${table.decisionClientRequestId} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.reviewedByUserId} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionNote} IS NOT NULL)
      )`,
    ),
  }),
);

export type CashMissedDailyCountException =
  typeof cashMissedDailyCountExceptions.$inferSelect;

/** سلسلة أحداث immutable تمنع اختزال الطلب والقرار في رأسٍ قابل للاستبدال. */
export const cashMissedDailyCountExceptionEvents = mysqlTable(
  "cashMissedDailyCountExceptionEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    exceptionId: bigint("exceptionId", { mode: "number" }).notNull(),
    version: int("version").notNull(),
    eventType: mysqlEnum("missedDailyCountExceptionEventType", [
      "PROPOSED",
      "APPROVED",
      "REJECTED",
    ]).notNull(),
    clientRequestId: varchar("clientRequestId", { length: 64 }).notNull(),
    requestHash: char("requestHash", { length: 64 }).notNull(),
    actorUserId: int("actorUserId").notNull(),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    requestUq: unique("uq_cash_missed_daily_event_request").on(
      table.clientRequestId,
    ),
    versionUq: unique("uq_cash_missed_daily_event_version").on(
      table.exceptionId,
      table.version,
    ),
    exceptionIdx: index("idx_cash_missed_daily_events_exception").on(
      table.exceptionId,
      table.version,
    ),
    exceptionFk: foreignKey({
      name: "fk_cash_missed_daily_event_exception",
      columns: [table.exceptionId],
      foreignColumns: [cashMissedDailyCountExceptions.id],
    }),
    actorFk: foreignKey({
      name: "fk_cash_missed_daily_event_actor",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }),
    versionCheck: check(
      "chk_cash_missed_daily_event_version",
      sql`((${table.eventType} = 'PROPOSED' AND ${table.version} = 1) OR (${table.eventType} IN ('APPROVED','REJECTED') AND ${table.version} = 2))`,
    ),
  }),
);

export type CashMissedDailyCountExceptionEvent =
  typeof cashMissedDailyCountExceptionEvents.$inferSelect;

/**
 * مستند دليل فرق نقد غير قابل للتعديل. نخزّن البايتات نفسها لا رابطاً أو وصفاً يكتبه
 * المستخدم، وتُعاد مطابقة sha256 داخل قفل المعاملة عند الاقتراح والقرار.
 */
export const cashVarianceEvidenceDocuments = mysqlTable(
  "cashVarianceEvidenceDocuments",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    evidenceType: mysqlEnum("evidenceType", ["IMAGE", "PDF"]).notNull(),
    fileName: varchar("fileName", { length: 255 }).notNull(),
    contentType: varchar("contentType", { length: 100 }).notNull(),
    contentHash: char("contentHash", { length: 64 }).notNull(),
    content: mediumblob("content").notNull(),
    createdByUserId: int("createdByUserId").notNull(),
    registrationClientRequestId: varchar("registrationClientRequestId", { length: 64 })
      .notNull()
      .unique("uq_cash_variance_evidence_request"),
    registrationRequestHash: char("registrationRequestHash", { length: 64 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    branchHashUq: unique("uq_cash_variance_evidence_branch_hash").on(
      table.branchId,
      table.contentHash,
    ),
    branchCreatedIdx: index("idx_cash_variance_evidence_branch_created").on(
      table.branchId,
      table.createdAt,
    ),
    branchFk: foreignKey({
      name: "fk_cash_variance_evidence_branch",
      columns: [table.branchId],
      foreignColumns: [branches.id],
    }),
    creatorFk: foreignKey({
      name: "fk_cash_variance_evidence_creator",
      columns: [table.createdByUserId],
      foreignColumns: [users.id],
    }),
    hashCheck: check(
      "chk_cash_variance_evidence_hash",
      sql`${table.contentHash} REGEXP '^[0-9a-fA-F]{64}$'`,
    ),
  }),
);

export type CashVarianceEvidenceDocument =
  typeof cashVarianceEvidenceDocuments.$inferSelect;

/**
 * اقتراح تسوية فرق نقدي. الرأس دليل immutable: لا حالةً قابلة للكتابة هنا؛
 * الحالة والإصدار مشتقان حصراً من آخر حدث append-only في cashVarianceCaseEvents.
 */
export const cashVarianceCases = mysqlTable(
  "cashVarianceCases",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    sourceType: mysqlEnum("cashVarianceSourceType", [
      "CUSTODY",
      "DAILY_TREASURY",
    ]).notNull(),
    custodyReceiptId: bigint("custodyReceiptId", { mode: "number" }),
    custodyCountId: bigint("custodyCountId", { mode: "number" }),
    activeCustodyCountId: bigint("activeCustodyCountId", { mode: "number" }),
    dailyReconciliationId: bigint("dailyReconciliationId", {
      mode: "number",
    }),
    /** إصدار مستند المصدر وقت الاقتراح؛ يمنع اعتماد فرقٍ بعد إعادة عد/تغيير الدليل. */
    sourceVersion: int("sourceVersion").default(1).notNull(),
    sourceReference: varchar("sourceReference", { length: 100 }).notNull(),
    /** بصمة دليل مستند المصدر عند الاقتراح؛ إلزامية للمطابقة اليومية وصفر أثر للعهدة. */
    sourceEvidenceHash: char("sourceEvidenceHash", { length: 64 }),
    expectedAmount: decimal("expectedAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    actualAmount: decimal("actualAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    /** actualAmount - expectedAmount؛ السالب عجز والموجب زيادة. */
    variance: decimal("variance", { precision: 15, scale: 2 }).notNull(),
    settlementMode: mysqlEnum("settlementMode", [
      "EMPLOYEE_LIABILITY",
      "OWNER_APPROVED_LOSS",
    ])
      .default("EMPLOYEE_LIABILITY")
      .notNull(),
    reasonCode: mysqlEnum("cashVarianceReasonCode", [
      "COUNT_ERROR",
      "UNRECORDED_CASH_IN",
      "UNRECORDED_CASH_OUT",
      "CUSTODY_LOSS",
      "DOCUMENTATION_ERROR",
      "OTHER",
    ]).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    /** وصف بشري فقط؛ المستند الحاكم هو evidenceDocumentId + evidenceContentHash. */
    evidenceReference: varchar("evidenceReference", { length: 2000 }).notNull(),
    evidenceDocumentId: bigint("evidenceDocumentId", { mode: "number" }),
    evidenceContentHash: char("evidenceContentHash", { length: 64 }),
    responsibleUserId: int("responsibleUserId"),
    responsibleEmployeeId: bigint("responsibleEmployeeId", {
      mode: "number",
    }),
    responsibleNameSnapshot: varchar("responsibleNameSnapshot", {
      length: 255,
    }),
    countedByUserId: int("countedByUserId").notNull(),
    proposedByUserId: int("proposedByUserId").notNull(),
    proposalClientRequestId: varchar("proposalClientRequestId", {
      length: 64,
    })
      .notNull()
      .unique("uq_cash_variance_proposal_request"),
    proposalRequestHash: char("proposalRequestHash", { length: 64 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    custodyCountIdx: index("idx_cash_variance_custody_count").on(
      table.custodyCountId,
    ),
    activeCustodyCountUq: unique("uq_cash_variance_active_custody_count").on(
      table.activeCustodyCountId,
    ),
    dailyVersionUq: unique("uq_cash_variance_daily_version").on(
      table.dailyReconciliationId,
      table.sourceVersion,
    ),
    branchCreatedIdx: index("idx_cash_variance_branch_created").on(
      table.branchId,
      table.createdAt,
    ),
    branchFk: foreignKey({
      name: "fk_cash_variance_branch",
      columns: [table.branchId],
      foreignColumns: [branches.id],
    }),
    custodyReceiptFk: foreignKey({
      name: "fk_cash_variance_custody_receipt",
      columns: [table.custodyReceiptId],
      foreignColumns: [receipts.id],
    }),
    custodyCountFk: foreignKey({
      name: "fk_cash_variance_custody_count",
      columns: [table.custodyCountId],
      foreignColumns: [cashCustodyCounts.id],
    }),
    dailyFk: foreignKey({
      name: "fk_cash_variance_daily",
      columns: [table.dailyReconciliationId],
      foreignColumns: [cashDailyReconciliations.id],
    }),
    evidenceFk: foreignKey({
      name: "fk_cash_variance_case_evidence",
      columns: [table.evidenceDocumentId],
      foreignColumns: [cashVarianceEvidenceDocuments.id],
    }),
    responsibleFk: foreignKey({
      name: "fk_cash_variance_responsible",
      columns: [table.responsibleUserId],
      foreignColumns: [users.id],
    }),
    responsibleEmployeeFk: foreignKey({
      name: "fk_cash_variance_employee",
      columns: [table.responsibleEmployeeId],
      foreignColumns: [employees.id],
    }),
    counterFk: foreignKey({
      name: "fk_cash_variance_counter",
      columns: [table.countedByUserId],
      foreignColumns: [users.id],
    }),
    proposerFk: foreignKey({
      name: "fk_cash_variance_proposer",
      columns: [table.proposedByUserId],
      foreignColumns: [users.id],
    }),
    sourceShapeCheck: check(
      "chk_cash_variance_source_shape",
      sql`(
        (${table.sourceType} = 'CUSTODY' AND ${table.custodyReceiptId} IS NOT NULL AND ${table.custodyCountId} IS NOT NULL AND ${table.dailyReconciliationId} IS NULL AND ${table.sourceEvidenceHash} IS NULL AND (
          (${table.variance} < 0 AND (
            (${table.settlementMode} = 'EMPLOYEE_LIABILITY' AND ${table.responsibleUserId} IS NOT NULL AND ${table.responsibleEmployeeId} IS NOT NULL AND ${table.responsibleNameSnapshot} IS NOT NULL)
            OR (${table.settlementMode} = 'OWNER_APPROVED_LOSS')
          ))
          OR (${table.variance} > 0 AND ${table.responsibleUserId} IS NULL AND ${table.responsibleEmployeeId} IS NULL AND ${table.responsibleNameSnapshot} IS NULL)
        ))
        OR
        (${table.sourceType} = 'DAILY_TREASURY' AND ${table.custodyReceiptId} IS NULL AND ${table.custodyCountId} IS NULL AND ${table.dailyReconciliationId} IS NOT NULL AND ${table.sourceEvidenceHash} IS NOT NULL AND ${table.responsibleUserId} IS NULL AND ${table.responsibleEmployeeId} IS NULL AND ${table.responsibleNameSnapshot} IS NULL)
      )`,
    ),
    amountCheck: check(
      "chk_cash_variance_amounts",
      sql`${table.expectedAmount} >= 0 AND ${table.actualAmount} >= 0 AND ${table.variance} <> 0 AND ${table.variance} = ${table.actualAmount} - ${table.expectedAmount}`,
    ),
    sourceVersionCheck: check(
      "chk_cash_variance_source_version",
      sql`${table.sourceVersion} > 0`,
    ),
  }),
);

export type CashVarianceCase = typeof cashVarianceCases.$inferSelect;

/** سجل الحالة الوحيد لتسوية الفرق؛ لا UPDATE ولا DELETE في الخدمة. */
export const cashVarianceCaseEvents = mysqlTable(
  "cashVarianceCaseEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    caseId: bigint("caseId", { mode: "number" }).notNull(),
    version: int("version").notNull(),
    eventType: mysqlEnum("cashVarianceEventType", [
      "PROPOSED",
      "APPROVED",
      "REJECTED",
    ]).notNull(),
    clientRequestId: varchar("clientRequestId", { length: 64 })
      .notNull()
      .unique("uq_cash_variance_event_request"),
    requestHash: char("requestHash", { length: 64 }).notNull(),
    actorUserId: int("actorUserId").notNull(),
    note: varchar("note", { length: 500 }),
    counterAccountRole: mysqlEnum("cashVarianceCounterAccountRole", [
      "EMPLOYEE_ADVANCES",
      "LOSSES",
      "OTHER_LIABILITY",
    ]),
    resolvedVariance: decimal("resolvedVariance", {
      precision: 15,
      scale: 2,
    }),
    adjustmentReceiptId: bigint("adjustmentReceiptId", {
      mode: "number",
    }).unique("uq_cash_variance_adjustment_receipt"),
    accountingEntryId: bigint("accountingEntryId", { mode: "number" })
      .unique("uq_cash_variance_accounting_entry"),
    /** ذمة الموظف الناتجة عن عجز العهدة فقط؛ لا تُنشأ لعجز DAILY أو للزيادة. */
    advanceId: bigint("advanceId", { mode: "number" }).unique(
      "uq_cash_variance_advance",
    ),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    caseVersionUq: unique("uq_cash_variance_case_version").on(
      table.caseId,
      table.version,
    ),
    caseCreatedIdx: index("idx_cash_variance_case_created").on(
      table.caseId,
      table.createdAt,
    ),
    caseFk: foreignKey({
      name: "fk_cash_variance_event_case",
      columns: [table.caseId],
      foreignColumns: [cashVarianceCases.id],
    }),
    actorFk: foreignKey({
      name: "fk_cash_variance_event_actor",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }),
    receiptFk: foreignKey({
      name: "fk_cash_variance_event_receipt",
      columns: [table.adjustmentReceiptId],
      foreignColumns: [receipts.id],
    }),
    entryFk: foreignKey({
      name: "fk_cash_variance_event_entry",
      columns: [table.accountingEntryId],
      foreignColumns: [accountingEntries.id],
    }),
    advanceFk: foreignKey({
      name: "fk_cash_variance_advance",
      columns: [table.advanceId],
      foreignColumns: [employeeAdvances.id],
    }),
    versionCheck: check(
      "chk_cash_variance_event_version",
      sql`${table.version} > 0`,
    ),
    resolutionShapeCheck: check(
      "chk_cash_variance_resolution_shape",
      sql`(
        (${table.eventType} = 'APPROVED' AND ${table.counterAccountRole} = 'EMPLOYEE_ADVANCES' AND ${table.resolvedVariance} < 0 AND ${table.adjustmentReceiptId} IS NOT NULL AND ${table.accountingEntryId} IS NOT NULL AND ${table.advanceId} IS NOT NULL)
        OR
        (${table.eventType} = 'APPROVED' AND ${table.counterAccountRole} = 'LOSSES' AND ${table.resolvedVariance} < 0 AND ${table.adjustmentReceiptId} IS NOT NULL AND ${table.accountingEntryId} IS NOT NULL AND ${table.advanceId} IS NULL)
        OR
        (${table.eventType} = 'APPROVED' AND ${table.counterAccountRole} = 'OTHER_LIABILITY' AND ${table.resolvedVariance} > 0 AND ${table.adjustmentReceiptId} IS NOT NULL AND ${table.accountingEntryId} IS NOT NULL AND ${table.advanceId} IS NULL)
        OR
        (${table.eventType} <> 'APPROVED' AND ${table.counterAccountRole} IS NULL AND ${table.resolvedVariance} IS NULL AND ${table.adjustmentReceiptId} IS NULL AND ${table.accountingEntryId} IS NULL AND ${table.advanceId} IS NULL)
      )`,
    ),
  }),
);

export type CashVarianceCaseEvent = typeof cashVarianceCaseEvents.$inferSelect;

/**
 * Indexed ownership of an accepted cash-drop source by a shift-funding request.
 * JSON on receipts remains the immutable audit snapshot; this relation is the
 * concurrency and lookup authority, so source reuse never requires a history scan.
 */
export const shiftFundingSourceLinks = mysqlTable(
  "shiftFundingSourceLinks",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestReceiptId: bigint("requestReceiptId", { mode: "number" })
      .notNull()
      .references(() => receipts.id),
    sourceReceiptId: bigint("sourceReceiptId", { mode: "number" })
      .notNull()
      .references(() => receipts.id),
    activeSourceReceiptId: bigint("activeSourceReceiptId", {
      mode: "number",
    }).references(() => receipts.id),
    targetShiftId: bigint("targetShiftId", { mode: "number" })
      .notNull()
      .references(() => shifts.id),
    activeTargetShiftId: bigint("activeTargetShiftId", {
      mode: "number",
    }).references(() => shifts.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    state: mysqlEnum("shiftFundingLinkState", [
      "PENDING",
      "CONSUMED",
      "RELEASED",
    ])
      .default("PENDING")
      .notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    requestUnique: unique("uq_shift_funding_link_request").on(
      table.requestReceiptId,
    ),
    activeSourceUnique: unique("uq_shift_funding_link_active_source").on(
      table.activeSourceReceiptId,
    ),
    activeTargetUnique: unique("uq_shift_funding_link_active_target").on(
      table.activeTargetShiftId,
    ),
    targetStateIdx: index("idx_shift_funding_link_target_state").on(
      table.targetShiftId,
      table.state,
    ),
    branchStateIdx: index("idx_shift_funding_link_branch_state").on(
      table.branchId,
      table.state,
    ),
    activeStateCheck: check(
      "chk_shift_funding_link_active_state",
      sql`(
        (${table.state} = 'PENDING' AND ${table.activeSourceReceiptId} IS NOT NULL AND ${table.activeSourceReceiptId} = ${table.sourceReceiptId} AND ${table.activeTargetShiftId} IS NOT NULL AND ${table.activeTargetShiftId} = ${table.targetShiftId})
        OR (${table.state} = 'CONSUMED' AND ${table.activeSourceReceiptId} IS NOT NULL AND ${table.activeSourceReceiptId} = ${table.sourceReceiptId} AND ${table.activeTargetShiftId} IS NULL)
        OR (${table.state} = 'RELEASED' AND ${table.activeSourceReceiptId} IS NULL AND ${table.activeTargetShiftId} IS NULL)
      )`,
    ),
  }),
);

/**
 * محاولة دفع خارجية للكاشيرين العادي والطباعة (0183).
 *
 * المرجع هنا مستقلّ عن `receipts.referenceNumber`: ذلك الحقل قديم ومتعدد الأغراض (سندات/زين/
 * تحويلات)، أما هذا السجل فيمثّل دورة حياة عملية خارجية واحدة. لا تُربط المحاولة بفاتورة/إيصال
 * إلا بعد وصولها إلى CONFIRMED، والربطان فريدان كي تُستهلك مرةً واحدة فقط.
 */
export const externalPaymentAttempts = mysqlTable(
  "externalPaymentAttempts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    channel: mysqlEnum("externalPaymentChannel", [
      "POS",
      "PRINT_POS",
      "SALES_COLLECTION",
    ]).notNull(),
    paymentMethod: mysqlEnum("externalPaymentMethod", [
      "CARD",
      "CHECK",
      "TRANSFER",
      "WALLET",
    ]).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    /** هوية مسار المزود والحساب مشتقتان خادمياً، لا يرسلهما العميل. */
    providerCode: varchar("providerCode", { length: 32 }).notNull(),
    accountReference: varchar("accountReference", { length: 80 }).notNull(),
    /** كود محطة POS المحلي؛ إلزامي لكل محاولة كي لا يصبح المرجع عائماً بين الأجهزة. */
    deviceId: varchar("deviceId", { length: 64 }).notNull(),
    externalReference: varchar("externalReference", { length: 100 }).notNull(),
    /** UPPER(TRIM(reference)) محفوظ صراحةً لتفرّد حتمي مستقل عن collation. */
    normalizedReference: varchar("normalizedReference", {
      length: 100,
    }).notNull(),
    state: mysqlEnum("externalPaymentState", [
      "INITIATED",
      "CONFIRMED",
      "FAILED",
      "REVERSED",
    ])
      .default("INITIATED")
      .notNull(),
    requestId: varchar("requestId", { length: 80 }).notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    confirmedBy: int("confirmedBy").references(() => users.id),
    confirmedAt: timestamp("confirmedAt"),
    invoiceId: bigint("invoiceId", { mode: "number" }).references(
      () => invoices.id,
    ),
    receiptId: bigint("receiptId", { mode: "number" }).references(
      () => receipts.id,
    ),
    consumedAt: timestamp("consumedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    /** مرجع المزود فريد عالمياً بعد التطبيع، مهما تغيّر الفرع أو الطريقة أو قناة البيع. */
    referenceUq: unique("uq_extpay_reference").on(table.normalizedReference),
    requestUq: unique("uq_extpay_request").on(table.createdBy, table.requestId),
    invoiceIdx: index("idx_extpay_invoice").on(table.invoiceId),
    receiptUq: unique("uq_extpay_receipt").on(table.receiptId),
    branchStateIdx: index("idx_extpay_branch_state").on(
      table.branchId,
      table.state,
      table.createdAt,
    ),
    amountPositiveCheck: check(
      "chk_extpay_amount_positive",
      sql`${table.amount} > 0`,
    ),
    normalizedReferenceCheck: check(
      "chk_extpay_reference_normalized",
      sql`${table.normalizedReference} = UPPER(TRIM(${table.externalReference})) AND ${table.normalizedReference} <> ''`,
    ),
    confirmedEvidenceCheck: check(
      "chk_extpay_confirmed_evidence",
      sql`${table.state} NOT IN ('CONFIRMED','REVERSED') OR (${table.confirmedBy} IS NOT NULL AND ${table.confirmedAt} IS NOT NULL)`,
    ),
    consumptionCompleteCheck: check(
      "chk_extpay_consumption_complete",
      sql`(${table.invoiceId} IS NULL AND ${table.receiptId} IS NULL AND ${table.consumedAt} IS NULL)
        OR (${table.receiptId} IS NOT NULL AND ${table.consumedAt} IS NOT NULL
          AND ${table.state} IN ('CONFIRMED','REVERSED'))`,
    ),
  }),
);

export type ExternalPaymentAttempt =
  typeof externalPaymentAttempts.$inferSelect;

export type InsertExternalPaymentAttempt =
  typeof externalPaymentAttempts.$inferInsert;

/* ============================ فئات السندات (vouchers-pro ٣٠/٦) ============================
 * قائمة قابلة للإدارة من الواجهة (admin) — تُربط بـreceipts.voucherCategoryId.
 * direction يُحدّد قابلية الاستعمال: IN لسندات القبض فقط، OUT لسندات الصرف فقط، BOTH لكليهما.
 * لا تُحذف بل تُعطَّل (isActive=false) للحفاظ على ربط السندات التاريخية بفئاتها.
 */
export const voucherCategories = mysqlTable(
  "voucherCategories",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 100 }).notNull().unique(),
    direction: mysqlEnum("voucherCategoryDirection", ["IN", "OUT", "BOTH"])
      .default("BOTH")
      .notNull(),
    /**
     * الحساب المقابل لسند OTHER: في القبض يُدائن، وفي الصرف يُمدن.
     * varchar مقصود بدل enum حتى تبقى إضافة أدوار شجرة الحسابات بهجرةٍ مستقلة؛
     * قيد CHECK والخدمة يحصرانه في الأدوار الآمنة المتوافقة مع الاتجاه.
     */
    postingRole: varchar("postingRole", { length: 64 }),
    description: varchar("description", { length: 300 }),
    isActive: boolean("isActive").default(true).notNull(),
    sortOrder: int("sortOrder").default(0).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    activeIdx: index("idx_vchcat_active").on(table.isActive),
    dirIdx: index("idx_vchcat_dir").on(table.direction),
    postingRoleCheck: check(
      "chk_vchcat_posting_role",
      sql`${table.postingRole} IS NULL OR (
        (${table.direction} = 'IN' AND ${table.postingRole} IN ('OTHER_REVENUE','CAPITAL','OWNER_CURRENT','LOAN_PAYABLE','OTHER_LIABILITY','LOAN_RECEIVABLE','INVESTMENT_PAYABLE'))
        OR (${table.direction} = 'OUT' AND ${table.postingRole} IN ('OWNER_CURRENT','LOAN_PAYABLE','OTHER_LIABILITY','SALARIES','RENT','UTILITIES','OPERATING_EXPENSE','DELIVERY_EXPENSE','GIFTS_PROMO','LOSSES','OTHER_EXPENSE','LOAN_RECEIVABLE','INVESTMENT_PAYABLE'))
        OR (${table.direction} = 'BOTH' AND ${table.postingRole} IN ('OWNER_CURRENT','LOAN_PAYABLE','OTHER_LIABILITY','LOAN_RECEIVABLE','INVESTMENT_PAYABLE'))
      )`,
    ),
  }),
);

export type VoucherCategory = typeof voucherCategories.$inferSelect;

export type InsertVoucherCategory = typeof voucherCategories.$inferInsert;

/* ==================== مطابقة حساب البطاقة/البنك (card-account) ====================
 * لقطات مطابقة رصيد البطاقة **المشتقّ** (Σ receipts paymentMethod='CARD') مع كشف البنك عند تاريخٍ
 * محدَّد — سجلٌّ تدقيقيٌّ لا يمسّ أيّ رصيد (لا جدول رصيد مخزَّن؛ نمط الخزينة/الدرج القائم). الهجرة 0098.
 * راجع server/services/cardAccountService.ts. */
export const cardReconciliations = mysqlTable(
  "cardReconciliations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /** ش٥: نوع الحساب المُطابَق — بطاقة/بنك أو رصيد زين (نواةٌ واحدة معمَّمة لا مرآة منسوخة). */
    accountKind: mysqlEnum("accountKind", ["CARD", "TELECOM"])
      .default("CARD")
      .notNull(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    asOfDate: date("asOfDate", { mode: "string" }).notNull(), // تاريخ الكشف (رصيد النظام محسوب حتى نهاية يومه)
    systemBalance: decimal("systemBalance", {
      precision: 15,
      scale: 2,
    }).notNull(), // رصيد النظام المتوقَّع (محسوب خادمياً)
    statementBalance: decimal("statementBalance", {
      precision: 15,
      scale: 2,
    }).notNull(), // رصيد كشف البنك المُدخَل يدوياً
    difference: decimal("difference", { precision: 15, scale: 2 }).notNull(), // systemBalance − statementBalance
    statementLabel: varchar("statementLabel", { length: 120 }),
    note: text("note"),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    // ش٥ (F8 — لا قيد UNIQUE على الجدول): الفهرس وُسِّع بنوع الحساب ليخدم «آخر مطابقة زين».
    // branchId يتصدّر (لا accountKind): فهرس FK الفرع — إسقاطه بلا بديلٍ متصدّرٍ به يفشل ER_1553.
    branchIdx: index("idx_cardrecon_branch").on(
      table.branchId,
      table.accountKind,
      table.asOfDate,
    ),
    createdIdx: index("idx_cardrecon_created").on(table.createdAt),
  }),
);

export type CardReconciliation = typeof cardReconciliations.$inferSelect;

export type InsertCardReconciliation = typeof cardReconciliations.$inferInsert;

/* ============================ الدفتر المحاسبي المبسّط ============================ */

/** قيد محاسبي موحّد يُنشأ تلقائياً من العمليات (بيع/شراء/دفع/إرجاع). */
export const accountingEntries = mysqlTable(
  "accountingEntries",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    // import-integration: OPENING = قيد ترسيخ الرصيد الافتتاحي المستورد من النظام القديم.
    // production-slice: INTERNAL_USE = نثرية داخلية (مصروف بالكلفة)، WASTAGE = تلف/هدر (خسارة بالكلفة) — كلاهما بلا نقد.
    // treasury-stage2 (٢١/٦): CASH_HANDOVER = تسليم وردية → خزينة (نقل بين دلوَين)، CASH_TRANSFER_OUT/IN = تحويل نقدي بين الفروع.
    // كلها لا تَدخل revenue/cost/profit (cash movements) — تُستثنى من تقارير الإيراد/الأرباح.
    // delivery-cod (٢٦/٦): DELIVERY_DISPATCH = إيقاف COD على عهدة جهة التوصيل (+float)،
    // DELIVERY_REMIT = خفض العهدة عند التوريد/التسوية/الإرجاع (−float)، DELIVERY_FEE = مصروف
    // أجرة التوصيل (cost-only، خصم الأجرة وتوريد الصافي)، DELIVERY_WRITEOFF = شطب عجز كمصروف.
    // DISPATCH/REMIT حركات عهدة لا تَمسّ revenue/cost (تُستثنى من تقارير الإيراد، كـCASH_*).
    // exchange-house (٣٠/٦): قيود الصيرفة — DEPOSIT/WITHDRAW/FX_BUY/SETTLE حركات أصل (revenue=cost=profit=0)؛
    // EXCHANGE_FEE = عمولة (مصروف P&L)؛ EXCHANGE_FX_DIFF = فرق صرف محقَّق (amount موقَّع، معزول عن إيراد البيع).
    entryType: mysqlEnum("entryType", [
      "SALE",
      "PURCHASE",
      "PAYMENT_IN",
      "PAYMENT_OUT",
      "RETURN",
      "ADJUST",
      "OPENING",
      "INTERNAL_USE",
      "WASTAGE",
      "CASH_HANDOVER",
      "CASH_TRANSFER_OUT",
      "CASH_TRANSFER_IN",
      "DELIVERY_DISPATCH",
      "DELIVERY_REMIT",
      "DELIVERY_FEE",
      // ٥/٨ — أجرة توصيل قُبضت في الدرج **أمانةً** للمندوب: حركة نقدٍ بلا إيراد ولا مصروف
      // (تمرير). تُبرَّأ عند خصمها من توريد المندوب. تُميَّز عن DELIVERY_FEE (مصروف حقيقيّ حين
      // تتحمّلها المكتبة) كي لا يختلط الالتزام بالمصروف في التقارير.
      "DELIVERY_FEE_HELD",
      "DELIVERY_WRITEOFF",
      "EXCHANGE_DEPOSIT",
      "EXCHANGE_WITHDRAW",
      "EXCHANGE_FX_BUY",
      "EXCHANGE_SETTLE",
      "EXCHANGE_FEE",
      "EXCHANGE_FX_DIFF",
      "GIFT_OUT",
      "SHIFT_FLOAT_OUT",
      "TREASURY_FUNDING",
      "DIGITAL_WALLET_DEPOSIT",
      "DIGITAL_WALLET_WITHDRAWAL",
      "DIGITAL_WALLET_CONSUMPTION",
      "DIGITAL_WALLET_REVERSAL",
      "DIGITAL_WALLET_ADJUSTMENT",
      "DIGITAL_WRITEOFF",
    ]).notNull(),
    /** Immutable evidence of the explicit P2 posting decision (null for legacy/unmapped rows). */
    postingProfile: varchar("postingProfile", { length: 64 }),
    postingIntentJson: json("postingIntentJson"),
    postingIntentHash: char("postingIntentHash", { length: 64 }),
    /** Exact SHADOW/ACTIVE cycle that owned this persisted posting evidence. */
    postingCycleId: varchar("postingCycleId", { length: 36 }),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    invoiceId: bigint("invoiceId", { mode: "number" }).references(
      () => invoices.id,
    ),
    // F1 (تدقيق ٢/٧): أُضيف FK ⇒ purchaseOrderId يشير لأمر شراء موجود (تكامل مرجعيّ). الهجرة 0040.
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" }).references(
      () => purchaseOrders.id,
    ),
    /**
     * تصنيف التزام أمر الشراء المستقل عن وضع الدفتر المزدوج. NULL = قيد تاريخي/AP؛
     * CASH_CLEARING يمنع خلط تسوية الشراء النقدي بذمة المورد حتى في وضع OFF.
     */
    purchaseLiabilityAccount: mysqlEnum("purchaseLiabilityAccount", [
      "AP",
      "CASH_CLEARING",
    ]),
    receiptId: bigint("receiptId", { mode: "number" }).references(
      () => receipts.id,
    ),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
    ),
    supplierId: bigint("supplierId", { mode: "number" }).references(
      () => suppliers.id,
    ),
    // delivery-cod: طرف جهة التوصيل لقيود العهدة DELIVERY_* — نظير customerId/supplierId.
    // يبقى بلا .references (طرف التوصيل قد يكون عميلاً أو مندوباً خارجياً — لا جدول أمّ وحيد). يُمكّن مطابقة العهدة بـGROUP BY.
    deliveryPartyId: bigint("deliveryPartyId", { mode: "number" }),
    // exchange-house: طرف الصيرفة لقيود EXCHANGE_*. F1 (تدقيق ٢/٧): أُضيف FK ⇒ يشير لصيرفة موجودة. الهجرة 0040.
    exchangeHouseId: bigint("exchangeHouseId", { mode: "number" }).references(
      () => exchangeHouses.id,
    ),
    // digital-cards: طرف المحفظة الرقمية لقيود DIGITAL_WALLET_*.
    digitalWalletId: bigint("digitalWalletId", { mode: "number" }),
    revenue: decimal("revenue", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    cost: decimal("cost", { precision: 15, scale: 2 }).default("0").notNull(),
    profit: decimal("profit", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    entryDate: date("entryDate").notNull(),
    notes: text("notes"),
    // حارس بنيوي ضدّ التكرار: مثل «SALE:<invoiceId>» ⇒ قيد SALE واحد لكل فاتورة على مستوى القاعدة.
    // UNIQUE يسمح بـNULL متعدّد، فالقيود التي تتكرّر مشروعاً (دفعات/مرتجعات) تتركه NULL.
    dedupeKey: varchar("dedupeKey", { length: 80 }).unique("uq_entry_dedupe"),
    // منفّذ القيد ولقطة اسمه؛ تُملآن حالياً في مرتجعات البيع لتمييز منفّذ المرتجع عن البائع.
    createdBy: int("createdBy").references(() => users.id, {
      onDelete: "set null",
    }),
    createdByNameSnapshot: varchar("createdByNameSnapshot", { length: 255 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    // ملاحظة: الفهارس المفردة الخمسة (type/supplier/customer/branch/exchange) حُذفت في 0440 كبادئات مكرّرة من الفهارس المركّبة بالتاريخ أدناه.
    postingCycleIdx: index("idx_entry_posting_cycle").on(table.postingCycleId),
    invoiceIdx: index("idx_entry_invoice").on(table.invoiceId),
    dateIdx: index("idx_entry_date").on(table.entryDate),
    deliveryPartyIdx: index("idx_entry_delivery_party").on(
      table.deliveryPartyId,
    ),
    // exchange-house: كشف حساب الصيرفة + تقارير العمولة/فرق الصرف لكل صيرفة بالتاريخ.
    exchangeDateIdx: index("idx_entry_exchange_date").on(
      table.exchangeHouseId,
      table.entryDate,
    ),
    // S1 (٢٩/٦/٢٦): شريان GL/P&L — (فرع+نوع+تاريخ)؛ وكشوف حساب العميل/المورّد بالتاريخ. هجرة 0031.
    branchTypeDateIdx: index("idx_entry_branch_type_date").on(
      table.branchId,
      table.entryType,
      table.entryDate,
    ),
    customerDateIdx: index("idx_entry_customer_date").on(
      table.customerId,
      table.entryDate,
    ),
    supplierDateIdx: index("idx_entry_supplier_date").on(
      table.supplierId,
      table.entryDate,
    ),
    // commissions (٦/٧/٢٦): كنسة محرّك العمولات الشهرية شركةً كاملةً — entryType IN (SALE,RETURN)
    // بنطاق شهر على entryDate بلا فرع ⇒ idx_entry_branch_type_date (يبدأ بالفرع) لا يخدمها. هجرة 0051.
    typeDateIdx: index("idx_entry_type_date").on(
      table.entryType,
      table.entryDate,
    ),
    // digital-cards: كشف حساب المحفظة الرقمية بالتاريخ.
    digitalWalletDateIdx: index("idx_entry_digital_wallet_date").on(
      table.digitalWalletId,
      table.entryDate,
    ),
  }),
);

export type AccountingEntry = typeof accountingEntries.$inferSelect;

export type InsertAccountingEntry = typeof accountingEntries.$inferInsert;

/* ============================ المصروفات اليومية ============================ */

/**
 * مصروف نقدي يومي (إيجار/فواتير/مرتبات/مواصلات…). يُولّد:
 *  - receipt (direction=OUT) ⇒ يُخصم من صندوق الوردية إن كانت مفتوحة.
 *  - PAYMENT_OUT entry في الدفتر المحاسبي.
 * الإلغاء مسموح فقط ما دامت الوردية المرتبطة مفتوحة (أو بلا وردية).
 */
export const expenses = mysqlTable(
  "expenses",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    shiftId: bigint("shiftId", { mode: "number" }).references(() => shifts.id),
    expenseDate: date("expenseDate").notNull(),
    category: mysqlEnum("expenseCategory", [
      "RENT",
      "UTILITIES",
      "SUPPLIES",
      "SALARY",
      "TRANSPORT",
      "MAINTENANCE",
      "MARKETING",
      "OTHER",
    ])
      .default("OTHER")
      .notNull(),
    /**
     * الفئة المُدارة (هجرة 0203) — التصنيف التشغيليّ الذي يختاره المستخدم. الدلو أعلاه يبقى
     * مصدر الحقيقة المحاسبيّ ويُشتقّ من `expenseCategories.bucket` عند الكتابة، فلا ينحرفان.
     * NULL ممكنٌ للسجلّات التاريخية التي لم تُردَم (لا شيء يتعطّل بغيابها).
     */
    expenseCategoryId: bigint("expenseCategoryId", { mode: "number" }),
    // 0018: DB-level CHECK (amount >= 0) أُضيف في migration 0018.
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    paymentMethod: mysqlEnum("expensePaymentMethod", [
      "CASH",
      "CARD",
      "CHECK",
      "TRANSFER",
      "WALLET",
      "ACCRUAL",
    ])
      .default("CASH")
      .notNull(),
    // cash-treasury-mode: مرآة receipts.cashBucket — DRAWER=درج كاشير، TREASURY=خزينة إدارية.
    cashBucket: mysqlEnum("expenseCashBucket", ["DRAWER", "TREASURY"]),
    // production-slice + 0454: مصدر الصرف — CASH=نقدي، STOCK=صرف مخزني بالكلفة، ACCRUAL=استحقاق، DIGITAL=بطاقة/اشتراك رقمي بالكلفة بلا حركة نقدية.
    source: mysqlEnum("expenseSource", ["CASH", "STOCK", "ACCRUAL", "DIGITAL"])
      .default("CASH")
      .notNull(),
    // مع source=STOCK/DIGITAL: INTERNAL_USE=نثرية داخلية (مصروف)، WASTAGE=تلف (خسارة). NULL لـCASH.
    stockReason: mysqlEnum("expenseStockReason", ["INTERNAL_USE", "WASTAGE"]),
    digitalIntentId: bigint("digitalIntentId", { mode: "number" }),
    description: text("description"),
    referenceNumber: varchar("referenceNumber", { length: 100 }),
    // v3-add-screens: جهة الصرف + مركز التكلفة + علم متكرّر + دورية التكرار.
    payee: varchar("payee", { length: 200 }),
    costCenter: varchar("costCenter", { length: 80 }),
    isRecurring: boolean("isRecurring").default(false),
    recurringFrequency: mysqlEnum("recurringFrequency", [
      "DAILY",
      "WEEKLY",
      "MONTHLY",
      "QUARTERLY",
      "YEARLY",
    ]),
    receiptId: bigint("receiptId", { mode: "number" }).references(
      () => receipts.id,
    ),
    // دورة المصروف المالي: الكبير/غير النثري يُنشأ بلا أثر ثم يفعّله اعتماد المالك.
    // ACTIVE وحدها تعني أن الإيصال والقيد ومصدر الدفع نُفّذت فعلاً.
    status: mysqlEnum("expenseStatus", [
      "PENDING_APPROVAL",
      "ACTIVE",
      "REJECTED",
      "CANCELLED",
    ])
      .default("ACTIVE")
      .notNull(),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    branchIdx: index("idx_expense_branch").on(table.branchId),
    dateIdx: index("idx_expense_date").on(table.expenseDate),
    branchStatusDateIdx: index("idx_expense_branch_status_date").on(
      table.branchId,
      table.status,
      table.expenseDate,
    ),
    categoryIdx: index("idx_expense_category").on(table.category),
    managedCategoryIdx: index("idx_expense_managed_category").on(
      table.expenseCategoryId,
    ),
    statusIdx: index("idx_expense_status").on(table.status),
    accrualMethodCheck: check(
      "chk_expense_accrual_method",
      sql`(
        (${table.source} = 'ACCRUAL' AND ${table.paymentMethod} = 'ACCRUAL') OR
        (${table.source} <> 'ACCRUAL' AND ${table.paymentMethod} <> 'ACCRUAL')
      )`,
    ),
  }),
);

export type Expense = typeof expenses.$inferSelect;

export type InsertExpense = typeof expenses.$inferInsert;

/* ==================== فئات المصروفات المُدارة (هجرة 0203) ====================
 * طبقةٌ تشغيلية فوق `expenses.expenseCategory` لا بديلٌ عنه: الـENUM يبقى **الدلو المحاسبيّ**
 * الذي يشتقّ منه `expenseRole()` حسابَ الدفتر وتطابقه استعلاماتُ إقفال الشهر نصّاً، بينما هذا
 * الجدول يمنح المالك تصنيفاً دقيقاً يديره بنفسه (وقود/أحبار/مولّدة…). كل فئة تُعلن دلوها،
 * والمصروف يكتب الاثنين معاً ⇒ صفر تغيير في الدفتر والتقارير والإقفال.
 * لا تُحذف فئة بل تُعطَّل، ولا يتغيّر دلوها بعد ارتباطها بمصروف (حفاظاً على أثر التدقيق).
 */
export const expenseCategories = mysqlTable(
  "expenseCategories",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 100 }).notNull().unique(),
    /** الدلو المحاسبيّ — نفس قائمة `expenses.expenseCategory` حرفياً. */
    bucket: mysqlEnum("expenseCategoryBucket", [
      "RENT",
      "UTILITIES",
      "SUPPLIES",
      "SALARY",
      "TRANSPORT",
      "MAINTENANCE",
      "MARKETING",
      "OTHER",
    ]).notNull(),
    description: varchar("description", { length: 300 }),
    isActive: boolean("isActive").default(true).notNull(),
    /**
     * فئة الدلو الاحتياطية: يُسنَد إليها أي طلبٍ قديم يحمل الدلو وحده (أندرويد/أوفلاين/استيراد)
     * فلا يبقى مصروفٌ بلا فئة مُدارة. تضبطها الهجرة ولا تُدار من الواجهة، وتُمنع من التعطيل.
     */
    isBucketDefault: boolean("isBucketDefault").default(false).notNull(),
    sortOrder: int("sortOrder").default(0).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    activeIdx: index("idx_expcat_active").on(table.isActive),
    bucketIdx: index("idx_expcat_bucket").on(
      table.bucket,
      table.isBucketDefault,
    ),
  }),
);

// اسمٌ بلاحقة Row عمداً: `ExpenseCategory` محجوزٌ في expenseService لاتّحاد الدلاء الثمانية
// (النوع المحاسبيّ)، وخلطهما في ملفٍ واحد يُنتج تصادماً صامتاً في القراءة قبل المترجم.
export type ExpenseCategoryRow = typeof expenseCategories.$inferSelect;

export type InsertExpenseCategoryRow = typeof expenseCategories.$inferInsert;

/* ============================ تحويل نقدي بين الفروع ============================
 * treasury-stage2 (٢١/٦): نقل نقد من خزينة فرع إلى خزينة فرع آخر بتدفّق ثنائي ذرّي.
 * الإرسال يَكتب receipt OUT في فرع المُرسل ، الاستلام يَكتب receipt IN في فرع المستلم ،
 * كلاهما بـcashBucket=TREASURY. القيد المحاسبي CASH_TRANSFER_OUT/IN (مجموعهما = 0 على
 * مستوى الشركة). الإلغاء قبل الاستلام: receipt تعويضي + قيد معاكس. لا إلغاء بعد الاستلام.
 */
export const cashTransfers = mysqlTable(
  "cashTransfers",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    transferNumber: varchar("transferNumber", { length: 50 })
      .notNull()
      .unique(), // CT-fromBranch-YYYYMMDD-NNNNN
    fromBranchId: bigint("fromBranchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    toBranchId: bigint("toBranchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(), // DB CHECK > 0 (migration manual)
    status: mysqlEnum("cashTransferStatus", [
      "IN_TRANSIT",
      "RECEIVED",
      "CANCELLED",
    ])
      .default("IN_TRANSIT")
      .notNull(),
    sentBy: int("sentBy")
      .notNull()
      .references(() => users.id),
    receivedBy: int("receivedBy").references(() => users.id),
    cancelledBy: int("cancelledBy").references(() => users.id),
    sentAt: timestamp("sentAt").defaultNow().notNull(),
    receivedAt: timestamp("receivedAt"),
    cancelledAt: timestamp("cancelledAt"),
    sentReceiptId: bigint("sentReceiptId", { mode: "number" }).references(
      () => receipts.id,
    ),
    receivedReceiptId: bigint("receivedReceiptId", {
      mode: "number",
    }).references(() => receipts.id),
    reversalReceiptId: bigint("reversalReceiptId", {
      mode: "number",
    }).references(() => receipts.id),
    notes: text("notes"),
    cancellationReason: text("cancellationReason"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    fromIdx: index("idx_xfer_from").on(table.fromBranchId, table.status),
    toIdx: index("idx_xfer_to").on(table.toBranchId, table.status),
    statusIdx: index("idx_xfer_status").on(table.status),
    sentAtIdx: index("idx_xfer_sent_at").on(table.sentAt),
  }),
);

export type CashTransfer = typeof cashTransfers.$inferSelect;

export type InsertCashTransfer = typeof cashTransfers.$inferInsert;

/* ============================ الأصول الثابتة (Fixed Assets) ============================
 * سجلّ أصول ثابتة + عهدة على الموظف + إهلاك (قسط ثابت/متناقص يُحسب عند القراءة) + صيانة + مستندات.
 * كل المبالغ decimal(15,2). الإهلاك لا يُخزَّن (يتغيّر بمرور الزمن) — يُحسب في assetsService. */

export const fixedAssets = mysqlTable(
  "fixedAssets",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /** رمز الأصل المعروض (AST-1001). يُولَّد تسلسلياً في الخدمة. */
    code: varchar("code", { length: 30 }).notNull().unique(),
    name: varchar("name", { length: 255 }).notNull(),
    category: mysqlEnum("assetCategory", [
      "computers",
      "display",
      "furniture",
      "vehicles",
      "printing",
      "devices",
      "land",
      "buildings",
    ]).notNull(),
    brand: varchar("brand", { length: 120 }),
    serial: varchar("serial", { length: 120 }),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    location: varchar("location", { length: 255 }),

    /** الموظف صاحب العهدة الحالية (NULL = أصل عام/غير مُسلَّم). */
    custodianId: bigint("custodianId", { mode: "number" }).references(
      () => employees.id,
    ),
    supplierId: bigint("supplierId", { mode: "number" }).references(
      () => suppliers.id,
    ),

    purchaseDate: date("purchaseDate", { mode: "string" }).notNull(),
    purchaseValue: decimal("purchaseValue", {
      precision: 15,
      scale: 2,
    }).notNull(),
    salvageValue: decimal("salvageValue", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    /** العمر الإنتاجي بالسنوات. */
    usefulLifeYears: int("usefulLifeYears").notNull(),
    /** sl = القسط الثابت، db = القسط المتناقص المضاعف. */
    depreciationMethod: mysqlEnum("depreciationMethod", ["sl", "db"])
      .default("sl")
      .notNull(),
    /** FI-02: الإهلاك المتراكم المُرحَّل للدفتر — يَتتبّع computeDepreciation عبر الترحيل الشهري؛
     *  الميزانية تَقرأ NBV = purchaseValue − هذا العمود. */
    accumulatedDepreciation: decimal("accumulatedDepreciation", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    /** إهلاك سابق للنظام للأصول الافتتاحية (IAS 16) — يُثبت في القيد الافتتاحي ويبقى ثابتاً كمرجع تاريخي. */
    openingDepreciation: decimal("openingDepreciation", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),

    condition: varchar("condition", { length: 60 }),
    warrantyEnd: date("warrantyEnd", { mode: "string" }),

    status: mysqlEnum("assetStatus", [
      "active", // بالخدمة
      "maintenance", // في الصيانة
      "retired", // خارج الخدمة (بانتظار قرار)
      "disposed", // مُستبعَد (بيع/خردة)
    ])
      .default("active")
      .notNull(),

    /** الإخراج/الاستبعاد. */
    disposalDate: date("disposalDate", { mode: "string" }),
    disposalValue: decimal("disposalValue", { precision: 15, scale: 2 }),
    disposalReason: varchar("disposalReason", { length: 255 }),

    /** ربط اختياري بجهاز بصمة (kioskDevices) في وحدة الموارد البشرية. */
    linkedDeviceId: bigint("linkedDeviceId", { mode: "number" }).references(
      () => kioskDevices.id,
    ),

    /** Stable idempotency identity for the acquisition command. */
    clientRequestId: varchar("clientRequestId", { length: 64 }),
    /** SHA-256 of the canonical acquisition request; detects key reuse. */
    requestPayloadHash: char("requestPayloadHash", { length: 64 }),
    recognitionStatus: mysqlEnum("recognitionStatus", [
      "ACTIVE",
      "CORRECTION_PENDING",
      "CORRECTED",
    ])
      .default("ACTIVE")
      .notNull(),

    isActive: boolean("isActive").default(true),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    codeIdx: index("idx_asset_code").on(t.code),
    statusIdx: index("idx_asset_status").on(t.status),
    custodianIdx: index("idx_asset_custodian").on(t.custodianId),
    branchIdx: index("idx_asset_branch").on(t.branchId),
    categoryIdx: index("idx_asset_category").on(t.category),
    clientRequestUq: unique("uq_asset_client_req").on(t.clientRequestId),
  }),
);

export type FixedAsset = typeof fixedAssets.$inferSelect;

export type InsertFixedAsset = typeof fixedAssets.$inferInsert;

/* سلسلة العهدة — كل صفّ فترة عهدة لموظف (toDate=NULL ⇒ العهدة الجارية). */
export const assetCustodyLog = mysqlTable(
  "assetCustodyLog",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    assetId: bigint("assetId", { mode: "number" })
      .notNull()
      .references(() => fixedAssets.id),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    fromDate: date("fromDate", { mode: "string" }).notNull(),
    /** NULL = العهدة الحالية (لم تُعَد بعد). */
    toDate: date("toDate", { mode: "string" }),
    note: text("note"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    assetIdx: index("idx_custody_asset").on(t.assetId),
    employeeIdx: index("idx_custody_employee").on(t.employeeId),
  }),
);

export type AssetCustody = typeof assetCustodyLog.$inferSelect;

export type InsertAssetCustody = typeof assetCustodyLog.$inferInsert;

/* سجلّ الصيانة لكل أصل + تكلفتها. */
export const assetMaintenance = mysqlTable(
  "assetMaintenance",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    assetId: bigint("assetId", { mode: "number" })
      .notNull()
      .references(() => fixedAssets.id),
    maintDate: date("maintDate", { mode: "string" }).notNull(),
    type: varchar("type", { length: 255 }).notNull(),
    vendor: varchar("vendor", { length: 255 }),
    vendorSupplierId: bigint("vendorSupplierId", { mode: "number" }),
    cost: decimal("cost", { precision: 15, scale: 2 }).default("0").notNull(),
    evidenceReference: varchar("evidenceReference", { length: 191 }),
    financialStatus: mysqlEnum("financialStatus", [
      "ACTIVE",
      "CORRECTION_PENDING",
      "CORRECTED",
    ])
      .default("ACTIVE")
      .notNull(),
    clientRequestId: varchar("clientRequestId", { length: 64 }),
    requestPayloadHash: char("requestPayloadHash", { length: 64 }),
    note: text("note"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    assetIdx: index("idx_maint_asset").on(t.assetId),
    dateIdx: index("idx_maint_date").on(t.maintDate),
    supplierIdx: index("idx_maint_supplier").on(t.vendorSupplierId),
    financialStatusIdx: index("idx_maint_fin_status").on(t.financialStatus),
    clientRequestUq: unique("uq_maint_client_req").on(t.clientRequestId),
    vendorSupplierFk: foreignKey({
      columns: [t.vendorSupplierId],
      foreignColumns: [suppliers.id],
      name: "fk_maint_vendor_supplier",
    }).onDelete("no action"),
  }),
);

export type AssetMaintenance = typeof assetMaintenance.$inferSelect;

export type InsertAssetMaintenance = typeof assetMaintenance.$inferInsert;

/**
 * Current projection of every governed expense/fixed-asset obligation.
 * Money-bearing history lives in accrualObligationEvents.
 */
export const accrualObligations = mysqlTable(
  "accrualObligations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    kind: mysqlEnum("kind", [
      "PURCHASE_SHIPPING",
      "ASSET_MAINTENANCE",
      "ASSET_ACQUISITION_CASH",
      "ASSET_ACQUISITION_SUPPLIER",
    ]).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    expenseId: bigint("expenseId", { mode: "number" }),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" }),
    assetId: bigint("assetId", { mode: "number" }),
    maintenanceId: bigint("maintenanceId", { mode: "number" }),
    sourceKey: varchar("sourceKey", { length: 191 }).notNull(),
    recognizedAmount: decimal("recognizedAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    status: mysqlEnum("status", [
      "ACCRUED_UNPAID",
      "PAYMENT_PENDING",
      "PAYABLE_UNSETTLED",
      "PAID",
      "CORRECTION_PENDING",
      "REFUND_PENDING",
      "REFUNDED",
      "RECOGNITION_REVERSED",
    ]).notNull(),
    beneficiaryType: mysqlEnum("beneficiaryType", [
      "SUPPLIER",
      "OTHER",
    ]).notNull(),
    beneficiarySupplierId: bigint("beneficiarySupplierId", {
      mode: "number",
    }),
    beneficiaryName: varchar("beneficiaryName", { length: 200 }),
    /** Source-document reference, never a later payment reference. */
    evidenceReference: varchar("evidenceReference", { length: 191 }).notNull(),
    plannedPaymentMethod: mysqlEnum("plannedPaymentMethod", [
      "CASH",
      "CARD",
      "CHECK",
      "TRANSFER",
      "WALLET",
    ]),
    clientRequestId: varchar("clientRequestId", { length: 64 }).notNull(),
    sourceHash: char("sourceHash", { length: 64 }).notNull(),
    recognizedBy: int("recognizedBy").notNull(),
    recognizedAt: timestamp("recognizedAt").notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    sourceKeyUq: unique("uq_accrual_obligation_source").on(t.sourceKey),
    clientRequestUq: unique("uq_accrual_obligation_request").on(
      t.clientRequestId,
    ),
    branchStatusIdx: index("idx_accrual_obligation_branch_status").on(
      t.branchId,
      t.status,
    ),
    kindStatusIdx: index("idx_accrual_obligation_kind_status").on(
      t.kind,
      t.status,
    ),
    expenseIdx: index("idx_accrual_obligation_expense").on(t.expenseId),
    purchaseOrderIdx: index("idx_accrual_obligation_purchase").on(
      t.purchaseOrderId,
    ),
    assetIdx: index("idx_accrual_obligation_asset").on(t.assetId),
    maintenanceIdx: index("idx_accrual_obligation_maintenance").on(
      t.maintenanceId,
    ),
    branchFk: foreignKey({
      columns: [t.branchId],
      foreignColumns: [branches.id],
      name: "fk_acc_ob_branch",
    }).onDelete("no action"),
    expenseFk: foreignKey({
      columns: [t.expenseId],
      foreignColumns: [expenses.id],
      name: "fk_acc_ob_expense",
    }).onDelete("no action"),
    purchaseFk: foreignKey({
      columns: [t.purchaseOrderId],
      foreignColumns: [purchaseOrders.id],
      name: "fk_acc_ob_purchase",
    }).onDelete("no action"),
    assetFk: foreignKey({
      columns: [t.assetId],
      foreignColumns: [fixedAssets.id],
      name: "fk_acc_ob_asset",
    }).onDelete("no action"),
    maintenanceFk: foreignKey({
      columns: [t.maintenanceId],
      foreignColumns: [assetMaintenance.id],
      name: "fk_acc_ob_maint",
    }).onDelete("no action"),
    supplierFk: foreignKey({
      columns: [t.beneficiarySupplierId],
      foreignColumns: [suppliers.id],
      name: "fk_acc_ob_supplier",
    }).onDelete("no action"),
    recognizedByFk: foreignKey({
      columns: [t.recognizedBy],
      foreignColumns: [users.id],
      name: "fk_acc_ob_actor",
    }).onDelete("no action"),
    amountCheck: check(
      "chk_accrual_obligation_positive",
      sql`${t.recognizedAmount} > 0`,
    ),
    evidenceCheck: check(
      "chk_accrual_obligation_evidence",
      sql`CHAR_LENGTH(TRIM(${t.evidenceReference})) > 0`,
    ),
    beneficiaryCheck: check(
      "chk_accrual_obligation_beneficiary",
      sql`(
        (${t.beneficiaryType} = 'SUPPLIER' AND ${t.beneficiarySupplierId} IS NOT NULL) OR
        (${t.beneficiaryType} = 'OTHER' AND ${t.beneficiarySupplierId} IS NULL AND CHAR_LENGTH(TRIM(${t.beneficiaryName})) > 0)
      )`,
    ),
    supplierKindCheck: check(
      "chk_accrual_obligation_supplier_kind",
      sql`${t.kind} <> 'ASSET_ACQUISITION_SUPPLIER' OR ${t.beneficiaryType} = 'SUPPLIER'`,
    ),
    sourceShapeCheck: check(
      "chk_accrual_obligation_source_shape",
      sql`(
        (${t.kind} = 'PURCHASE_SHIPPING' AND ${t.expenseId} IS NOT NULL AND ${t.purchaseOrderId} IS NOT NULL AND ${t.assetId} IS NULL AND ${t.maintenanceId} IS NULL) OR
        (${t.kind} = 'ASSET_MAINTENANCE' AND ${t.expenseId} IS NOT NULL AND ${t.purchaseOrderId} IS NULL AND ${t.assetId} IS NOT NULL AND ${t.maintenanceId} IS NOT NULL) OR
        (${t.kind} IN ('ASSET_ACQUISITION_CASH','ASSET_ACQUISITION_SUPPLIER') AND ${t.expenseId} IS NULL AND ${t.purchaseOrderId} IS NULL AND ${t.assetId} IS NOT NULL AND ${t.maintenanceId} IS NULL)
      )`,
    ),
  }),
);

export type AccrualObligation = typeof accrualObligations.$inferSelect;

export type InsertAccrualObligation = typeof accrualObligations.$inferInsert;

/** Append-only monetary and audit history for an accrual obligation. */
export const accrualObligationEvents = mysqlTable(
  "accrualObligationEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    obligationId: bigint("obligationId", { mode: "number" }).notNull(),
    eventType: mysqlEnum("eventType", [
      "RECOGNIZED",
      "PAYMENT_REQUESTED",
      "PAYMENT_REJECTED",
      "PAYMENT_SETTLED",
      "CORRECTION_REQUESTED",
      "CORRECTION_REJECTED",
      "SETTLEMENT_REVERSED",
      "RECOGNITION_REVERSED",
    ]).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    receiptId: bigint("receiptId", { mode: "number" }),
    accountingEntryId: bigint("accountingEntryId", {
      mode: "number",
    }),
    evidenceReference: varchar("evidenceReference", { length: 191 }),
    actorId: int("actorId").notNull(),
    reviewerId: int("reviewerId"),
    dedupeKey: varchar("dedupeKey", { length: 191 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    dedupeKeyUq: unique("uq_accrual_event_dedupe").on(t.dedupeKey),
    entryUq: unique("uq_accrual_event_entry").on(t.accountingEntryId),
    obligationTimeIdx: index("idx_accrual_event_obligation_time").on(
      t.obligationId,
      t.createdAt,
    ),
    receiptIdx: index("idx_accrual_event_receipt").on(t.receiptId),
    obligationFk: foreignKey({
      columns: [t.obligationId],
      foreignColumns: [accrualObligations.id],
      name: "fk_acc_evt_obligation",
    }).onDelete("no action"),
    receiptFk: foreignKey({
      columns: [t.receiptId],
      foreignColumns: [receipts.id],
      name: "fk_acc_evt_receipt",
    }).onDelete("no action"),
    entryFk: foreignKey({
      columns: [t.accountingEntryId],
      foreignColumns: [accountingEntries.id],
      name: "fk_acc_evt_entry",
    }).onDelete("no action"),
    actorFk: foreignKey({
      columns: [t.actorId],
      foreignColumns: [users.id],
      name: "fk_acc_evt_actor",
    }).onDelete("no action"),
    reviewerFk: foreignKey({
      columns: [t.reviewerId],
      foreignColumns: [users.id],
      name: "fk_acc_evt_reviewer",
    }).onDelete("no action"),
    amountCheck: check(
      "chk_accrual_event_positive_amount",
      sql`${t.amount} > 0`,
    ),
    referenceShapeCheck: check(
      "chk_accrual_event_reference_shape",
      sql`(
        (${t.eventType} IN ('RECOGNIZED','RECOGNITION_REVERSED') AND ${t.accountingEntryId} IS NOT NULL AND ${t.receiptId} IS NULL) OR
        (${t.eventType} IN ('PAYMENT_SETTLED','SETTLEMENT_REVERSED') AND ${t.accountingEntryId} IS NOT NULL AND ${t.receiptId} IS NOT NULL) OR
        (${t.eventType} IN ('PAYMENT_REQUESTED','PAYMENT_REJECTED') AND ${t.accountingEntryId} IS NULL AND ${t.receiptId} IS NOT NULL) OR
        (${t.eventType} IN ('CORRECTION_REQUESTED','CORRECTION_REJECTED') AND ${t.accountingEntryId} IS NULL AND ${t.receiptId} IS NULL)
      )`,
    ),
  }),
);

export type AccrualObligationEvent =
  typeof accrualObligationEvents.$inferSelect;

export type InsertAccrualObligationEvent =
  typeof accrualObligationEvents.$inferInsert;

/** Maker/checker request for correcting a recognized or settled obligation. */
export const accrualCorrectionRequests = mysqlTable(
  "accrualCorrectionRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    obligationId: bigint("obligationId", { mode: "number" }).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED"])
      .default("PENDING")
      .notNull(),
    previousObligationStatus: mysqlEnum("previousObligationStatus", [
      "ACCRUED_UNPAID",
      "PAYMENT_PENDING",
      "PAYABLE_UNSETTLED",
      "PAID",
      "CORRECTION_PENDING",
      "REFUND_PENDING",
      "REFUNDED",
      "RECOGNITION_REVERSED",
    ]).notNull(),
    reason: text("reason").notNull(),
    externalEvidenceReference: varchar("externalEvidenceReference", {
      length: 191,
    }).notNull(),
    attachmentUrl: mediumtext("attachmentUrl").notNull(),
    refundPaymentMethod: mysqlEnum("refundPaymentMethod", [
      "CASH",
      "CARD",
      "CHECK",
      "TRANSFER",
      "WALLET",
    ]),
    refundCashBucket: mysqlEnum("refundCashBucket", ["DRAWER", "TREASURY"]),
    refundReferenceNumber: varchar("refundReferenceNumber", { length: 100 }),
    refundCardLastFour: char("refundCardLastFour", { length: 4 }),
    refundRequestReceiptId: bigint("refundRequestReceiptId", {
      mode: "number",
    }),
    clientRequestId: varchar("clientRequestId", { length: 64 }).notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    requestedBy: int("requestedBy").notNull(),
    reviewedBy: int("reviewedBy"),
    rejectionReason: varchar("rejectionReason", { length: 255 }),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reviewedAt: timestamp("reviewedAt"),
  },
  (t) => ({
    clientRequestUq: unique("uq_accrual_correction_request").on(
      t.clientRequestId,
    ),
    obligationStatusIdx: index("idx_accrual_correction_obligation_status").on(
      t.obligationId,
      t.status,
    ),
    refundReceiptIdx: index("idx_accrual_correction_refund_receipt").on(
      t.refundRequestReceiptId,
    ),
    obligationFk: foreignKey({
      columns: [t.obligationId],
      foreignColumns: [accrualObligations.id],
      name: "fk_acc_corr_obligation",
    }).onDelete("no action"),
    refundReceiptFk: foreignKey({
      columns: [t.refundRequestReceiptId],
      foreignColumns: [receipts.id],
      name: "fk_acc_corr_refund_receipt",
    }).onDelete("no action"),
    requestedByFk: foreignKey({
      columns: [t.requestedBy],
      foreignColumns: [users.id],
      name: "fk_acc_corr_requested_by",
    }).onDelete("no action"),
    reviewedByFk: foreignKey({
      columns: [t.reviewedBy],
      foreignColumns: [users.id],
      name: "fk_acc_corr_reviewed_by",
    }).onDelete("no action"),
    evidenceCheck: check(
      "chk_accrual_correction_evidence",
      sql`CHAR_LENGTH(TRIM(${t.externalEvidenceReference})) > 0 AND CHAR_LENGTH(TRIM(${t.attachmentUrl})) > 0`,
    ),
    statusCheck: check(
      "chk_accrual_correction_status",
      sql`(
        (${t.status} = 'PENDING' AND ${t.reviewedBy} IS NULL AND ${t.reviewedAt} IS NULL AND ${t.rejectionReason} IS NULL) OR
        (${t.status} = 'APPROVED' AND ${t.reviewedBy} IS NOT NULL AND ${t.reviewedAt} IS NOT NULL AND ${t.rejectionReason} IS NULL) OR
        (${t.status} = 'REJECTED' AND ${t.reviewedBy} IS NOT NULL AND ${t.reviewedAt} IS NOT NULL AND CHAR_LENGTH(TRIM(${t.rejectionReason})) > 0)
      )`,
    ),
    // `chk_accrual_correction_maker_checker` أُسقط بالهجرة 0336؛ الخدمة وحدها
    // تسمح بالتطابق للمالك النشط.
    refundShapeCheck: check(
      "chk_accrual_correction_refund_shape",
      sql`(
        (${t.refundPaymentMethod} IS NULL AND ${t.refundCashBucket} IS NULL AND ${t.refundReferenceNumber} IS NULL AND ${t.refundCardLastFour} IS NULL AND ${t.refundRequestReceiptId} IS NULL) OR
        (${t.refundPaymentMethod} = 'CASH' AND ${t.refundCashBucket} IS NOT NULL AND ${t.refundReferenceNumber} IS NULL AND ${t.refundCardLastFour} IS NULL) OR
        (${t.refundPaymentMethod} = 'CARD' AND ${t.refundCashBucket} IS NULL AND ${t.refundCardLastFour} REGEXP '^[0-9]{4}$') OR
        (${t.refundPaymentMethod} IN ('CHECK','TRANSFER','WALLET') AND ${t.refundCashBucket} IS NULL AND CHAR_LENGTH(TRIM(${t.refundReferenceNumber})) > 0 AND ${t.refundCardLastFour} IS NULL)
      )`,
    ),
  }),
);

export type AccrualCorrectionRequest =
  typeof accrualCorrectionRequests.$inferSelect;

export type InsertAccrualCorrectionRequest =
  typeof accrualCorrectionRequests.$inferInsert;

/* مستندات الأصل (فاتورة شراء/كفالة/محضر استبعاد…) — مفتاح S3 اختياري. */
export const assetDocuments = mysqlTable(
  "assetDocuments",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    assetId: bigint("assetId", { mode: "number" })
      .notNull()
      .references(() => fixedAssets.id),
    title: varchar("title", { length: 255 }).notNull(),
    /** مفتاح S3 — مهمَل (لا بنية S3 في هذا النظام؛ يبقى للتوافق الخلفيّ). */
    fileKey: varchar("fileKey", { length: 512 }),
    /** المستند نفسه: صورة base64 مضغوطة (data URL) — نمط productImages/receipts.attachmentUrl. */
    dataUrl: mediumtext("dataUrl"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({ assetIdx: index("idx_doc_asset").on(t.assetId) }),
);

export type AssetDocument = typeof assetDocuments.$inferSelect;

export type InsertAssetDocument = typeof assetDocuments.$inferInsert;

/* ============================================================
 * المرحلة ٦: إقفال مالي + موافقات ائتمان + رولوفر سنوي
 * ============================================================ */

/** فترات مالية مُقفَلة — يمنع كتابة قيود تاريخية صامتاً.
 * المنطق: قيد بـentryDate ≤ cutoffDate من أحدث صفّ status=LOCKED ⇒ مرفوض.
 * مدير العمليات يضع cutoff عند الإقفال الشهري/السنوي. حذف صفّ = فتح الفترة. */
export const financialPeriods = mysqlTable(
  "financialPeriods",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    cutoffDate: date("cutoffDate", { mode: "string" }).notNull(),
    status: mysqlEnum("periodStatus", ["LOCKED", "ARCHIVED"])
      .default("LOCKED")
      .notNull(),
    notes: varchar("notes", { length: 255 }),
    lockedBy: int("lockedBy")
      .notNull()
      .references(() => users.id),
    lockedAt: timestamp("lockedAt").defaultNow().notNull(),
    /** Month-close identity. Legacy rows stay null until explicit owner bootstrap. */
    closeMonth: varchar("closeMonth", { length: 7 }),
    closeRevision: int("closeRevision"),
    predecessorPeriodId: bigint("predecessorPeriodId", {
      mode: "number",
    }),
  },
  (t) => ({
    cutoffIdx: index("idx_period_cutoff").on(t.cutoffDate),
    statusIdx: index("idx_period_status").on(t.status),
    closeRevisionUq: unique("uq_period_close_revision").on(
      t.closeMonth,
      t.closeRevision,
    ),
    predecessorFk: foreignKey({
      name: "fk_period_predecessor",
      columns: [t.predecessorPeriodId],
      foreignColumns: [t.id],
    }),
    closeIdentityCheck: check(
      "chk_period_close_identity",
      sql`(
        (${t.closeMonth} IS NULL AND ${t.closeRevision} IS NULL) OR
        (${t.closeMonth} REGEXP '^[0-9]{4}-(0[1-9]|1[0-2])$' AND ${t.closeRevision} > 0
          AND DATE_FORMAT(LAST_DAY(${t.cutoffDate}),'%Y-%m') = ${t.closeMonth})
      )`,
    ),
  }),
);

export type FinancialPeriod = typeof financialPeriods.$inferSelect;

export type InsertFinancialPeriod = typeof financialPeriods.$inferInsert;

/**
 * لقطاتُ تقييم المخزون عند إقفال الفترة (P1-#2، ٢٥/٨).
 *
 * أصل المخزون في الميزانية يُقرأ **حيّاً** (`SUM(quantity × costPrice)` + الحمل بالطريق) —
 * حركةٌ واحدة بعد إقفال الشهر تُغيّر ميزانيةَ الشهر المُقفَل بأثرٍ رجعيّ، فينحرف عن الأرباح
 * المُرحَّلة، ولا يبقى للميزانية المقفلة أصلٌ يُعاد إنتاجه.
 *
 * الحلّ: `readInventoryValuation` يُلتقط في نفس معاملة `approveMonthClose` (وأيضاً في
 * `yearEnd` لاتّساقٍ زمنيّ). صفٌّ لكل (فترة × نطاق) — «COMPANY» للشركة، أو `branchId` لفرعٍ
 * بعينه لاحقاً. الأعمدةُ الثلاثة `totalValue`/`stockValue`/`inTransitValue` تفتح تقاريرَ
 * ميزانيةٍ مرجعيّةً حسب التاريخ بلا إعادة حساب من مخزون اليوم.
 *
 * ⚠️ **غيرُ قابلٍ للتعديل** بعد الكتابة: أيّ تصحيحٍ يستلزم إلغاءَ إقفال الفترة (revision جديد)
 * ⇒ لقطةٌ جديدة تُنسَخ للفترة الجديدة. الصفّ يبقى للسجلّ التدقيقيّ.
 */
export const inventoryValuationSnapshots = mysqlTable(
  "inventoryValuationSnapshots",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /** الفترةُ المُقفَلة التي التُقطت اللقطةُ لها. NULL مسموحٌ للقطاتٍ ad-hoc خارج الإقفال (شريحة لاحقة). */
    periodLockId: bigint("periodLockId", { mode: "number" }).references(
      () => financialPeriods.id,
    ),
    /** تاريخُ الأصل الذي تُمثِّله اللقطة (نهاية الفترة عادةً). */
    cutoffDate: date("cutoffDate", { mode: "string" }).notNull(),
    /** لحظة الالتقاط الفعليّة (قد تختلف عن cutoffDate — الالتقاطُ في وقت الاعتماد). */
    capturedAt: timestamp("capturedAt").defaultNow().notNull(),
    /** المُعتمِد (هو الذي شغّل الالتقاط). */
    capturedBy: int("capturedBy")
      .notNull()
      .references(() => users.id),
    /** نطاقُ اللقطة: COMPANY = مجمَّع؛ BRANCH = مقيَّد بـbranchId. */
    scopeKey: mysqlEnum("scopeKey", ["COMPANY", "BRANCH"])
      .default("COMPANY")
      .notNull(),
    /** فرعٌ محدَّد للنطاق BRANCH؛ NULL للنطاق COMPANY. */
    branchId: bigint("branchId", { mode: "number" }).references(() => branches.id),
    /** إجمالي التقييم = المستقرّ + بالطريق. الرقمُ الذي يدخل الميزانية. */
    totalValue: decimal("totalValue", { precision: 15, scale: 2 }).notNull(),
    /** قيمة المستقرّ في `branchStock` وحدها. */
    stockValue: decimal("stockValue", { precision: 15, scale: 2 }).notNull(),
    /** قيمة الحمل بالطريق (سندات IN_TRANSIT بلقطة WAVG الحاليّة). */
    inTransitValue: decimal("inTransitValue", { precision: 15, scale: 2 }).notNull(),
    /**
     * تفصيلُ الفروع (JSON) — `[{branchId, value, inTransitValue?}]`. يُخزَّن نصّياً كي يبقى
     * قابلاً للتحقّق التاريخيّ حتى لو تغيّر تعريفُ الحقول لاحقاً.
     */
    branchesJson: text("branchesJson"),
  },
  (t) => ({
    // صفٌّ واحد لكل (فترة × نطاق) — إعادة الالتقاط تفشل بـER_DUP_ENTRY (revision جديد يعني
    // periodLockId جديد ⇒ صفٌّ منفصل حكماً، فلا تعارض).
    periodScopeUq: unique("uq_valuation_period_scope").on(
      t.periodLockId,
      t.scopeKey,
      t.branchId,
    ),
    cutoffIdx: index("idx_valuation_cutoff").on(t.cutoffDate),
    periodIdx: index("idx_valuation_period").on(t.periodLockId),
  }),
);

export type InventoryValuationSnapshot = typeof inventoryValuationSnapshots.$inferSelect;

/** موافقات ائتمان مُسبَقة — يُقيِّد creditApproved بـ(customer, maxAmount, expiresAt).
 * المنطق: المدير يُنشئ صفّاً بـ(customerId, maxAmount, expiresAt). الكاشير يمرّر approvalId
 * في sale؛ الخدمة تتحقّق: customer مطابق، unpaid ≤ maxAmount، now ≤ expiresAt، consumedAt IS NULL.
 * بعد الاستهلاك consumedAt + consumedByInvoiceId مُسجَّلان ⇒ لا تُستعمل ثانية. */
export const creditApprovals = mysqlTable(
  "creditApprovals",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id),
    // نطاق القرار المالي. الصفوف التاريخية قد تبقى null بعد الترحيل إن تعذّر استنتاج
    // فرعها، لكنها تُعامل فشلاً مغلقاً ولا تُستهلك. كل إنشاء جديد يفرض branchId خادمياً.
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    maxAmount: decimal("maxAmount", { precision: 15, scale: 2 }).notNull(),
    approvedBy: int("approvedBy")
      .notNull()
      .references(() => users.id),
    approvedAt: timestamp("approvedAt").defaultNow().notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
    consumedAt: timestamp("consumedAt"),
    consumedByInvoiceId: bigint("consumedByInvoiceId", {
      mode: "number",
    }).references(() => invoices.id),
    notes: varchar("notes", { length: 255 }),
  },
  (t) => ({
    customerExpiryIdx: index("idx_capp_customer").on(t.customerId, t.expiresAt),
    branchExpiryIdx: index("idx_capp_branch_expiry").on(
      t.branchId,
      t.expiresAt,
    ),
  }),
);

export type CreditApproval = typeof creditApprovals.$inferSelect;

export type InsertCreditApproval = typeof creditApprovals.$inferInsert;

/** لقطات إقفال سنوية — للأرشفة + رولوفر retained earnings.
 * يُربط بـAccountingEntry من نوع ADJUST يحمل rollover P&L → opening balance للسنة الجديدة. */
export const yearEndSnapshots = mysqlTable(
  "yearEndSnapshots",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    year: int("year").notNull(),
    scopeKey: varchar("scopeKey", { length: 32 }).default("COMPANY").notNull(),
    revision: int("revision").default(1).notNull(),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    supersedesSnapshotId: bigint("supersedesSnapshotId", {
      mode: "number",
    }),
    closedAt: timestamp("closedAt").defaultNow().notNull(),
    closedBy: int("closedBy")
      .notNull()
      .references(() => users.id),
    totalRevenue: decimal("totalRevenue", {
      precision: 15,
      scale: 2,
    }).notNull(),
    totalCogs: decimal("totalCogs", { precision: 15, scale: 2 }).notNull(),
    totalExpenses: decimal("totalExpenses", {
      precision: 15,
      scale: 2,
    }).notNull(),
    netProfit: decimal("netProfit", { precision: 15, scale: 2 }).notNull(),
    retainedEarningsEntryId: bigint("retainedEarningsEntryId", {
      mode: "number",
    }).references(() => accountingEntries.id),
    snapshotData: text("snapshotData"),
  },
  (t) => ({
    yearScopeRevisionUq: unique("uq_year_scope_revision").on(
      t.year,
      t.scopeKey,
      t.revision,
    ),
    supersedesFk: foreignKey({
      name: "fk_year_end_supersedes",
      columns: [t.supersedesSnapshotId],
      foreignColumns: [t.id],
    }),
    revisionCheck: check("chk_year_snapshot_revision", sql`${t.revision} > 0`),
  }),
);

export type YearEndSnapshot = typeof yearEndSnapshots.$inferSelect;

export type InsertYearEndSnapshot = typeof yearEndSnapshots.$inferInsert;

/* ============================ الصيرفة (الصرّاف / مكتب التحويل) — exchange-house (٣٠/٦) ============================
 * طرف مالي وسيط: نُودِع لديه نقداً، ونُسدّد عبره الموردين، ونحفظ رصيداً لنا — بمحفظتين (دينار + دولار).
 * اتفاقية الإشارة: موجب = الصيرفة مدينة لنا (أموالنا محفوظة لديها) — نظير deliveryParties (عهدة)،
 * **معاكسة عمداً** لاتفاقية suppliers (موجب = نحن مدينون). كل تغيير رصيد عبر adjustExchangeBalance* حصراً،
 * تحت قفل صفّ FOR UPDATE. محفظة الدولار تُقيَّم بمتوسط كلفة مرجّح (usdCostRate, WAVG) = أساس فرق الصرف المحقَّق.
 */
export const exchangeHouses = mysqlTable(
  "exchangeHouses",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    phone: varchar("phone", { length: 20 }),
    phone2: varchar("phone2", { length: 20 }),
    // محفظتان مستقلّتان (موجب = لنا عندها). تُحدَّثان ذرّياً تحت قفل صفّ FOR UPDATE.
    balanceIqd: decimal("balanceIqd", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    balanceUsd: decimal("balanceUsd", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // القيمة الدفترية الموقعة لرصيد الدولار بالدينار. هذا هو المصدر المحاسبي الدقيق؛
    // usdCostRate مشتق للعرض فقط لأن تخزينه بأربع منازل لا يكفي لإعادة بناء السنت الأخير.
    balanceUsdCarryingIqd: decimal("balanceUsdCarryingIqd", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    // متوسط كلفة الدينار للدولار الواحد (WAVG) — مشتق للعرض والتدقيق، لا مصدر للحركة الدفترية.
    usdCostRate: decimal("usdCostRate", { precision: 15, scale: 4 })
      .default("0")
      .notNull(),
    legacyCode: varchar("legacyCode", { length: 40 }),
    notes: text("notes"),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    nameIdx: index("idx_exchange_name").on(table.name),
    activeIdx: index("idx_exchange_active").on(table.isActive),
    legacyUq: unique("uq_exchange_legacy").on(table.legacyCode),
    usdCarryingSignCheck: check(
      "chk_exchange_usd_carrying_sign",
      sql`(
        (${table.balanceUsd} = 0 AND ${table.balanceUsdCarryingIqd} = 0)
        OR (${table.balanceUsd} > 0 AND ${table.balanceUsdCarryingIqd} > 0)
        OR (${table.balanceUsd} < 0 AND ${table.balanceUsdCarryingIqd} < 0)
      )`,
    ),
  }),
);

export type ExchangeHouse = typeof exchangeHouses.$inferSelect;

export type InsertExchangeHouse = typeof exchangeHouses.$inferInsert;

/** سجلّ عمليات الصيرفة (إيداع/سحب/شراء دولار/تسديد مورد/افتتاحي) — نظير cashTransfers/deliveryConsignments.
 *  مصدر تفصيل العملية ثنائية العملة وكشف الحساب؛ الرصيد الحقيقي في exchangeHouses، والقيد المحاسبي (IQD) في accountingEntries. */
export const exchangeTransactions = mysqlTable(
  "exchangeTransactions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    txnNumber: varchar("txnNumber", { length: 50 }).notNull().unique(), // EX-{branch}-{YYYYMMDD}-{seq}
    exchangeHouseId: bigint("exchangeHouseId", { mode: "number" })
      .notNull()
      .references(() => exchangeHouses.id),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    type: mysqlEnum("exchangeTxnType", [
      "DEPOSIT",
      "WITHDRAW",
      "FX_BUY",
      "SETTLE",
      "OPENING",
    ]).notNull(),
    currency: mysqlEnum("exchangeTxnCurrency", ["IQD", "USD"])
      .default("IQD")
      .notNull(),
    // مبلغ الدينار (إيداع/سحب/الدين المُسوّى) ومبلغ الدولار (شراء/تسديد بالدولار) — كلٌّ بعملته.
    iqdAmount: decimal("iqdAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    usdAmount: decimal("usdAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    exchangeRate: decimal("exchangeRate", { precision: 15, scale: 4 })
      .default("0")
      .notNull(),
    commission: decimal("commission", { precision: 15, scale: 2 })
      .default("0")
      .notNull(), // بعملة المحفظة
    commissionIqd: decimal("commissionIqd", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    fxDiff: decimal("fxDiff", { precision: 15, scale: 2 })
      .default("0")
      .notNull(), // مكسب(+)/خسارة(−) صرف محقَّق
    supplierId: bigint("supplierId", { mode: "number" }).references(
      () => suppliers.id,
    ),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" }).references(
      () => purchaseOrders.id,
    ),
    // مبلغ الدين الدولاري الذي أُطفئ، مستقل عن عملة محفظة الصيرفة (قد نسحب IQD وتصل USD للمورد).
    settledUsd: decimal("settledUsd", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    settledIqd: decimal("settledIqd", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // لقطة الرصيد بعد العملية (تدقيق + رصيد جارٍ في كشف الحساب).
    balanceIqdAfter: decimal("balanceIqdAfter", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    balanceUsdAfter: decimal("balanceUsdAfter", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    receiptId: bigint("receiptId", { mode: "number" }).references(
      () => receipts.id,
    ),
    // PENDING_APPROVAL: إيداع دولار مباشر بانتظار اعتماد مديرٍ ثانٍ (SOD) — لا يمسّ رصيد المحفظة حتى الاعتماد
    // (recomputeHouseFromLog يرشّح ACTIVE فيستثنيه). ACTIVE = نافذ، REVERSED = معكوس.
    status: mysqlEnum("exchangeTxnStatus", [
      "ACTIVE",
      "REVERSED",
      "PENDING_APPROVAL",
    ])
      .default("ACTIVE")
      .notNull(),
    executionSeq: bigint("executionSeq", { mode: "number" }),
    executedAt: timestamp("executedAt"),
    notes: text("notes"),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    numberIdx: index("idx_exchange_txn_number").on(table.txnNumber),
    houseIdx: index("idx_exchange_txn_house").on(
      table.exchangeHouseId,
      table.createdAt,
    ),
    supplierIdx: index("idx_exchange_txn_supplier").on(table.supplierId),
    purchaseOrderIdx: index("idx_exchange_txn_po").on(table.purchaseOrderId),
    typeIdx: index("idx_exchange_txn_type").on(table.type),
    custodyScopeIdx: index("idx_exchange_custody_scope").on(
      table.exchangeHouseId,
      table.branchId,
      table.status,
      table.currency,
      table.type,
      table.id,
    ),
  }),
);

export type ExchangeTransaction = typeof exchangeTransactions.$inferSelect;

export type InsertExchangeTransaction =
  typeof exchangeTransactions.$inferInsert;

/** سجلّ تذكيرات الذمم الآجلة (AR reminders) — كل صفّ = تذكير أُرسِل أو أُخطِّي.
 *  يُملأ حصراً بعد فعل المستخدم في شاشة `/ar-reminders` (لا cron، لا إرسال آلي).
 *  يمنع تكرار التذكير على نفس العميل خلال ٧ أيام (استعلام queue يستبعد من ذُكّر مؤخراً).
 *  snapshots اللحظية (المبلغ + أقدم فاتورة + أيام التأخّر + نص الرسالة) للتدقيق التاريخي. */
export const arReminders = mysqlTable(
  "arReminders",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    /** الرصيد الآجل الفعلي (إجمالي غير المسدّد عبر كل الفواتير >٧ أيام) وقت التذكير. */
    totalUnpaidSnapshot: decimal("totalUnpaidSnapshot", {
      precision: 15,
      scale: 2,
    }).notNull(),
    /** أقدم فاتورة غير مدفوعة (DATE، YYYY-MM-DD كنصّ). لحساب أيام التأخّر تاريخياً. */
    oldestInvoiceDate: date("oldestInvoiceDate", { mode: "string" }).notNull(),
    /** عدد أيام تأخّر أقدم فاتورة وقت التذكير (لَـmetadata، لا يُعاد حسابها). */
    daysOverdue: int("daysOverdue").notNull(),
    /** نصّ رسالة الواتساب المرسَلة (بعد sanitizeForWhatsApp) — snapshot للتدقيق. */
    messageBody: text("messageBody").notNull(),
    status: mysqlEnum("arReminderStatus", ["SENT", "SKIPPED"]).notNull(),
    /** سبب التخطّي (nullable — يُملأ فقط عند status='SKIPPED'، مثل «العميل وعد يوم الأحد»). */
    skipReason: varchar("skipReason", { length: 255 }),
    /** تاريخ وعد العميل بالدفع (اختياري، YYYY-MM-DD). حين مُلئ يوم التخطّي ⇒ العميل يُعاد
     *  إظهاره في القائمة يوم الوعد نفسه (يتخطّى تبريد ٧ أيام) بشارة «موعود اليوم»، حتى لو
     *  كان تذكيره الأخير ضمن نافذة التبريد الاعتيادية — يمكن أن يفوّت الموظفُ متابعة الوعد. */
    promisedDate: date("promisedDate", { mode: "string" }),
    /** وسيلة الإرسال: MANUAL (زر شاشة المتابعة القائمة، الوضع الوحيد قبل S4) أو API (قالب Meta
     *  معتمَد عبر Cloud API، S4/S5). NULL للسجلّات القديمة قبل هذه الهجرة (يدويّة فعلياً). */
    sentVia: mysqlEnum("sentVia", ["MANUAL", "API"]),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    // استعلام queue: «آخر تذكير على customerId في آخر ٧ أيام» + عزل فرع.
    customerCreatedIdx: index("idx_ar_reminders_customer_created").on(
      table.customerId,
      table.createdAt,
    ),
    branchCreatedIdx: index("idx_ar_reminders_branch_created").on(
      table.branchId,
      table.createdAt,
    ),
  }),
);

export type ArReminder = typeof arReminders.$inferSelect;

export type InsertArReminder = typeof arReminders.$inferInsert;

/**
 * شجرة الحسابات (Chart of Accounts) — أساس الدفتر المزدوج (P0، قرار المالك ٢٧/٧). جدولٌ **إضافيّ** لا
 * يمسّ أيّ دفترٍ قائم. كل حساب يحمل `systemRole` يربطه بالمفهوم القائم في النظام (ذمم العملاء↔customers،
 * المخزون↔branchStock، المبيعات↔إيراد قيود البيع…) — هذا الربط أساسُ محرّك القيود (P1) لاحقاً.
 * systemRole فريدٌ حين وُجد (حسابٌ واحد لكل دور نظاميّ)، وnull للحسابات التفصيلية الحرّة (تعدُّد NULL مسموح).
 */
export const accounts = mysqlTable(
  "accounts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    code: varchar("code", { length: 20 }).notNull(),
    name: varchar("name", { length: 120 }).notNull(),
    type: mysqlEnum("type", [
      "ASSET",
      "LIABILITY",
      "EQUITY",
      "REVENUE",
      "EXPENSE",
    ]).notNull(),
    parentId: bigint("parentId", { mode: "number" }),
    systemRole: varchar("systemRole", { length: 40 }),
    isActive: boolean("isActive").default(true).notNull(),
    sortOrder: int("sortOrder").default(0).notNull(),
    notes: varchar("notes", { length: 255 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    uqCode: unique("uq_account_code").on(t.code),
    uqSystemRole: unique("uq_account_system_role").on(t.systemRole),
    typeIdx: index("idx_account_type").on(t.type),
  }),
);

export type Account = typeof accounts.$inferSelect;

export type InsertAccount = typeof accounts.$inferInsert;

/**
 * إصدار دليل الامتثال النظامي. الحسابات التشغيلية تبقى في `accounts`، بينما هذا الإصدار
 * يثبت الدليل الذي اعتمده مراقب الحسابات مع مرجعه وتاريخ نفاذه وبصمة محتواه. `activeGuard`
 * حارس singleton: لا يمكن أن يوجد أكثر من إصدار نظامي نافذ في اللحظة نفسها.
 */
export const statutoryAccountingProfiles = mysqlTable(
  "statutoryAccountingProfiles",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    profileKey: varchar("profileKey", { length: 64 }).notNull(),
    version: int("version").notNull(),
    name: varchar("name", { length: 160 }).notNull(),
    authorityReference: varchar("authorityReference", { length: 255 }).notNull(),
    effectiveFrom: date("effectiveFrom", { mode: "string" }).notNull(),
    status: mysqlEnum("status", ["DRAFT", "ACTIVE", "RETIRED"])
      .default("DRAFT")
      .notNull(),
    activeGuard: varchar("activeGuard", { length: 16 }),
    contentHash: char("contentHash", { length: 64 }),
    accountantName: varchar("accountantName", { length: 150 }),
    approvalReference: varchar("approvalReference", { length: 255 }),
    approvedBy: int("approvedBy").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    keyVersionUq: unique("uq_stat_profile_key_version").on(
      t.profileKey,
      t.version,
    ),
    activeGuardUq: unique("uq_stat_profile_active_guard").on(t.activeGuard),
    activeStateCheck: check(
      "chk_stat_profile_active_state",
      sql`((${t.status} = 'ACTIVE' AND ${t.activeGuard} = 'ACTIVE') OR (${t.status} <> 'ACTIVE' AND ${t.activeGuard} IS NULL))`,
    ),
    statusIdx: index("idx_stat_profile_status").on(t.status),
  }),
);

export type StatutoryAccountingProfile =
  typeof statutoryAccountingProfiles.$inferSelect;

export type InsertStatutoryAccountingProfile =
  typeof statutoryAccountingProfiles.$inferInsert;

/** حساب نظامي ضمن إصدارٍ واحد؛ رموزه لا تُخلط برموز الدليل التشغيلي. */
export const statutoryAccounts = mysqlTable(
  "statutoryAccounts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    profileId: bigint("profileId", { mode: "number" })
      .notNull()
      .references(() => statutoryAccountingProfiles.id, { onDelete: "cascade" }),
    code: varchar("code", { length: 30 }).notNull(),
    name: varchar("name", { length: 160 }).notNull(),
    type: mysqlEnum("type", [
      "ASSET",
      "LIABILITY",
      "EQUITY",
      "REVENUE",
      "EXPENSE",
    ]).notNull(),
    normalBalance: mysqlEnum("normalBalance", ["DEBIT", "CREDIT"]).notNull(),
    parentId: bigint("parentId", { mode: "number" }),
    isPosting: boolean("isPosting").default(true).notNull(),
    sortOrder: int("sortOrder").default(0).notNull(),
    notes: varchar("notes", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    profileCodeUq: unique("uq_stat_account_profile_code").on(
      t.profileId,
      t.code,
    ),
    profileTypeIdx: index("idx_stat_account_profile_type").on(
      t.profileId,
      t.type,
      t.sortOrder,
    ),
    parentFk: foreignKey({
      name: "fk_stat_account_parent",
      columns: [t.parentId],
      foreignColumns: [t.id],
    }).onDelete("restrict"),
  }),
);

export type StatutoryAccount = typeof statutoryAccounts.$inferSelect;

export type InsertStatutoryAccount = typeof statutoryAccounts.$inferInsert;

/**
 * الخريطة المعتمدة بين حسابٍ تشغيلي وحسابٍ نظامي. الإصدار جزء من المفتاح عبر `profileId`؛
 * لذلك تعديل دليلٍ لاحق لا يعيد تصنيف تاريخ إصدارٍ سابق.
 */
export const statutoryAccountMappings = mysqlTable(
  "statutoryAccountMappings",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    profileId: bigint("profileId", { mode: "number" })
      .notNull(),
    internalAccountId: bigint("internalAccountId", { mode: "number" })
      .notNull(),
    statutoryAccountId: bigint("statutoryAccountId", { mode: "number" })
      .notNull(),
    rationale: varchar("rationale", { length: 500 }),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    internalUq: unique("uq_stat_mapping_internal").on(
      t.profileId,
      t.internalAccountId,
    ),
    statutoryIdx: index("idx_stat_mapping_statutory").on(
      t.profileId,
      t.statutoryAccountId,
    ),
    profileFk: foreignKey({
      name: "fk_stat_mapping_profile",
      columns: [t.profileId],
      foreignColumns: [statutoryAccountingProfiles.id],
    }).onDelete("cascade"),
    internalFk: foreignKey({
      name: "fk_stat_mapping_internal",
      columns: [t.internalAccountId],
      foreignColumns: [accounts.id],
    }).onDelete("restrict"),
    statutoryFk: foreignKey({
      name: "fk_stat_mapping_account",
      columns: [t.statutoryAccountId],
      foreignColumns: [statutoryAccounts.id],
    }).onDelete("restrict"),
  }),
);

export type StatutoryAccountMapping =
  typeof statutoryAccountMappings.$inferSelect;

export type InsertStatutoryAccountMapping =
  typeof statutoryAccountMappings.$inferInsert;

// ============================================================
// الدفتر المزدوج — P2 (هجرة 0172، خطة docs/double-entry-p2-plan-2026-08-11.md)
// جداولٌ **إضافيّة بحتة**: لا عمودٌ قائم يُعدَّل ولا سلوكُ قيدٍ حاليٍّ يتغيّر. الكتابة فيها محكومةٌ
// بعلَم `doubleEntrySettings.mode` وافتراضه `OFF` ⇒ النشر بصفر أثر (بوّابتا س١+س٢ في الخطة).
// ============================================================

/**
 * رأس القيد المزدوج — إمّا حدثٌ ماليّ في `accountingEntries`، أو لقطة افتتاح اصطناعية واحدة عند
 * بدء SHADOW. المصدر الاصطناعي لا يغيّر الدفتر المبسّط ولا يعيد كتابة التاريخ؛ وظيفته حمل أرصدة
 * القطع القديمة إلى اليومية كي لا يبدأ الدفتر المعتمد من صفر.
 *  - `status='POSTED'` ⇒ له أسطرٌ متوازنة في `journalLines`.
 *  - `status='UNMAPPED'` ⇒ **بلا أسطر**: نوعُ قيدٍ لم تُكتَب خريطته بعد. الفجوة تُسجَّل ولا تُفشِل
 *    عملية أعمال أبداً (س٣)، وعدّادها = بوّابة الانتقال إلى ACTIVE (س٧).
 *  - `ON DELETE CASCADE` إلزاميّ: `upsertOpeningEntry` يحذف قيوداً فعلاً ⇒ RESTRICT كان سيُفشل
 *    حذف رصيدٍ افتتاحيّ ويكسر عمليةً قائمة.
 */
export const journalEntries = mysqlTable(
  "journalEntries",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    entryId: bigint("entryId", { mode: "number" }).references(
      () => accountingEntries.id,
      {
        onDelete: "cascade",
      },
    ),
    sourceType: mysqlEnum("sourceType", ["ACCOUNTING_ENTRY", "SHADOW_OPENING"])
      .default("ACCOUNTING_ENTRY")
      .notNull(),
    /** مفتاح المصدر الاصطناعي؛ null لحدث accountingEntries، وفريدٌ للقطة الافتتاح. */
    sourceKey: varchar("sourceKey", { length: 120 }),
    /** القالب المحاسبي الموثّق الذي ولّد الأسطر؛ يبقى null للفجوة غير القابلة للترحيل. */
    postingProfile: varchar("postingProfile", { length: 64 }),
    /** يعزل دورات SHADOW المتعاقبة؛ لا يجوز أن تدخل يوميات دورة موقوفة في أرصدة الدورة الحالية. */
    cycleId: varchar("cycleId", { length: 36 }),
    entryDate: date("entryDate").notNull(),
    /**
     * Tier-3 #1 (٢٧/٨، هجرة 0272): FK صريحة إلى `branches.id` `ON DELETE RESTRICT`.
     * الحوكمة: سلسلة الاشتقاق `accountingEntries.branchId` (FK'd) → `journalEntries.branchId`
     * (كان بلا FK) → `journalLines.branchId` (كان بلا FK حتى Tier-2 #6). أُضيفت FK للطرفَين معاً
     * دفاعاً في العمق يمسك أيّ writeJournal بـbranchId خاطئ لحظة الإدراج.
     */
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
      { onDelete: "restrict" },
    ),
    status: mysqlEnum("status", ["POSTED", "UNMAPPED", "MEMO"])
      .default("POSTED")
      .notNull(),
    unmappedReason: varchar("unmappedReason", { length: 255 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    entryUq: unique("uq_journal_entry").on(t.entryId),
    sourceUq: unique("uq_journal_source_key").on(t.sourceKey),
    dateStatusIdx: index("idx_journal_date_status").on(t.entryDate, t.status),
    cycleDateIdx: index("idx_journal_cycle_date").on(t.cycleId, t.entryDate),
  }),
);

export type JournalEntry = typeof journalEntries.$inferSelect;

export type InsertJournalEntry = typeof journalEntries.$inferInsert;

/**
 * سطر القيد المزدوج: مدينٌ أو دائن (أحدهما صفر دائماً، والقيم غير سالبة — العكوس تُمرَّر كقيودٍ
 * عكسيّة صريحة، يفرضه `postingEngine.nonNeg`). `role` = `accounts.systemRole`؛ الوصل بشجرة
 * الحسابات وقت التقرير بـJOIN لا وقت الكتابة (يُجنّب بحثَ حسابٍ في مسار البيع الساخن).
 */
export const journalLines = mysqlTable(
  "journalLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    journalId: bigint("journalId", { mode: "number" })
      .notNull()
      .references(() => journalEntries.id, { onDelete: "cascade" }),
    role: varchar("role", { length: 40 }).notNull(),
    /**
     * Tier-2 #5 (٢٦/٨، هجرة 0270): FK صريحة إلى `accounts.id` — يُغني عن ربط soft-link
     * عبر `role`→`systemRole` (بلا FK، بلا حماية إعادة تسمية، ولا يدعم حساباً بلا systemRole).
     * Nullable ⇒ صفوف SHADOW قديمة تبقى صحيحة، والكاتب الجديد يملؤه دائماً.
     * `ON DELETE RESTRICT`: حسابٌ استُعمل في يوميّة لا يُحذَف (قرارٌ محاسبيّ).
     */
    accountId: bigint("accountId", { mode: "number" }).references(
      () => accounts.id,
      { onDelete: "restrict" },
    ),
    /**
     * Tier-2 #6 (٢٦/٨، هجرة 0271): بعدٌ تحليليّ على مستوى السطر — `branchId`.
     * `journalEntries.branchId` قائمٌ على مستوى الرأس، لكنّ قيداً واحداً قد يشمل حركاتٍ
     * من فروعٍ مختلفة (تحويلٌ بين فروع، تسويةٌ متعدّدة). البعد على السطر يُمكّن ميزان
     * مراجعةٍ بالفرع، وP&L أدقّ، وحصّةً لكل فرعٍ من مصروفٍ مشترك دون تفكيك الرأس.
     * Tier-3 #1 (٢٧/٨، هجرة 0272): FK حوكميّة إلى `branches.id` أُضيفت بالتنسيق مع
     * FK على `journalEntries.branchId` (كانتا بلا FK في وقت 0271 حتى نُنسّق البذر
     * في اختبارات الدفتر المزدوج). النمط الآن مطابقٌ لـ`accountingEntries.branchId`.
     */
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
      { onDelete: "restrict" },
    ),
    /**
     * Tier-3 #2 (٢٧/٨، هجرة 0273): أبعادُ الطرف على السطر — مرآةٌ لنمط `accountingEntries`
     * (customerId FK + supplierId FK + deliveryPartyId بلا FK). تُمكّن ميزان حساب العميل،
     * تحليل مصروف المورّد، وتعرّض عهدة المندوب دون مطابقةٍ يدويّة بالفواتير/الإيصالات.
     * كلها nullable — سطرٌ واحد يحمل بعداً واحداً في معظم الحالات (AR للعميل، AP للمورّد).
     */
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
      { onDelete: "restrict" },
    ),
    supplierId: bigint("supplierId", { mode: "number" }).references(
      () => suppliers.id,
      { onDelete: "restrict" },
    ),
    /** بلا FK — نظير `accountingEntries.deliveryPartyId`: قد يكون طرفٌ خارجيّ. */
    deliveryPartyId: bigint("deliveryPartyId", { mode: "number" }),
    /**
     * Tier-3 #4 (٢٧/٨، هجرة 0274): إكمالُ الأبعاد الثانويّة.
     * `exchangeHouseId` FK إلى exchangeHouses (RESTRICT) — لقيود EXCHANGE_*.
     * `digitalWalletId` بلا FK — مرآةٌ لـaccountingEntries: قد يكون خارجياً.
     */
    exchangeHouseId: bigint("exchangeHouseId", { mode: "number" }).references(
      () => exchangeHouses.id,
      { onDelete: "restrict" },
    ),
    digitalWalletId: bigint("digitalWalletId", { mode: "number" }),
    /** لقطة إصدار الامتثال والحساب النظامي وقت الترحيل؛ لا JOIN حي يعيد تصنيف التاريخ. */
    statutoryProfileId: bigint("statutoryProfileId", {
      mode: "number",
    }),
    statutoryAccountId: bigint("statutoryAccountId", {
      mode: "number",
    }),
    debit: decimal("debit", { precision: 15, scale: 2 }).default("0").notNull(),
    credit: decimal("credit", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
  },
  (t) => ({
    roleIdx: index("idx_journal_line_role").on(t.role),
    accountIdx: index("idx_journal_line_account").on(t.accountId),
    branchIdx: index("idx_journal_line_branch").on(t.branchId),
    customerIdx: index("idx_journal_line_customer").on(t.customerId),
    supplierIdx: index("idx_journal_line_supplier").on(t.supplierId),
    deliveryPartyIdx: index("idx_journal_line_delivery_party").on(t.deliveryPartyId),
    exchangeHouseIdx: index("idx_journal_line_exchange_house").on(t.exchangeHouseId),
    digitalWalletIdx: index("idx_journal_line_digital_wallet").on(t.digitalWalletId),
    statutoryIdx: index("idx_journal_line_statutory").on(
      t.statutoryProfileId,
      t.statutoryAccountId,
    ),
    statutoryProfileFk: foreignKey({
      name: "fk_journal_line_stat_profile",
      columns: [t.statutoryProfileId],
      foreignColumns: [statutoryAccountingProfiles.id],
    }).onDelete("restrict"),
    statutoryAccountFk: foreignKey({
      name: "fk_journal_line_stat_account",
      columns: [t.statutoryAccountId],
      foreignColumns: [statutoryAccounts.id],
    }).onDelete("restrict"),
  }),
);

export type JournalLineRow = typeof journalLines.$inferSelect;

export type InsertJournalLineRow = typeof journalLines.$inferInsert;

/**
 * علَم أوضاع الدفتر المزدوج (صفٌّ مفرد، نمط `taxSettings`):
 *  - `OFF` (الافتراض) — لا كتابة إطلاقاً. صفر أثرٍ على الإنتاج.
 *  - `SHADOW` — كتابةٌ موازيةٌ للمطابقة فقط؛ الدفتر المُعتمَد يبقى المبسّط.
 *  - `ACTIVE` — الدفتر المزدوج مصدرُ التقارير المحاسبية. **لا يُبلَغ إلّا ببوّابةٍ آليّة** (س٧):
 *    ≥٣٠ يوماً SHADOW + صفر فجوات + انحراف مطابقةٍ = 0.00 + كل أنواع `EntryType` مُخطَّطة.
 */
export const doubleEntrySettings = mysqlTable("doubleEntrySettings", {
  id: int("id").default(1).primaryKey(),
  mode: mysqlEnum("mode", ["OFF", "SHADOW", "ACTIVE"]).default("OFF").notNull(),
  shadowStartedAt: timestamp("shadowStartedAt"),
  /** معرف ثابت لدورة OFF→SHADOW→ACTIVE الحالية؛ يُسجل على كل رأس يومية. */
  shadowCycleId: varchar("shadowCycleId", { length: 36 }),
  /** بصمة لقطة القطع الافتتاحية التي وافق عليها الأدمن عند بدء SHADOW. */
  shadowOpeningHash: varchar("shadowOpeningHash", { length: 64 }),
  /** مرجع مصادقة محاسبٍ بشري على سياسات الخرائط الملتبسة؛ غيابه يحجب ACTIVE. */
  policyApprovalReference: varchar("policyApprovalReference", { length: 255 }),
  /** Exact posting-policy revision covered by the accountant approval. */
  policyApprovalPolicyHash: char("policyApprovalPolicyHash", { length: 64 }),
  /** Shadow cycle and opening snapshot covered by the same approval. */
  policyApprovalCycleId: varchar("policyApprovalCycleId", { length: 36 }),
  policyApprovalOpeningHash: char("policyApprovalOpeningHash", { length: 64 }),
  policyAccountantName: varchar("policyAccountantName", { length: 150 }),
  policyApprovedAt: timestamp("policyApprovedAt"),
  policyApprovedBy: int("policyApprovedBy").references(() => users.id),
  updatedBy: int("updatedBy").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type DoubleEntrySettings = typeof doubleEntrySettings.$inferSelect;

/**
 * طلبات إقفال الشهر (ش٥ب، هجرة 0173) — قرار المالك (١١/٨): **المدير يطلُب، والأدمن/المالك يُقفل**،
 * و**لا تجاوز للحاجز إطلاقاً**. السبب من الكود لا افتراضاً: `lockPeriod` عامٌّ على الشركة كلّها
 * (`financialPeriods` بلا branchId) ومحصورٌ بـadminProcedure منذ بنائه ⇒ فتحُه للمدير إضعافُ ضابط.
 *
 * بلا `branchId` عمداً: القفل عامّ فالطلب عامّ، والجاهزية تُحسب لكل الفروع حتماً (جاهزيةٌ مُنطَّقةٌ
 * بفرع الطالب كانت ستُجيز الإقفال وفرعٌ آخر فيه وردية مفتوحة).
 */
export const monthCloseRequests = mysqlTable(
  "monthCloseRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    month: varchar("month", { length: 7 }).notNull(),
    status: mysqlEnum("status", ["PENDING_APPROVAL", "APPROVED", "REJECTED"])
      .default("PENDING_APPROVAL")
      .notNull(),
    /** لقطة الجاهزية وقت الطلب (JSON) — **للتدقيق فقط**؛ الاعتماد يُعيد الفحص حيّاً. */
    readinessSnapshot: text("readinessSnapshot").notNull(),
    requestedBy: int("requestedBy")
      .notNull()
      .references(() => users.id),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    decidedBy: int("decidedBy").references(() => users.id),
    decidedAt: timestamp("decidedAt"),
    rejectionReason: varchar("rejectionReason", { length: 500 }),
    /** financialPeriods.id الناتج عن الاعتماد — أثرٌ مباشر من الطلب إلى القفل الذي أنتجه. */
    lockedPeriodId: bigint("lockedPeriodId", { mode: "number" }),
    /** Revision proposed under the serialized company close frontier. */
    closeRevision: int("closeRevision"),
    /** Optimistic trace only; approval rechecks the live singleton. */
    requestedSequenceVersion: bigint("requestedSequenceVersion", {
      mode: "number",
    }),
    /** حارس «طلبٌ معلَّقٌ واحدٌ لكل شهر»: الشهر عند الإنشاء، NULL عند الحسم (نمط shifts.openGuard). */
    pendingGuard: varchar("pendingGuard", { length: 7 }).unique(
      "uq_month_close_pending",
    ),
  },
  (t) => ({
    statusRequestedIdx: index("idx_mcr_status_requested").on(
      t.status,
      t.requestedAt,
    ),
    sequenceIdentityCheck: check(
      "chk_mcr_sequence_identity",
      sql`(
        (${t.closeRevision} IS NULL AND ${t.requestedSequenceVersion} IS NULL) OR
        (${t.closeRevision} > 0 AND ${t.requestedSequenceVersion} >= 0)
      )`,
    ),
  }),
);

export type MonthCloseRequest = typeof monthCloseRequests.$inferSelect;

/** Immutable approval-time seal. Lifecycle is derived from append-only events. */
export const monthCloseCertificates = mysqlTable(
  "monthCloseCertificates",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    certificateNumber: varchar("certificateNumber", { length: 32 })
      .notNull()
      .unique("uq_month_close_certificate_number"),
    month: varchar("month", { length: 7 }).notNull(),
    revision: int("revision").notNull(),
    kind: mysqlEnum("monthCloseCertificateKind", [
      "MONTH_CLOSE",
      "YEAR_END",
    ]).notNull(),
    requestId: bigint("requestId", { mode: "number" })
      .notNull()
      .unique("uq_month_close_certificate_request"),
    periodId: bigint("periodId", { mode: "number" })
      .notNull()
      .unique("uq_month_close_certificate_period"),
    supersedesCertificateId: bigint("supersedesCertificateId", {
      mode: "number",
    }),
    previousCertificateId: bigint("previousCertificateId", {
      mode: "number",
    }),
    previousCertificateHash: char("previousCertificateHash", { length: 64 }),
    yearEndSnapshotId: bigint("yearEndSnapshotId", {
      mode: "number",
    }),
    retainedEarningsEntryId: bigint("retainedEarningsEntryId", {
      mode: "number",
    }),
    requestedBy: int("requestedBy").notNull(),
    requestedAt: timestamp("requestedAt").notNull(),
    approvedBy: int("approvedBy").notNull(),
    approvedAt: timestamp("approvedAt").notNull(),
    doubleEntryMode: mysqlEnum("certificateDoubleEntryMode", [
      "OFF",
      "SHADOW",
      "ACTIVE",
    ]).notNull(),
    cycleId: varchar("cycleId", { length: 36 }),
    openingHash: char("openingHash", { length: 64 }),
    postingPolicyHash: char("postingPolicyHash", { length: 64 }),
    canonicalVersion: varchar("canonicalVersion", { length: 32 }).notNull(),
    requestSnapshotHash: char("requestSnapshotHash", { length: 64 }).notNull(),
    approvalReadinessHash: char("approvalReadinessHash", {
      length: 64,
    }).notNull(),
    evidenceRootHash: char("evidenceRootHash", { length: 64 }).notNull(),
    snapshotCanonical: mediumtext("snapshotCanonical").notNull(),
    snapshotHash: char("snapshotHash", { length: 64 }).notNull(),
    certificateHash: char("certificateHash", { length: 64 })
      .notNull()
      .unique("uq_month_close_certificate_hash"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    monthRevisionUq: unique("uq_month_close_certificate_revision").on(
      t.month,
      t.revision,
    ),
    monthIdx: index("idx_month_close_certificate_month").on(t.month, t.id),
    requestFk: foreignKey({
      name: "fk_mcc_request",
      columns: [t.requestId],
      foreignColumns: [monthCloseRequests.id],
    }),
    periodFk: foreignKey({
      name: "fk_mcc_period",
      columns: [t.periodId],
      foreignColumns: [financialPeriods.id],
    }),
    supersedesFk: foreignKey({
      name: "fk_mcc_supersedes",
      columns: [t.supersedesCertificateId],
      foreignColumns: [t.id],
    }),
    previousFk: foreignKey({
      name: "fk_mcc_previous",
      columns: [t.previousCertificateId],
      foreignColumns: [t.id],
    }),
    yearEndFk: foreignKey({
      name: "fk_mcc_year_end",
      columns: [t.yearEndSnapshotId],
      foreignColumns: [yearEndSnapshots.id],
    }),
    retainedEntryFk: foreignKey({
      name: "fk_mcc_retained_entry",
      columns: [t.retainedEarningsEntryId],
      foreignColumns: [accountingEntries.id],
    }),
    requestedByFk: foreignKey({
      name: "fk_mcc_requested_by",
      columns: [t.requestedBy],
      foreignColumns: [users.id],
    }),
    approvedByFk: foreignKey({
      name: "fk_mcc_approved_by",
      columns: [t.approvedBy],
      foreignColumns: [users.id],
    }),
    identityCheck: check(
      "chk_mcc_identity",
      sql`${t.month} REGEXP '^[0-9]{4}-(0[1-9]|1[0-2])$' AND ${t.revision} > 0 AND ${t.requestedBy} <> ${t.approvedBy}`,
    ),
    previousPairCheck: check(
      "chk_mcc_previous_pair",
      sql`(
        (${t.previousCertificateId} IS NULL AND ${t.previousCertificateHash} IS NULL) OR
        (${t.previousCertificateId} IS NOT NULL AND ${t.previousCertificateHash} IS NOT NULL)
      )`,
    ),
    kindRefsCheck: check(
      "chk_mcc_kind_refs",
      sql`(
        (${t.kind} = 'MONTH_CLOSE' AND ${t.yearEndSnapshotId} IS NULL AND ${t.retainedEarningsEntryId} IS NULL) OR
        (${t.kind} = 'YEAR_END' AND ${t.yearEndSnapshotId} IS NOT NULL)
      )`,
    ),
    runtimeTupleCheck: check(
      "chk_mcc_runtime_tuple",
      sql`(
        (${t.doubleEntryMode} = 'OFF' AND ${t.cycleId} IS NULL AND ${t.openingHash} IS NULL) OR
        (${t.doubleEntryMode} IN ('SHADOW','ACTIVE') AND ${t.cycleId} IS NOT NULL AND ${t.openingHash} IS NOT NULL AND ${t.postingPolicyHash} IS NOT NULL)
      )`,
    ),
  }),
);

export type MonthCloseCertificate = typeof monthCloseCertificates.$inferSelect;

/** Chunked immutable manifests covered by the certificate evidence root. */
export const monthCloseCertificateEvidence = mysqlTable(
  "monthCloseCertificateEvidence",
  {
    certificateId: bigint("certificateId", { mode: "number" }).notNull(),
    datasetCode: varchar("datasetCode", { length: 48 }).notNull(),
    chunkNo: int("chunkNo").default(1).notNull(),
    rowCount: int("rowCount").notNull(),
    minId: bigint("minId", { mode: "number" }),
    maxId: bigint("maxId", { mode: "number" }),
    canonicalRowsHash: char("canonicalRowsHash", { length: 64 }).notNull(),
    referenceCanonical: mediumtext("referenceCanonical").notNull(),
  },
  (t) => ({
    pk: primaryKey({
      name: "pk_mcce",
      columns: [t.certificateId, t.datasetCode, t.chunkNo],
    }),
    certificateFk: foreignKey({
      name: "fk_mcce_certificate",
      columns: [t.certificateId],
      foreignColumns: [monthCloseCertificates.id],
    }),
    chunkShapeCheck: check(
      "chk_mcce_chunk_shape",
      sql`${t.chunkNo} > 0 AND ${t.rowCount} >= 0 AND (
        (${t.minId} IS NULL AND ${t.maxId} IS NULL) OR
        (${t.minId} IS NOT NULL AND ${t.maxId} IS NOT NULL AND ${t.minId} <= ${t.maxId})
      )`,
    ),
  }),
);

export type MonthCloseCertificateEvidence =
  typeof monthCloseCertificateEvidence.$inferSelect;

/** Append-only bootstrap/close/unlock lifecycle chain. */
export const monthCloseEvents = mysqlTable(
  "monthCloseEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    eventKey: varchar("eventKey", { length: 96 })
      .notNull()
      .unique("uq_month_close_event_key"),
    eventType: mysqlEnum("monthCloseEventType", [
      "BOOTSTRAP",
      "CLOSE",
      "UNLOCK",
    ]).notNull(),
    month: varchar("month", { length: 7 }),
    requestId: bigint("requestId", { mode: "number" }),
    periodId: bigint("periodId", { mode: "number" }),
    certificateId: bigint("certificateId", { mode: "number" }),
    actorId: int("actorId").notNull(),
    occurredAt: timestamp("occurredAt").notNull(),
    reason: varchar("reason", { length: 500 }),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    previousEventHash: char("previousEventHash", { length: 64 }),
    eventHash: char("eventHash", { length: 64 })
      .notNull()
      .unique("uq_month_close_event_hash"),
  },
  (t) => ({
    monthIdx: index("idx_month_close_event_month").on(t.month, t.id),
    requestFk: foreignKey({
      name: "fk_mce_request",
      columns: [t.requestId],
      foreignColumns: [monthCloseRequests.id],
    }),
    periodFk: foreignKey({
      name: "fk_mce_period",
      columns: [t.periodId],
      foreignColumns: [financialPeriods.id],
    }),
    certificateFk: foreignKey({
      name: "fk_mce_certificate",
      columns: [t.certificateId],
      foreignColumns: [monthCloseCertificates.id],
    }),
    actorFk: foreignKey({
      name: "fk_mce_actor",
      columns: [t.actorId],
      foreignColumns: [users.id],
    }),
    referenceShapeCheck: check(
      "chk_mce_reference_shape",
      sql`(
        (${t.eventType} = 'BOOTSTRAP' AND ${t.requestId} IS NULL AND ${t.certificateId} IS NULL AND
          ((${t.month} IS NULL AND ${t.periodId} IS NULL) OR (${t.month} IS NOT NULL AND ${t.periodId} IS NOT NULL))) OR
        (${t.eventType} = 'CLOSE' AND ${t.month} IS NOT NULL AND ${t.requestId} IS NOT NULL AND ${t.periodId} IS NOT NULL AND ${t.certificateId} IS NOT NULL) OR
        (${t.eventType} = 'UNLOCK' AND ${t.month} IS NOT NULL AND ${t.requestId} IS NULL AND ${t.periodId} IS NOT NULL)
      )`,
    ),
  }),
);

export type MonthCloseEvent = typeof monthCloseEvents.$inferSelect;

/** Mutable operational projection; immutable evidence lives above. */
export const monthCloseSequence = mysqlTable(
  "monthCloseSequence",
  {
    id: int("id").default(1).primaryKey(),
    status: mysqlEnum("monthCloseSequenceStatus", ["NEEDS_BOOTSTRAP", "READY"])
      .default("NEEDS_BOOTSTRAP")
      .notNull(),
    sequenceStartMonth: varchar("sequenceStartMonth", { length: 7 }),
    activeThroughMonth: varchar("activeThroughMonth", { length: 7 }),
    nextRequiredMonth: varchar("nextRequiredMonth", { length: 7 }),
    activePeriodId: bigint("activePeriodId", { mode: "number" }),
    activeCertificateId: bigint("activeCertificateId", { mode: "number" }),
    lastEventId: bigint("lastEventId", { mode: "number" }),
    lastEventHash: char("lastEventHash", { length: 64 }),
    version: bigint("version", { mode: "number" }).default(0).notNull(),
    bootstrappedAt: timestamp("bootstrappedAt"),
    bootstrappedBy: int("bootstrappedBy"),
    bootstrapReason: varchar("bootstrapReason", { length: 500 }),
    bootstrapReference: varchar("bootstrapReference", { length: 255 }),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    activePeriodFk: foreignKey({
      name: "fk_mcs_period",
      columns: [t.activePeriodId],
      foreignColumns: [financialPeriods.id],
    }),
    activeCertificateFk: foreignKey({
      name: "fk_mcs_certificate",
      columns: [t.activeCertificateId],
      foreignColumns: [monthCloseCertificates.id],
    }),
    lastEventFk: foreignKey({
      name: "fk_mcs_event",
      columns: [t.lastEventId],
      foreignColumns: [monthCloseEvents.id],
    }),
    bootstrappedByFk: foreignKey({
      name: "fk_mcs_bootstrap_by",
      columns: [t.bootstrappedBy],
      foreignColumns: [users.id],
    }),
    singletonCheck: check(
      "chk_month_close_sequence_singleton",
      sql`${t.id} = 1`,
    ),
    statusTupleCheck: check(
      "chk_mcs_status_tuple",
      sql`(
        (${t.status} = 'NEEDS_BOOTSTRAP' AND ${t.sequenceStartMonth} IS NULL AND ${t.nextRequiredMonth} IS NULL) OR
        (${t.status} = 'READY' AND ${t.sequenceStartMonth} IS NOT NULL AND ${t.nextRequiredMonth} IS NOT NULL
          AND ${t.version} > 0 AND ${t.bootstrappedAt} IS NOT NULL AND ${t.bootstrappedBy} IS NOT NULL
          AND ${t.bootstrapReason} IS NOT NULL AND ${t.bootstrapReference} IS NOT NULL)
      )`,
    ),
  }),
);

export type MonthCloseSequence = typeof monthCloseSequence.$inferSelect;

/**
 * طلبات فتح نهاية السنة — maker/checker صريح، والاعتماد وحده ينشئ عكساً مطابقاً
 * للقيد المحتفظ به ثم يعيد واجهة الإقفال إلى ديسمبر. لا حذف ولا backfill ضمني.
 */
export const yearEndReopenRequests = mysqlTable(
  "yearEndReopenRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    year: int("year").notNull(),
    snapshotId: bigint("snapshotId", { mode: "number" }).notNull(),
    certificateId: bigint("certificateId", { mode: "number" }).notNull(),
    periodId: bigint("periodId", { mode: "number" }).notNull(),
    status: mysqlEnum("yearEndReopenStatus", [
      "PENDING_APPROVAL",
      "APPROVED",
      "REJECTED",
    ])
      .default("PENDING_APPROVAL")
      .notNull(),
    /** Unique only while pending; cleared on decision so a later revision can be reopened. */
    pendingSnapshotId: bigint("pendingSnapshotId", { mode: "number" }),
    clientRequestId: varchar("clientRequestId", { length: 64 }).notNull(),
    requestPayloadHash: char("requestPayloadHash", { length: 64 }).notNull(),
    requestedBy: int("requestedBy").notNull(),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    decidedBy: int("decidedBy"),
    decidedAt: timestamp("decidedAt"),
    decisionReason: varchar("decisionReason", { length: 500 }),
    reversalEntryId: bigint("reversalEntryId", { mode: "number" }),
    reopenEventId: bigint("reopenEventId", { mode: "number" }),
  },
  (t) => ({
    clientRequestUq: unique("uq_yerr_client_request").on(t.clientRequestId),
    pendingSnapshotUq: unique("uq_yerr_pending_snapshot").on(
      t.pendingSnapshotId,
    ),
    reversalEntryUq: unique("uq_yerr_reversal_entry").on(t.reversalEntryId),
    reopenEventUq: unique("uq_yerr_reopen_event").on(t.reopenEventId),
    yearStatusIdx: index("idx_yerr_year_status").on(
      t.year,
      t.status,
      t.requestedAt,
    ),
    snapshotFk: foreignKey({
      name: "fk_yerr_snapshot",
      columns: [t.snapshotId],
      foreignColumns: [yearEndSnapshots.id],
    }),
    certificateFk: foreignKey({
      name: "fk_yerr_certificate",
      columns: [t.certificateId],
      foreignColumns: [monthCloseCertificates.id],
    }),
    periodFk: foreignKey({
      name: "fk_yerr_period",
      columns: [t.periodId],
      foreignColumns: [financialPeriods.id],
    }),
    pendingSnapshotFk: foreignKey({
      name: "fk_yerr_pending_snapshot",
      columns: [t.pendingSnapshotId],
      foreignColumns: [yearEndSnapshots.id],
    }),
    requestedByFk: foreignKey({
      name: "fk_yerr_requested_by",
      columns: [t.requestedBy],
      foreignColumns: [users.id],
    }),
    decidedByFk: foreignKey({
      name: "fk_yerr_decided_by",
      columns: [t.decidedBy],
      foreignColumns: [users.id],
    }),
    reversalEntryFk: foreignKey({
      name: "fk_yerr_reversal_entry",
      columns: [t.reversalEntryId],
      foreignColumns: [accountingEntries.id],
    }),
    reopenEventFk: foreignKey({
      name: "fk_yerr_reopen_event",
      columns: [t.reopenEventId],
      foreignColumns: [monthCloseEvents.id],
    }),
    identityCheck: check(
      "chk_yerr_identity",
      sql`${t.year} BETWEEN 2020 AND 2100 AND CHAR_LENGTH(TRIM(${t.reason})) >= 10 AND CHAR_LENGTH(${t.requestPayloadHash}) = 64`,
    ),
    // `chk_yerr_maker_checker` أُسقط بالهجرة 0336 للسماح بطلب المالك وحسمه
    // في العملية نفسها بعد التحقق من حسابه في قاعدة البيانات.
    lifecycleCheck: check(
      "chk_yerr_lifecycle",
      sql`(
        (${t.status} = 'PENDING_APPROVAL' AND ${t.pendingSnapshotId} = ${t.snapshotId}
          AND ${t.decidedBy} IS NULL AND ${t.decidedAt} IS NULL AND ${t.decisionReason} IS NULL
          AND ${t.reversalEntryId} IS NULL AND ${t.reopenEventId} IS NULL) OR
        (${t.status} = 'APPROVED' AND ${t.pendingSnapshotId} IS NULL
          AND ${t.decidedBy} IS NOT NULL AND ${t.decidedAt} IS NOT NULL
          AND CHAR_LENGTH(TRIM(${t.decisionReason})) >= 5
          AND ${t.reversalEntryId} IS NOT NULL AND ${t.reopenEventId} IS NOT NULL) OR
        (${t.status} = 'REJECTED' AND ${t.pendingSnapshotId} IS NULL
          AND ${t.decidedBy} IS NOT NULL AND ${t.decidedAt} IS NOT NULL
          AND CHAR_LENGTH(TRIM(${t.decisionReason})) >= 5
          AND ${t.reversalEntryId} IS NULL AND ${t.reopenEventId} IS NULL)
      )`,
    ),
  }),
);

export type YearEndReopenRequest = typeof yearEndReopenRequests.$inferSelect;

export type InsertYearEndReopenRequest =
  typeof yearEndReopenRequests.$inferInsert;
