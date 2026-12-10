import {
  int,
  bigint,
  char,
  decimal,
  varchar,
  text,
  timestamp,
  mysqlEnum,
  mysqlTable,
  boolean,
  date,
  json,
  index,
  unique,
  foreignKey,
  check,
  type AnyMySqlColumn,
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { aftercareExecutions, fulfillmentRequests } from "../fulfillmentSchema";
import { branches, customers, users } from "./coreAndIdentity";
import { invoices, shifts } from "./salesAndReturns";
import { receipts } from "./cashAndAccounting";

/* ============================ التوصيل (COD) — جهات التوصيل والعهد والترحيل ============================ */

/** جهة توصيل: مندوب فرد أو شركة توصيل. كيان بيانات (لا مستخدم نظام). currentBalance = عهدة COD القائمة. */
export const deliveryParties = mysqlTable(
  "deliveryParties",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    partyType: mysqlEnum("deliveryPartyKind", ["INDIVIDUAL", "COMPANY"])
      .default("INDIVIDUAL")
      .notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    phone: varchar("phone", { length: 20 }),
    phone2: varchar("phone2", { length: 20 }),
    // ربط اختياري بحساب دخول (مندوب courier) ⇒ شاشة «توصيلاتي» الذاتية تحلّ partyId من ctx.user.
    // فريد: حساب واحد لكل جهة (هجرة 0068). nullable ⇒ الجهات الخارجية/شركات التوصيل بلا حساب.
    userId: int("userId").references(() => users.id),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    nationalId: varchar("nationalId", { length: 40 }),
    vehicleInfo: varchar("vehicleInfo", { length: 120 }),
    // أجرة توصيل افتراضية ثابتة لكل طلب (D7) — تُملأ في حوار التعيين ويُمكن تعديلها.
    defaultFee: decimal("defaultFee", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // عهدة COD القائمة (موجب = الجهة مدينة بنقدٍ مطلوب تحصيله/تحصَّل ولم يُورَّد). نظير customers.currentBalance.
    currentBalance: decimal("currentBalance", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    version: int("version").default(1).notNull(),
    floatLimit: decimal("floatLimit", { precision: 15, scale: 2 }),
    /**
     * H2 (٢٩/٨/٢٦، هجرة 0289) — تفعيلٌ لكلّ جهة: عند التسوية يُدفَع للمندوب مبلغُ العمولة (من قاعدة
     * `courierCommissionRules`) بدل الأجرة الكاملة، والفارقُ يُقيَّد إيراداً `DELIVERY_REVENUE` للمكتبة.
     * يعمل فقط حين تكون للجهة قاعدةٌ فعّالة أيضاً. `false` (الافتراض) = السلوك السابق بلا مساس.
     */
    useCommissionForSettlement: boolean("useCommissionForSettlement").default(false).notNull(),
    /**
     * Slice DFP1 (٣٠/٨/٢٦، هجرة 0294) — SLA على عمر الطرود المفتوحة لكلّ جهة (أيّام):
     * `assertFloatLimitTx` يرفض إسناداً جديداً إن كان لدى الجهة أيّ طرد أقدم من هذه القيمة
     * دون توريد. الافتراض 7 (أسبوعٌ تشغيليّ). المدى المقبول 1..365 محروسٌ بـCHECK constraint.
     */
    maxOpenParcelAgeDays: int("maxOpenParcelAgeDays").default(7).notNull(),
    notes: text("notes"),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    nameIdx: index("idx_delivery_party_name").on(table.name),
    branchIdx: index("idx_delivery_party_branch").on(table.branchId),
    activeIdx: index("idx_delivery_party_active").on(table.isActive),
    userUq: unique("uq_delivery_party_user").on(table.userId),
  }),
);

export type DeliveryParty = typeof deliveryParties.$inferSelect;

export type InsertDeliveryParty = typeof deliveryParties.$inferInsert;

/**
 * Portal membership for a delivery party.  The legacy deliveryParties.userId
 * column remains during the compatibility window, but authorization and
 * company multi-user access are driven by this append-only-friendly mapping.
 */
export const deliveryPartyMembers = mysqlTable(
  "deliveryPartyMembers",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    partyId: bigint("partyId", { mode: "number" })
      .notNull()
      .references(() => deliveryParties.id, { onDelete: "cascade" }),
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    memberRole: mysqlEnum("memberRole", ["DRIVER", "MANAGER", "ACCOUNTANT"])
      .default("DRIVER")
      .notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    partyUserUq: unique("uq_delivery_party_member").on(
      table.partyId,
      table.userId,
    ),
    // One portal identity cannot silently act for two delivery parties.
    userUq: unique("uq_delivery_party_member_user").on(table.userId),
    partyActiveIdx: index("idx_delivery_party_member_active").on(
      table.partyId,
      table.isActive,
    ),
  }),
);

export type DeliveryPartyMember = typeof deliveryPartyMembers.$inferSelect;

export type InsertDeliveryPartyMember =
  typeof deliveryPartyMembers.$inferInsert;

/** دفعة ترحيل: تسوية تحصيلات جهة التوصيل (خصم الأجرة وتوريد الصافي — D8). */
export const deliveryRemittances = mysqlTable(
  "deliveryRemittances",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    remittanceNumber: varchar("remittanceNumber", { length: 50 })
      .notNull()
      .unique(), // DR-{branch}-{YYYYMMDD}-{seq}
    // كشف شركة التوصيل (١٩/٨، هجرة 0212) — مستند الشركة الذي قاد هذه التسوية.
    // رقمه **فريدٌ لكل جهة** (فهرس uq_remittance_party_statement): إعادة إدخال نفس الكشف
    // ترتدّ على القيد بدل أن تضاعف القيود. NULL = توريدٌ يدويّ بلا كشف (السلوك القديم).
    companyStatementNumber: varchar("companyStatementNumber", { length: 64 }),
    statementDate: date("statementDate"),
    /** صورة/PDF الكشف — الدليل المستنديّ الذي يُراجَع عند أي خلاف. */
    statementAttachmentUrl: text("statementAttachmentUrl"),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    partyId: bigint("partyId", { mode: "number" })
      .notNull()
      .references(() => deliveryParties.id),
    // الوردية التي استلمت صافي النقد (RECEPTION/RETAIL) — يُحدَّد عبر shiftIdForCashTx.
    shiftId: bigint("shiftId", { mode: "number" }).references(() => shifts.id),
    collectedTotal: decimal("collectedTotal", {
      precision: 15,
      scale: 2,
    }).notNull(), // Σ المُحصَّل (COD)
    feesTotal: decimal("feesTotal", { precision: 15, scale: 2 })
      .default("0")
      .notNull(), // Σ الأجور (مستحقات الجهة)
    /**
     * Σ استقطاعات الشركة على الكشف (أجور توصيل حسمتها من الحصيلة قبل التوريد).
     * **مصروف شركةٍ مستقلّ لا تخفيضُ ذمّة عميل** — الزبون دفع كامل COD، والشركة احتفظت
     * بأجرتها؛ خصمُها من ذمّة العميل كان سيُسقط إيراداً لم يسقط. مرآةُ قرار الشحن/الكمرك.
     */
    deductionsTotal: decimal("deductionsTotal", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    netRemitted: decimal("netRemitted", { precision: 15, scale: 2 }).notNull(), // collectedTotal − feesTotal
    /**
     * Slice H (٢٩/٨/٢٦، هجرة 0288) — عمولة المندوب المحسوبة بحسب قاعدة `courierCommissionRules`
     * الفعّالة (FLAT_PER_DELIVERY افتراضياً). تُخزَّن لغرض العرض والمقارنة مع `feesTotal` — لا تُحرِّك
     * التدفّق النقديّ الحاليّ. NULL حين لا قاعدةَ فعّالةٌ للجهة (السلوك السابق).
     */
    courierCommissionAmount: decimal("courierCommissionAmount", { precision: 15, scale: 2 }),
    shortfallTotal: decimal("shortfallTotal", { precision: 15, scale: 2 })
      .default("0")
      .notNull(), // عجز يبقى عهدة (D4)
    // إيصالا الدرج: IN=collectedTotal (نقد كامل) + OUT=feesTotal (مصروف توصيل) ⇒ صافي الدرج = netRemitted.
    receiptInId: bigint("receiptInId", { mode: "number" }).references(
      () => receipts.id,
    ),
    receiptOutId: bigint("receiptOutId", { mode: "number" }).references(
      () => receipts.id,
    ),
    status: mysqlEnum("deliveryRemittanceStatus", [
      "BALANCED",
      "SHORT",
      "OVER",
    ]).notNull(),
    receivedBy: int("receivedBy").references(() => users.id),
    receivedAt: timestamp("receivedAt").defaultNow().notNull(),
    notes: text("notes"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    numberIdx: index("idx_delivery_remit_number").on(table.remittanceNumber),
    partyIdx: index("idx_delivery_remit_party").on(table.partyId),
    branchIdx: index("idx_delivery_remit_branch").on(table.branchId),
    shiftIdx: index("idx_delivery_remit_shift").on(table.shiftId),
  }),
);

export type DeliveryRemittance = typeof deliveryRemittances.$inferSelect;

export type InsertDeliveryRemittance = typeof deliveryRemittances.$inferInsert;

/** Original company document; one statement may have several atomic shipment batches. */
export const deliveryCompanyStatements = mysqlTable("deliveryCompanyStatements", {
  id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
  partyId: bigint("partyId", { mode: "number" }).notNull().references(() => deliveryParties.id),
  branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
  statementNumber: varchar("statementNumber", { length: 64 }).notNull(),
  statementDate: date("statementDate"),
  attachmentUrl: text("attachmentUrl"),
  createdBy: int("createdBy").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (table) => ({
  partyNumberUq: unique("uq_delivery_company_statement_party_number").on(table.partyId, table.statementNumber),
}));

/** Immutable association; a remittance belongs to at most one original statement. */
export const deliveryCompanyStatementBatches = mysqlTable("deliveryCompanyStatementBatches", {
  id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
  statementId: bigint("statementId", { mode: "number" }).notNull(),
  remittanceId: bigint("remittanceId", { mode: "number" }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (table) => ({
  remittanceUq: unique("uq_delivery_statement_batch_remittance").on(table.remittanceId),
  statementIdx: index("idx_delivery_statement_batch_statement").on(table.statementId),
  statementFk: foreignKey({
    name: "fk_delivery_statement_batch_header",
    columns: [table.statementId],
    foreignColumns: [deliveryCompanyStatements.id],
  }),
  remittanceFk: foreignKey({
    name: "fk_delivery_statement_batch_remit",
    columns: [table.remittanceId],
    foreignColumns: [deliveryRemittances.id],
  }),
}));

/** إرسالية: طردٌ خرج مع جهة التوصيل بمبلغ COD. سطر العهدة الذي يربط الفاتورة↔الجهة↔الترحيل. */
export const deliveryConsignments = mysqlTable(
  "deliveryConsignments",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    consignmentNumber: varchar("consignmentNumber", { length: 50 })
      .notNull()
      .unique(), // CN-{branch}-{YYYYMMDD}-{seq}
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    partyId: bigint("partyId", { mode: "number" })
      .notNull()
      .references(() => deliveryParties.id),
    invoiceId: bigint("invoiceId", { mode: "number" })
      .references(() => invoices.id),
    workOrderId: bigint("workOrderId", { mode: "number" }),
    fulfillmentRequestId: bigint("fulfillmentRequestId", { mode: "number" }),
    aftercareExecutionId: bigint("aftercareExecutionId", { mode: "number" }),
    sourceType: mysqlEnum("sourceType", [
      "WORK_ORDER",
      "ONLINE_ORDER",
      "INVOICE",
      "FULFILLMENT_REQUEST",
      "AFTERCARE_EXECUTION",
    ])
      .default("INVOICE")
      .notNull(),
    sourceId: bigint("sourceId", { mode: "number" }).notNull(),
    // A company may have many portal users; a parcel can be narrowed to one
    // driver while managers/accountants retain party-wide visibility.
    assignedUserId: int("assignedUserId").references(() => users.id),
    // العميل النهائي (المستلم). فاتورة أمر الشغل تبقى منسوبةً للعميل، وجهة التوصيل تحمل العهدة.
    endCustomerId: bigint("endCustomerId", { mode: "number" }).references(
      () => customers.id,
    ),
    codAmount: decimal("codAmount", { precision: 15, scale: 2 }).notNull(), // المطلوب تحصيله = total − deposit
    codClaimVersion: int("codClaimVersion").default(1).notNull(),
    courierAckClaimVersion: int("courierAckClaimVersion").default(0).notNull(),
    courierAckAt: timestamp("courierAckAt"),
    collectedAmount: decimal("collectedAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // ٢٢/٨ (0249) — ما سدّده الزبون **بالكاونتر** بعد ثبوت التسليم (كشف شركةٍ جزئيّ ثم جاء
    // الزبون للمحل): يُنقص المتبقّي المتوقَّع من الجهة بلا رفع عهدتها — النقد لم يمرّ بيدها.
    // المتبقّي الحيّ للإرسالية = codAmount − collectedAmount − counterSettledAmount.
    counterSettledAmount: decimal("counterSettledAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    deliveryFee: decimal("deliveryFee", { precision: 15, scale: 2 })
      .default("0")
      .notNull(), // أجرة ثابتة لكل طلب (D7)
    // ٥/٨ — مَن قبض الأجرة (مرآة workOrders.deliveryFeeCollection، تُثبَّت لحظة الإرسال):
    //   COURIER ⇒ الأجرة خارج codAmount وخارج دفترنا كلّياً (يقبضها المندوب من الزبون).
    //   COUNTER ⇒ قُبضت في الدرج أمانةً ⇒ تُخصَم من صافي التوريد (تُبرَّأ الأمانة، بلا مصروف).
    //   SHOP    ⇒ المكتبة تتحمّلها ⇒ تُخصَم من التوريد **كمصروف** حقيقيّ (السلوك القديم).
    feeCollection: mysqlEnum("consignmentFeeCollection", [
      "COURIER",
      "COUNTER",
      "SHOP",
    ])
      .default("COURIER")
      .notNull(),
    // ختم تسوية الأجرة: يُضبَط حين تُدفَع للمندوب لحظة الإرسال (COUNTER — النقد بالدرج أصلاً،
    // أو أيّ حالةٍ بلا COD يُنتظَر). وجودُه يمنع خصمها ثانيةً من التوريد ⇒ لا صرفَ مزدوج.
    feeSettledAt: timestamp("feeSettledAt"),
    recipientName: varchar("recipientName", { length: 255 }),
    recipientPhone: varchar("recipientPhone", { length: 20 }),
    deliveryAddress: text("deliveryAddress"),
    governorate: varchar("governorate", { length: 40 }),
    latitude: decimal("latitude", { precision: 10, scale: 7 }),
    longitude: decimal("longitude", { precision: 10, scale: 7 }),
    parcelStatus: mysqlEnum("parcelStatus", [
      "ASSIGNED",
      "ACCEPTED",
      "PICKED_UP",
      "OUT_FOR_DELIVERY",
      "DELIVERED",
      "FAILED",
      "CANCELLED",
      "RETURNED",
    ])
      .default("ASSIGNED")
      .notNull(),
    moneyStatus: mysqlEnum("moneyStatus", [
      "NOT_APPLICABLE",
      "UNSETTLED",
      "PARTIAL",
      "SETTLED",
      "CANCELLED",
      "WRITTEN_OFF",
    ])
      .default("UNSETTLED")
      .notNull(),
    status: mysqlEnum("consignmentStatus", [
      "DISPATCHED",
      "DELIVERED",
      "PARTIAL",
      "CANCELLED",
      "RETURNED",
      "WRITTEN_OFF",
    ])
      .default("DISPATCHED")
      .notNull(),
    remittanceId: bigint("remittanceId", { mode: "number" }).references(
      () => deliveryRemittances.id,
    ),
    dispatchedBy: int("dispatchedBy").references(() => users.id),
    dispatchedAt: timestamp("dispatchedAt").defaultNow().notNull(),
    acceptedAt: timestamp("acceptedAt"),
    pickedUpAt: timestamp("pickedUpAt"),
    outForDeliveryAt: timestamp("outForDeliveryAt"),
    settledAt: timestamp("settledAt"),
    // ٨/٨ — ختمُ تسليم المندوب الذاتيّ (شاشة «توصيلاتي») لإرساليات الاستقبال: إفصاحٌ تشغيليّ
    // بحت («المندوب يقول: سلّمتُ»). لا يمسّ status/collectedAmount/remittanceId/settledAt/العهدة/
    // الدفتر — المال يُسوَّى عند توريد المندوب (recordDeliveryRemittance) كما هو دون تغيير.
    courierDeliveredAt: timestamp("courierDeliveredAt"),
    // Null until the COD is recognized as cash in the courier's custody.
    // Legacy rows receive a cut-over stamp to avoid charging the same cash a
    // second time when their physical-delivery evidence is added later.
    custodyRecognizedAt: timestamp("custodyRecognizedAt"),
    failedAt: timestamp("failedAt"),
    failureReason: varchar("failureReason", { length: 500 }),
    /**
     * **المرتجعُ المُعلَن** (0246): الشركةُ أعلنت أنّ الطرد راجعٌ إلينا — **ولم يصل بعد**.
     * يُغلق توقّعَ التحصيل وحده؛ والمخزونُ والفاتورةُ والعربون تنتظر الاستلامَ والفحص
     * (`returnConsignment`). ⛔ ليست قيمةَ `parcelStatus` عمداً: القيمةُ الجديدة تُعمي كلّ
     * حارسٍ يقارن الحالة صامتاً — والطردُ يبقى `DISPATCHED` لأنّه حيٌّ فعلاً.
     */
    returnDeclaredAt: timestamp("returnDeclaredAt"),
    returnDeclaredBy: int("returnDeclaredBy").references(() => users.id),
    returnDeclaredReason: varchar("returnDeclaredReason", { length: 500 }),
    cancelledAt: timestamp("cancelledAt"),
    cancellationReason: varchar("cancellationReason", { length: 500 }),
    cancelledBy: int("cancelledBy").references(() => users.id),
    returnedAt: timestamp("returnedAt"),
    notes: text("notes"),
    /**
     * رقم التتبع / المرجع الخارجي لشركة التوصيل — اختياريّ.
     * يُدخَل عند الإرسال أو لاحقاً من قِبَل الكاشير أو المدير.
     * يظهر في: مسار الطلب، شاشة المندوب، بوليصة الشحن.
     */
    externalTrackingRef: varchar("externalTrackingRef", { length: 100 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    numberIdx: index("idx_consignment_number").on(table.consignmentNumber),
    fulfillmentRequestIdx: index("idx_cn_fulfillment_request").on(table.fulfillmentRequestId),
    aftercareExecutionUq: unique("uq_cn_aftercare_execution").on(table.aftercareExecutionId),
    fulfillmentRequestFk: foreignKey({ name: "fk_cn_fulfillment_request", columns: [table.fulfillmentRequestId], foreignColumns: [fulfillmentRequests.id as AnyMySqlColumn] }),
    aftercareExecutionFk: foreignKey({ name: "fk_cn_aftercare_execution", columns: [table.aftercareExecutionId], foreignColumns: [aftercareExecutions.id as AnyMySqlColumn] }),
    sourceShapeCheck: check("chk_cn_source_shape", sql`(
      ${table.sourceType} IN ('INVOICE','WORK_ORDER','ONLINE_ORDER') AND ${table.invoiceId} IS NOT NULL AND ${table.aftercareExecutionId} IS NULL
    ) OR (
      ${table.sourceType} = 'FULFILLMENT_REQUEST' AND ${table.fulfillmentRequestId} IS NOT NULL AND ${table.sourceId} = ${table.fulfillmentRequestId} AND ${table.invoiceId} IS NULL AND ${table.workOrderId} IS NULL AND ${table.aftercareExecutionId} IS NULL
    ) OR (
      ${table.sourceType} = 'AFTERCARE_EXECUTION' AND ${table.aftercareExecutionId} IS NOT NULL AND ${table.sourceId} = ${table.aftercareExecutionId} AND ${table.invoiceId} IS NULL AND ${table.workOrderId} IS NULL AND ${table.fulfillmentRequestId} IS NULL AND ${table.codAmount} = 0 AND ${table.feeCollection} = 'SHOP'
    )`),
    claimVersionCheck: check("chk_cn_claim_version", sql`${table.codClaimVersion} > 0 AND ${table.courierAckClaimVersion} >= 0 AND ${table.courierAckClaimVersion} <= ${table.codClaimVersion}`),
    partyStatusIdx: index("idx_consignment_party_status").on(
      table.partyId,
      table.status,
    ),
    branchIdx: index("idx_consignment_branch").on(table.branchId),
    remittanceIdx: index("idx_consignment_remittance").on(table.remittanceId),
    // اِستقبال (تكامل التوصيل، ٤/٨): يربط أوامر الشغل بإرساليّاتها — كان العمود مكتوباً فقط
    // بلا فهرس، وصار الآن مقروءاً بانتظام (LEFT JOIN من قائمة أوامر الشغل).
    workOrderIdx: index("idx_consignment_workorder").on(table.workOrderId),
    sourceUq: unique("uq_consignment_source").on(
      table.sourceType,
      table.sourceId,
    ),
    parcelQueueIdx: index("idx_consignment_parcel_queue").on(
      table.partyId,
      table.parcelStatus,
      table.assignedUserId,
    ),
    moneyQueueIdx: index("idx_consignment_money_queue").on(
      table.partyId,
      table.moneyStatus,
    ),
    // حارس بنيوي: فاتورة واحدة ⇒ إرسالية واحدة (لا ازدواج عهدة على نفس البيع).
    invoiceUq: unique("uq_consignment_invoice").on(table.invoiceId),
    // Canonical carrier references are unique within one delivery company; MySQL permits multiple NULLs.
    trackingRefUq: unique("uq_consignment_party_tracking_ref").on(
      table.partyId,
      table.externalTrackingRef,
    ),
  }),
);

export type DeliveryConsignment = typeof deliveryConsignments.$inferSelect;

export type InsertDeliveryConsignment =
  typeof deliveryConsignments.$inferInsert;

/** One physical shipment, with an independent financial document for each invoice. */
export const deliveryShipmentMembers = mysqlTable(
  "deliveryShipmentMembers",
  {
    consignmentId: bigint("consignmentId", { mode: "number" })
      .primaryKey(),
    leaderConsignmentId: bigint("leaderConsignmentId", { mode: "number" })
      .notNull(),
    createdBy: int("createdBy").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    leaderIdx: index("idx_shipment_leader").on(table.leaderConsignmentId),
    memberFk: foreignKey({ name: "fk_shipment_member", columns: [table.consignmentId], foreignColumns: [deliveryConsignments.id] }),
    leaderFk: foreignKey({ name: "fk_shipment_leader", columns: [table.leaderConsignmentId], foreignColumns: [deliveryConsignments.id] }),
    creatorFk: foreignKey({ name: "fk_shipment_creator", columns: [table.createdBy], foreignColumns: [users.id] }),
  }),
);

/** Immutable allocation of one remittance to one consignment. */
export const deliveryRemittanceLines = mysqlTable(
  "deliveryRemittanceLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    remittanceId: bigint("remittanceId", { mode: "number" })
      .notNull()
      .references(() => deliveryRemittances.id, { onDelete: "cascade" }),
    consignmentId: bigint("consignmentId", { mode: "number" })
      .notNull()
      .references(() => deliveryConsignments.id),
    grossApplied: decimal("grossApplied", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    feeOffset: decimal("feeOffset", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    cashReceived: decimal("cashReceived", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    writtenOffAmount: decimal("writtenOffAmount", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    legacySnapshot: boolean("legacySnapshot").default(false).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    allocationUq: unique("uq_delivery_remittance_line").on(
      table.remittanceId,
      table.consignmentId,
    ),
    consignmentIdx: index("idx_delivery_remittance_line_cn").on(
      table.consignmentId,
      table.createdAt,
    ),
  }),
);

export type DeliveryRemittanceLine =
  typeof deliveryRemittanceLines.$inferSelect;

/**
 * Rebuildable operational ledger.  Amounts are positive; entryType defines
 * their meaning. currentBalance is retained only as a checked cache.
 */
export const deliveryLedgerEntries = mysqlTable(
  "deliveryLedgerEntries",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    eventKey: varchar("eventKey", { length: 160 }).notNull().unique(),
    partyId: bigint("partyId", { mode: "number" })
      .notNull()
      .references(() => deliveryParties.id),
    consignmentId: bigint("consignmentId", { mode: "number" }).references(
      () => deliveryConsignments.id,
    ),
    remittanceId: bigint("remittanceId", { mode: "number" }).references(
      () => deliveryRemittances.id,
    ),
    // Legacy shared-party balances may not be attributable to one branch.
    // Every new operational entry is still written with its source branch.
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    entryType: mysqlEnum("entryType", [
      "COD_ASSIGNED",
      "COD_COLLECTED",
      "COD_REMITTED",
      "COD_RETURNED",
      "COD_RELEASED",
      "COD_WRITTEN_OFF",
      "COD_RECOVERED",
      // Slice DFP1 (٣٠/٨/٢٦، هجرة 0295): عجزُ التحصيل ذمّةٌ فوريّة على المندوب — رافعٌ لعهدة
      // الجهة تماماً كـCOD_COLLECTED، لكن مع إلزامِ `shortfallReason` أدناه.
      "SHORTFALL_ASSIGNED",
      "SHORTFALL_SETTLED",
      "FEE_EARNED",
      "FEE_PAID",
      "FEE_OFFSET",
      "FEE_REFUNDED",
    ]).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    /**
     * Slice DFP1 (٣٠/٨/٢٦، هجرة 0295) — سببُ العجز حين entryType='SHORTFALL_ASSIGNED'.
     * قيمُه من `shared/shortfallReason.ts` (enum ثابت)، وإلّا NULL. لا نصّ حرّ — القيمة
     * يحرسها الخادم عبر `isShortfallReason` قبل الإدراج، ويعرضها الكشف بتسميةٍ عربية.
     */
    shortfallReason: varchar("shortfallReason", { length: 60 }),
    notes: varchar("notes", { length: 500 }),
    createdBy: int("createdBy").references(() => users.id),
    occurredAt: timestamp("occurredAt").defaultNow().notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    partyTimeIdx: index("idx_delivery_ledger_party_time").on(
      table.partyId,
      table.occurredAt,
    ),
    consignmentIdx: index("idx_delivery_ledger_cn").on(table.consignmentId),
    remittanceIdx: index("idx_delivery_ledger_remit").on(table.remittanceId),
    shortfallReasonIdx: index("idx_delivery_ledger_shortfall_reason").on(
      table.shortfallReason,
    ),
  }),
);

export type DeliveryLedgerEntry = typeof deliveryLedgerEntries.$inferSelect;

/** Evidence-backed exclusion of a duplicated opening; never a cash movement. */
export const deliveryOpeningExclusions = mysqlTable(
  "deliveryOpeningExclusions",
  {
    ledgerEntryId: bigint("ledgerEntryId", { mode: "number" }).primaryKey(),
    partyId: bigint("partyId", { mode: "number" }).notNull().references(() => deliveryParties.id),
    branchId: bigint("branchId", { mode: "number" }).references(() => branches.id),
    openingAmount: decimal("openingAmount", { precision: 15, scale: 2 }).notNull(),
    reason: mysqlEnum("reason", ["NATIVE_CUSTODY_OVERLAP", "LEGACY_CUSTODY_REPRESENTED"]).notNull(),
    evidenceHash: varchar("evidenceHash", { length: 64 }).notNull(),
    evidence: json("evidence").notNull(),
    createdBy: int("createdBy").notNull().references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    positiveAmount: check(
      "chk_delivery_opening_exclusion_amount",
      sql`${table.openingAmount} > 0`,
    ),
    sourceFk: foreignKey({
      name: "fk_delivery_opening_source",
      columns: [table.ledgerEntryId],
      foreignColumns: [deliveryLedgerEntries.id],
    }),
  }),
);

/** Mandatory transition history for chain-of-custody reconstruction. */
export const deliveryEvents = mysqlTable(
  "deliveryEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    eventKey: varchar("eventKey", { length: 160 }).notNull().unique(),
    consignmentId: bigint("consignmentId", { mode: "number" })
      .notNull()
      .references(() => deliveryConsignments.id),
    eventType: varchar("eventType", { length: 60 }).notNull(),
    fromParcelStatus: varchar("fromParcelStatus", { length: 30 }),
    toParcelStatus: varchar("toParcelStatus", { length: 30 }),
    fromMoneyStatus: varchar("fromMoneyStatus", { length: 30 }),
    toMoneyStatus: varchar("toMoneyStatus", { length: 30 }),
    payload: json("payload"),
    actorUserId: int("actorUserId").references(() => users.id),
    occurredAt: timestamp("occurredAt").defaultNow().notNull(),
  },
  (table) => ({
    consignmentTimeIdx: index("idx_delivery_event_cn_time").on(
      table.consignmentId,
      table.occurredAt,
    ),
    consignmentTypeIdIdx: index("idx_delivery_event_cn_type_id").on(
      table.consignmentId,
      table.eventType,
      table.id,
    ),
  }),
);

export type DeliveryEvent = typeof deliveryEvents.$inferSelect;

/** Transactional outbox row written beside every delivery event. */
export const deliveryOutbox = mysqlTable(
  "deliveryOutbox",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    eventId: bigint("eventId", { mode: "number" })
      .notNull()
      .references(() => deliveryEvents.id, { onDelete: "cascade" }),
    topic: varchar("topic", { length: 100 }).notNull(),
    payload: json("payload").notNull(),
    attempts: int("attempts").default(0).notNull(),
    availableAt: timestamp("availableAt").defaultNow().notNull(),
    processedAt: timestamp("processedAt"),
    lastError: varchar("lastError", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    /**
     * حالةُ الصفّ (Tier-1 #1، ٢٥/٨): PENDING = مُتاحٌ للسحب؛ DEAD_LETTER = مستنفَدٌ (attempts
     * تجاوز الحدّ) لا يُعاد سحبه بلا إعادة تفعيلٍ إداريّة. قبل هذه الهجرة كان صفٌّ سامٌّ يُعاد
     * كلّ ٥ دقائق للأبد بلا تصعيد — الحلقةُ صامتةٌ على الإنتاج.
     */
    status: mysqlEnum("status", ["PENDING", "DEAD_LETTER"]).default("PENDING").notNull(),
    /** لحظة النقل إلى DEAD_LETTER — للتقرير + للاسترجاع الإداريّ. NULL طالما PENDING. */
    deadLetteredAt: timestamp("deadLetteredAt"),
  },
  (table) => ({
    pendingIdx: index("idx_delivery_outbox_pending").on(
      table.processedAt,
      table.availableAt,
    ),
    // فهرسٌ ضيّق للمسح الإداريّ للـDEAD_LETTER — أفضل من فحصٍ عبر (processedAt IS NULL).
    statusIdx: index("idx_delivery_outbox_status").on(table.status),
  }),
);

export type DeliveryOutboxRow = typeof deliveryOutbox.$inferSelect;

/**
 * مناطق التوصيل (Slice 7، ٢٨/٨/٢٦، هجرة 0279) — يُنقل التسعير من ثابتٍ في الكود
 * (`shared/governorates.ts`) إلى **بيانات محكومة** يعدّلها المدير بلا نشر.
 *
 * البذرة: ١٨ محافظة عراقية بنفس الأجرة التقديريّة القائمة — لا كسر للسلوك الحاليّ.
 * المصدر يبقى `shared/governorates.ts` كـfallback حتى تُملأ الجداول (backwards-compat).
 */
export const deliveryZones = mysqlTable(
  "deliveryZones",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /** رمزٌ مستقرٌّ (مثل `baghdad`/`basra`) — يُطابق `Governorate.id` للربط بلا اجتهاد. */
    code: varchar("code", { length: 60 }).notNull().unique(),
    name: varchar("name", { length: 120 }).notNull(),
    /**
     * الفرعُ المفضَّل الذي يخدم هذه المنطقة (اختياريّ). إن كان `null` تعني: كلّ الفروع.
     * يُستعمل مستقبلاً لتوجيه الطلب للفرع الأقرب.
     */
    preferredBranchId: bigint("preferredBranchId", { mode: "number" }),
    isActive: boolean("isActive").default(true).notNull(),
    displayOrder: int("displayOrder").default(0).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
);

export type DeliveryZone = typeof deliveryZones.$inferSelect;

/**
 * قواعد تسعير التوصيل (Slice 7، ٢٨/٨/٢٦، هجرة 0279).
 *
 * صفٌّ لكلّ (zoneId × ruleType) — الحدّ الأدنى FLAT_FEE فقط في هذه الشريحة، يمكن إضافة
 * PER_KM/WEIGHT_TIER لاحقاً بلا كسر (varchar بدل enum مُغلَق).
 *
 * ⚠️ **حبيبة السعر:** بالدينار العراقي **الصحيح** (لا كسور — قرار المالك ٦/٨/٢٦: تقريب
 * نقديّ ٢٥٠). العمود decimal(15,2) للتوافق مع تنسيق المال الحاليّ، القيم عمليّاً صحيحة.
 */
export const deliveryPricingRules = mysqlTable(
  "deliveryPricingRules",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    zoneId: bigint("zoneId", { mode: "number" })
      .notNull()
      .references(() => deliveryZones.id, { onDelete: "cascade" }),
    ruleType: varchar("ruleType", { length: 30 }).default("FLAT_FEE").notNull(),
    /** الأجرة الأساس. مطلوبةٌ لكلّ ruleType (حتى PER_KM يبدأ من `baseFee` ثمّ يزيد). */
    baseFee: decimal("baseFee", { precision: 15, scale: 2 }).notNull(),
    /** ⚙️ حقولٌ اختياريّة لتوسّعٍ مستقبليّ (PER_KM: perKmFee؛ WEIGHT: perKgFee). */
    perKmFee: decimal("perKmFee", { precision: 15, scale: 2 }),
    perKgFee: decimal("perKgFee", { precision: 15, scale: 2 }),
    minFee: decimal("minFee", { precision: 15, scale: 2 }),
    maxFee: decimal("maxFee", { precision: 15, scale: 2 }),
    isActive: boolean("isActive").default(true).notNull(),
    /** فرعُ المصدر إن كان التسعير مختلفاً بحسب فرع البدء. `null` = كلّ الفروع. */
    branchId: bigint("branchId", { mode: "number" }),
    notes: text("notes"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    zoneIdx: index("idx_delivery_pricing_zone").on(table.zoneId, table.isActive),
  }),
);

export type DeliveryPricingRule = typeof deliveryPricingRules.$inferSelect;

/**
 * قواعدُ عمولة جهة التوصيل (Slice 8، ٢٨/٨/٢٦، هجرة 0280) — الغرض:
 *
 * كان تسعير عمولة المندوب/الشركة يجري باجتهاد التسوية اليدويّة (deliveryLedgerEntries) —
 * لا قاعدةٌ صريحةٌ محكومة. الآن جدولٌ مصدرُ الحقيقة لكيفيّة حساب العمولة لكلّ جهة (أو
 * افتراضيّاً بلا partyId ⇒ يُطبَّق على كلّ الجهات التي لا قاعدةَ خاصّةً لها).
 *
 * **الأنماط المدعومة الآن:**
 *   • `FLAT_PER_DELIVERY`  — مبلغٌ ثابتٌ لكلّ إرساليّة (أشيع نموذج في العراق).
 *   • `PERCENT_OF_FEE`     — نسبةٌ من أجرة التوصيل نفسها (إذا كانت الأجرة عالية).
 *   • `PERCENT_OF_ORDER`   — نسبةٌ من قيمة الطلب المُحصَّل (نموذج «التاكسي التسليم»).
 *   • `HYBRID`             — الأنسب: ثابتٌ + نسبة.
 *
 * ⚠️ **صفر أثرٍ ماليّ في هذه الشريحة** — هذا الأساسُ فقط. الاستهلاك (auto-posting +
 * auto-settlement عند إغلاق الوردية) يأتي في شريحةٍ لاحقة بعد قرارٍ صريحٍ من المالك
 * على نموذج العمولة الأنسب لعملياته.
 */
export const courierCommissionRules = mysqlTable(
  "courierCommissionRules",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /** الجهةُ المخصَّصة. `null` = قاعدةٌ افتراضيّةٌ لكلّ الجهات (يُطبَّق حين لا قاعدةَ خاصّة). */
    partyId: bigint("partyId", { mode: "number" }).references(() => deliveryParties.id, {
      onDelete: "cascade",
    }),
    ruleType: varchar("ruleType", { length: 30 }).notNull(),
    /** المبلغُ الثابت لكلّ إرساليّة (يُقرأ بـFLAT_PER_DELIVERY و HYBRID). */
    flatAmount: decimal("flatAmount", { precision: 15, scale: 2 }),
    /** نسبة العمولة (0-100). يُقرأ بـPERCENT_OF_FEE و PERCENT_OF_ORDER و HYBRID. */
    percentValue: decimal("percentValue", { precision: 5, scale: 2 }),
    /** حدٌّ أدنى مضمون للمندوب (كلَّ إرساليّة). حِمايةً للمندوب في السلال الصغيرة. */
    minGuarantee: decimal("minGuarantee", { precision: 15, scale: 2 }),
    /** حدٌّ أعلى لكلّ إرساليّة. حِمايةً للمكتبة في الطلبات الكبيرة. */
    maxCap: decimal("maxCap", { precision: 15, scale: 2 }),
    isActive: boolean("isActive").default(true).notNull(),
    /** الفرع الذي تسري عليه القاعدة. `null` = كلّ الفروع. */
    branchId: bigint("branchId", { mode: "number" }),
    effectiveFrom: timestamp("effectiveFrom"),
    effectiveTo: timestamp("effectiveTo"),
    notes: text("notes"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    partyIdx: index("idx_courier_commission_party").on(table.partyId, table.isActive),
  }),
);

export type CourierCommissionRule = typeof courierCommissionRules.$inferSelect;

/* ============================ طلبات COD والعمولات المحكومة (0309–0310) ============================ */

export const deliveryCodWriteOffRequests = mysqlTable(
  "deliveryCodWriteOffRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 }).notNull(),
    partyId: bigint("partyId", { mode: "number" }).notNull().references(() => deliveryParties.id),
    consignmentId: bigint("consignmentId", { mode: "number" }),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"]).default("PENDING").notNull(),
    basePartyVersion: int("basePartyVersion").notNull(),
    amount: decimal("amount", { precision: 18, scale: 2 }).notNull(),
    payload: json("payload").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    evidenceNote: varchar("evidenceNote", { length: 500 }),
    attachmentUrl: varchar("attachmentUrl", { length: 2048 }),
    requestedBy: int("requestedBy").notNull().references(() => users.id),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewNote: varchar("reviewNote", { length: 500 }),
    decisionKey: varchar("decisionKey", { length: 120 }),
    decisionHash: char("decisionHash", { length: 64 }),
    appliedAt: timestamp("appliedAt"),
    pendingGuard: varchar("pendingGuard", { length: 160 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    consignmentFk: foreignKey({
      name: "fk_delivery_cod_writeoff_consignment",
      columns: [t.consignmentId],
      foreignColumns: [deliveryConsignments.id],
    }).onDelete("set null"),
    requestKeyUq: unique("uq_delivery_cod_writeoff_request_key").on(t.requestKey),
    pendingUq: unique("uq_delivery_cod_writeoff_pending").on(t.pendingGuard),
    decisionUq: unique("uq_delivery_cod_writeoff_decision").on(t.decisionKey),
    partyStatusIdx: index("idx_delivery_cod_writeoff_party_status").on(t.partyId, t.status),
    branchStatusIdx: index("idx_delivery_cod_writeoff_branch_status").on(t.branchId, t.status),
    requesterIdx: index("idx_delivery_cod_writeoff_requester").on(t.requestedBy),
    reviewerIdx: index("idx_delivery_cod_writeoff_reviewer").on(t.reviewedBy),
    amountCheck: check("chk_delivery_cod_writeoff_amount", sql`${t.amount} > 0`),
    evidenceCheck: check("chk_delivery_cod_writeoff_evidence", sql`${t.evidenceNote} IS NOT NULL OR ${t.attachmentUrl} IS NOT NULL`),
    decisionShape: check("chk_delivery_cod_writeoff_decision", sql`(
      (${t.status} = 'PENDING' AND ${t.pendingGuard} IS NOT NULL AND ${t.reviewedBy} IS NULL AND ${t.reviewedAt} IS NULL AND ${t.decisionKey} IS NULL AND ${t.decisionHash} IS NULL AND ${t.appliedAt} IS NULL)
      OR (${t.status} = 'APPROVED' AND ${t.pendingGuard} IS NULL AND ${t.reviewedBy} IS NOT NULL AND ${t.reviewedAt} IS NOT NULL AND ${t.decisionKey} IS NOT NULL AND ${t.decisionHash} IS NOT NULL AND ${t.appliedAt} IS NOT NULL)
      OR (${t.status} IN ('REJECTED','STALE') AND ${t.pendingGuard} IS NULL AND ${t.reviewedBy} IS NOT NULL AND ${t.reviewedAt} IS NOT NULL AND ${t.decisionKey} IS NOT NULL AND ${t.decisionHash} IS NOT NULL AND ${t.appliedAt} IS NULL)
    )`),
    // `chk_delivery_cod_writeoff_maker_checker` أُسقط بالهجرة 0336؛ الحارس الخادمي باقٍ لغير المالك.
  }),
);

export type DeliveryCodWriteOffRequest = typeof deliveryCodWriteOffRequests.$inferSelect;

export type InsertDeliveryCodWriteOffRequest = typeof deliveryCodWriteOffRequests.$inferInsert;
